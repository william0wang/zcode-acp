/**
 * ZCode App tasks-index sync: let the App UI see ACP-created sessions.
 *
 * The ZCode App's session list reads from `~/.zcode/v2/tasks-index.sqlite`
 * (the `tasks` table), NOT from the CLI's `~/.zcode/cli/db/db.sqlite`. These
 * are independent stores — the App's Electron host maintains tasks-index; the
 * headless app-server (which we drive) writes only to cli/db. As a result,
 * every session created via ACP is invisible in the App's UI until the App
 * happens to reindex.
 *
 * This module bridges that gap by writing a tasks-index row directly after
 * session/create. The App picks it up on its next list refresh. INSERT OR
 * IGNORE avoids clobbering rows the App already manages.
 *
 * Best-effort side-channel: failures (locked DB, schema drift) are logged and
 * swallowed so they never break the session/create path.
 */

import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import path from "node:path";

import { readCredentialConfig } from "./config/bridge-accounts.js";
import { DEFAULT_MODEL_ID } from "./config/options.js";
import { warn, zcodeHomeDir, ZCODE_CREDS_PATH } from "./utils.js";

// Precise DatabaseSync constructor type from @types/node, captured without a
// runtime import (type position only). node:sqlite's API is prepared-statement
// based: con.prepare(sql) → StatementSync with .run(...)/.get(...); the
// DatabaseSync instance itself has NO .run/.get methods.
type DatabaseSyncCtor = (typeof import("node:sqlite"))["DatabaseSync"];

/**
 * Dynamically load `node:sqlite` (Node ≥ 22). On older Node the import fails;
 * callers degrade gracefully (tasks-index sync is best-effort). We cache the
 * loaded class so repeated calls don't re-import.
 */
let DatabaseSync: DatabaseSyncCtor | null | undefined;

async function loadSqlite(): Promise<DatabaseSyncCtor | null> {
  if (DatabaseSync !== undefined) return DatabaseSync;
  try {
    // node:sqlite ships with Node ≥ 22 (experimental on 22.x — may need
    // --experimental-sqlite on some builds; the catch below covers that).
    const mod = (await import("node:sqlite")) as {
      DatabaseSync: DatabaseSyncCtor;
    };
    DatabaseSync = mod.DatabaseSync;
  } catch {
    try {
      // Vite intercepts dynamic imports of this experimental Node builtin.
      DatabaseSync = (
        createRequire(import.meta.url)("node:sqlite") as {
          DatabaseSync: DatabaseSyncCtor;
        }
      ).DatabaseSync;
    } catch {
      DatabaseSync = null;
    }
  }
  return DatabaseSync;
}

/** tasks-index.sqlite sits next to config.json under ~/.zcode/v2/. */
const TASKS_INDEX_PATH = path.join(path.dirname(ZCODE_CREDS_PATH), "tasks-index.sqlite");

/**
 * Detect a SQLite "database is locked" / "busy" error. node:sqlite surfaces
 * SQLITE_BUSY (code 5) and SQLITE_LOCKED (code 6) as an Error whose message is
 * SQLite's standard phrase — verified against a real node:sqlite v22 throw:
 *   `Error: database is locked`, code `ERR_SQLITE_ERROR`.
 * We match the full phrase rather than the bare word "busy" / "locked" so a
 * filesystem path that happens to contain those words (e.g. `/Users/busy_bee/`)
 * inside a different error message can't trigger a false-positive retry.
 */
function isBusyError(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e);
  return /database is (busy|locked)/i.test(msg);
}

/** Promise-based sleep (best-effort retry backoff). */
function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export interface PurgeTaskSnapshot {
  taskId: string;
  createdAt: number;
  updatedAt: number;
}

export interface PurgeTaskIdentity {
  sessionId: string;
  workspacePath: string;
  createdAt: number;
  projectionUpdatedAt: number;
}

export interface PurgeIndexProof {
  sessionId: string;
  row?: PurgeTaskSnapshot;
  requireTombstone?: "deleted" | "retired";
  dirtyRows?: ReturnType<typeof readLegacyPurgeRows>;
  cleanupAllowed?: false;
}

interface PurgeIndexRow extends PurgeTaskSnapshot {
  workspacePath: string;
  deleted: number;
  archived: number;
}

type TaskWorkspaceCheck =
  | ({ status: "ok" } & PurgeIndexRow)
  | { status: "missing" | "mismatch" | "ambiguous" }
  | { status: "unavailable"; error: string };

export type PurgeProjection =
  | { status: "committed" | "already_applied"; identity: PurgeTaskIdentity; retiredByPurge?: true }
  | { status: "missing" | "attribution_conflict" | "unavailable" };

const PURGE_INDEX_COLUMNS =
  "task_id AS taskId, workspace_path AS workspacePath, " +
  "created_at AS createdAt, updated_at AS updatedAt, deleted, archived";

function isPurgeIndexTimestamp(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function hasPurgeIdentity(row: PurgeTaskSnapshot): boolean {
  return isPurgeIndexTimestamp(row.createdAt) && isPurgeIndexTimestamp(row.updatedAt);
}

async function withPurgeIndex<T>(
  dbPath: string,
  write: boolean,
  fn: (db: InstanceType<DatabaseSyncCtor>) => T,
): Promise<T> {
  const Sqlite = await loadSqlite();
  if (!Sqlite) throw new Error("node:sqlite unavailable");
  for (const backoff of [20, 40, 80, 160, 0]) {
    let db: InstanceType<DatabaseSyncCtor> | undefined;
    try {
      // SQLite's URI mode fails if the index disappeared before open.
      db = new Sqlite(purgeIndexUri(dbPath, write), { readOnly: !write });
      db.exec("PRAGMA busy_timeout=50");
      if (write) db.exec("BEGIN IMMEDIATE");
      const result = fn(db);
      if (write) db.exec("COMMIT");
      return result;
    } catch (e) {
      if (!backoff || !isBusyError(e)) throw e;
    } finally {
      db?.close(); // Rolls back a transaction that threw.
    }
    await sleep(backoff);
  }
  throw new Error("tasks index unavailable");
}

export function purgeIndexUri(dbPath: string = TASKS_INDEX_PATH, write = true): string {
  const uri = pathToFileURL(dbPath);
  uri.searchParams.set("mode", write ? "rw" : "ro");
  return uri.href;
}

function taskWorkspaceCheck(
  rows: PurgeIndexRow[],
  workspacePath: string,
): Exclude<TaskWorkspaceCheck, { status: "unavailable" }> {
  if (rows.length === 0) return { status: "missing" };
  if (rows.length !== 1) return { status: "ambiguous" };
  const row = rows[0]!;
  return row.workspacePath === workspacePath && hasPurgeIdentity(row)
    ? { ...row, status: "ok" }
    : { status: "mismatch" };
}

export async function verifyUniqueTaskWorkspace(
  sessionId: string,
  workspacePath: string,
  dbPath: string = TASKS_INDEX_PATH,
): Promise<TaskWorkspaceCheck> {
  try {
    return await withPurgeIndex(dbPath, false, (db) =>
      taskWorkspaceCheck(
        db
          .prepare("SELECT " + PURGE_INDEX_COLUMNS + " FROM tasks WHERE task_id=?")
          .all(sessionId) as unknown as PurgeIndexRow[],
        workspacePath,
      ),
    );
  } catch (error) {
    return { status: "unavailable", error: String(error) };
  }
}

export async function snapshotWorkspaceTasks(
  workspacePath: string,
  dbPath: string = TASKS_INDEX_PATH,
): Promise<
  | { status: "ok"; rows: Array<PurgeTaskSnapshot & { uniquelyOwned: boolean }> }
  | { status: "unavailable"; error: string }
> {
  try {
    const rows = await withPurgeIndex(
      dbPath,
      false,
      (db) =>
        db
          .prepare(
            "SELECT task_id AS taskId, created_at AS createdAt, updated_at AS updatedAt, " +
              "(SELECT count(*) FROM tasks WHERE task_id=t.task_id)=1 AS uniquelyOwned " +
              "FROM tasks t WHERE workspace_path=? ORDER BY updated_at DESC, task_id",
          )
          .all(workspacePath) as unknown as Array<PurgeTaskSnapshot & { uniquelyOwned: number }>,
    );
    return {
      status: "ok",
      rows: rows.map((row) => ({
        ...row,
        uniquelyOwned: row.uniquelyOwned === 1 && hasPurgeIdentity(row),
      })),
    };
  } catch (error) {
    return { status: "unavailable", error: String(error) };
  }
}

export function projectPurgeTask(
  db: InstanceType<DatabaseSyncCtor>,
  target: PurgeTaskSnapshot,
  workspacePath: string,
  table: "tasks" | "purge_index.tasks",
): PurgeProjection {
  const row = taskWorkspaceCheck(
    db
      .prepare("SELECT " + PURGE_INDEX_COLUMNS + " FROM " + table + " WHERE task_id=?")
      .all(target.taskId) as unknown as PurgeIndexRow[],
    workspacePath,
  );
  if (row.status === "missing") return { status: "missing" };
  if (
    row.status !== "ok" ||
    row.createdAt !== target.createdAt ||
    row.updatedAt !== target.updatedAt
  ) {
    return { status: "attribution_conflict" };
  }
  const alreadyApplied = row.deleted === 1 && row.archived === 1;
  if (!alreadyApplied)
    db.prepare(
      "UPDATE " + table + " SET deleted=1, archived=1 WHERE task_id=? AND workspace_path=?",
    ).run(target.taskId, workspacePath);
  return {
    status: alreadyApplied ? "already_applied" : "committed",
    ...(row.archived === 0 && { retiredByPurge: true }),
    identity: {
      sessionId: target.taskId,
      workspacePath,
      createdAt: row.createdAt,
      projectionUpdatedAt: row.updatedAt,
    },
  };
}

export async function markTasksPurgeQueued(
  targets: readonly PurgeTaskSnapshot[],
  workspacePath: string,
  dbPath: string = TASKS_INDEX_PATH,
): Promise<Map<string, PurgeProjection>> {
  if (!targets.length) return new Map();
  try {
    return await withPurgeIndex(
      dbPath,
      true,
      (db) =>
        new Map(
          targets.map((target) => [
            target.taskId,
            projectPurgeTask(db, target, workspacePath, "tasks"),
          ]),
        ),
    );
  } catch {
    return new Map(targets.map(({ taskId }) => [taskId, { status: "unavailable" }]));
  }
}

/** Restore only the same projection, under the sidecar and attached index locks. */
export function unretirePurgeProjection(
  db: InstanceType<DatabaseSyncCtor>,
  identity: PurgeTaskIdentity,
): boolean {
  const { sessionId, workspacePath, createdAt, projectionUpdatedAt } = identity;
  return (
    db
      .prepare(
        "UPDATE purge_index.tasks SET archived=0 WHERE task_id=? AND workspace_path=? AND deleted=1 AND archived=1 " +
          "AND created_at=? AND updated_at=? AND (SELECT count(*) FROM purge_index.tasks WHERE task_id=?)=1",
      )
      .run(sessionId, workspacePath, createdAt, projectionUpdatedAt, sessionId).changes === 1
  );
}

export async function softDeleteSnapshotRows(
  targets: readonly PurgeTaskSnapshot[],
  workspacePath: string,
  dbPath: string = TASKS_INDEX_PATH,
): Promise<number | null> {
  if (!targets.length) return 0;
  try {
    return await withPurgeIndex(dbPath, true, (db) => {
      const mark = db.prepare(
        "UPDATE tasks SET deleted=1 WHERE task_id=? AND workspace_path=? AND deleted=0 " +
          "AND created_at=? AND updated_at=? " +
          "AND (SELECT count(*) FROM tasks WHERE task_id=?)=1",
      );
      return targets.reduce(
        (count, row) =>
          count +
          Number(
            mark.run(row.taskId, workspacePath, row.createdAt, row.updatedAt, row.taskId).changes,
          ),
        0,
      );
    });
  } catch {
    return null;
  }
}

type PurgeCleanupResult = "removed" | "already_absent" | "identity_changed" | "retired_dirty";

/** Called within the sidecar's claim-fenced transaction on the attached index. */
export function deleteTaskRowsForWorkspace(
  db: InstanceType<DatabaseSyncCtor>,
  identities: readonly PurgeTaskIdentity[],
  workspacePath: string,
  legacyRoot?: string,
): Map<string, PurgeCleanupResult> {
  if (!identities.length) return new Map();
  const read = db.prepare("SELECT count(*) AS count FROM purge_index.tasks WHERE task_id=?");
  const remove = db.prepare(
    "DELETE FROM purge_index.tasks WHERE task_id=? AND workspace_path=? " +
      (legacyRoot ? "AND (task_id<>? OR deleted=1) " : "AND deleted=1 AND archived=1 ") +
      "AND created_at=? AND updated_at=?",
  );
  return new Map(
    identities.map((identity) => {
      const { sessionId, createdAt, projectionUpdatedAt } = identity;
      const count = read.get(sessionId)?.["count"];
      if (count === 0) return [sessionId, "already_absent"];
      if (
        count !== 1 ||
        identity.workspacePath !== workspacePath ||
        !isPurgeIndexTimestamp(createdAt) ||
        !isPurgeIndexTimestamp(projectionUpdatedAt)
      )
        return [sessionId, "identity_changed"];
      const { changes } = remove.run(
        sessionId,
        workspacePath,
        ...(legacyRoot ? [legacyRoot] : []),
        createdAt,
        projectionUpdatedAt,
      );
      return [sessionId, changes === 1 ? "removed" : "identity_changed"];
    }),
  );
}

/**
 * Open a connection to tasks-index.sqlite and run `fn` against it, retrying on
 * SQLITE_BUSY contention from the App's Electron host. Two short backoffs
 * (200ms, 400ms) give the App's transaction time to commit. The connection is
 * always closed in `finally` so a thrown error never leaks a handle.
 *
 * Returns whatever `fn` returns, or `null` when node:sqlite is unavailable.
 * Rethrows non-busy errors (or busy errors that exhausted retries) so the
 * caller can classify and log them consistently.
 */
async function withSqliteRetry<T>(
  fn: (con: InstanceType<DatabaseSyncCtor>) => T,
  dbPath: string = TASKS_INDEX_PATH,
  opts: { readOnly?: boolean } = {},
): Promise<T | null> {
  const Sqlite = await loadSqlite();
  if (!Sqlite) return null; // node:sqlite unavailable (Node < 22)
  for (let attempt = 0; attempt < 3; attempt++) {
    // `con` is declared outside try so the finally can close it even when the
    // constructor itself throws (SQLITE_BUSY can surface at open time).
    let con: InstanceType<DatabaseSyncCtor> | null = null;
    try {
      con = new Sqlite(dbPath, {
        timeout: 5000,
        ...(opts.readOnly ? { readOnly: true } : {}),
      });
      return fn(con);
    } catch (e) {
      // Retry only on transient busy/locked; surface everything else.
      if (attempt >= 2 || !isBusyError(e)) throw e;
    } finally {
      con?.close();
    }
    // Release the connection before waiting so other bridges can make progress.
    await sleep(200 * (attempt + 1)); // 200ms, 400ms
  }
  // Unreachable — the loop either returns or throws — but satisfies TS.
  throw new Error("withSqliteRetry: exhausted retries without resolution");
}

/**
 * Read provider id + model ref from config.json.
 *
 * The App stores `model` as the full `providerKey/modelId` path (e.g.
 * `builtin:bigmodel-coding-plan/GLM-5.3`) — the provider map's KEY is the
 * provider id, not the short label. We mirror that format so App-side
 * filtering/grouping by model treats bridge-created rows identically.
 *
 * `providerId` stays the short label (`glm`) — that's what every row uses
 * regardless of source.
 */
function resolveProviderModel(): { providerId: string; modelRef: string } {
  try {
    // Includes accounts saved by `zcode-acp setup`, so a bridge-only home
    // names its plan instead of falling back to the default model.
    const cfg = readCredentialConfig(ZCODE_CREDS_PATH) as {
      provider?: Record<string, { enabled?: boolean; models?: Record<string, unknown> }>;
    };
    for (const [providerKey, p] of Object.entries(cfg.provider ?? {})) {
      if (p?.enabled) {
        const models = p.models ?? {};
        const modelId = Object.keys(models)[0] ?? DEFAULT_MODEL_ID;
        return { providerId: "glm", modelRef: `${providerKey}/${modelId}` };
      }
    }
  } catch {
    // fall through to defaults
  }
  return { providerId: "glm", modelRef: DEFAULT_MODEL_ID };
}

/**
 * Insert (or refresh) a row in tasks-index.sqlite so the App UI shows it.
 * Called after a successful session/create. Uses INSERT OR IGNORE so it never
 * overwrites a row the App is actively managing (e.g. user-renamed titles).
 *
 * Returns true if written, false on failure (logged, never thrown).
 */
export async function upsertSessionTask(opts: {
  workspaceKey: string;
  taskId: string;
  title: string;
  traceId?: string;
  model?: string;
  status?: string;
}): Promise<boolean> {
  if (!existsSync(TASKS_INDEX_PATH)) return false; // App never installed → no index.
  const nowMs = Date.now();
  const { providerId, modelRef } = resolveProviderModel();
  const model = opts.model ?? modelRef;
  const status = opts.status ?? "completed";
  const meta = {
    taskId: opts.taskId,
    traceId: opts.traceId ?? opts.taskId,
    title: opts.title,
    titleOverridden: false,
    workspacePath: opts.workspaceKey,
    createdAt: nowMs,
    updatedAt: nowMs,
    mode: "build",
    model,
    provider: providerId,
    status,
    target: null,
  };
  let metaJson: string;
  try {
    metaJson = JSON.stringify(meta);
  } catch {
    return false;
  }
  // withSqliteRetry handles SQLITE_BUSY contention with the App's Electron
  // host. Visible failure: a missing App-UI row is user-perceivable, so warn()
  // (stderr, always emitted) rather than the quiet log() default.
  try {
    const result = await withSqliteRetry((con) => {
      con
        .prepare(
          "INSERT OR IGNORE INTO tasks " +
            "(workspace_key, workspace_path, workspace_identity, task_id, " +
            " title, task_status, provider, mode, model, " +
            " created_at, updated_at, unread_at, pinned, archived, deleted, " +
            " title_overridden, meta_json, searchable_text) " +
            "VALUES (?, ?, NULL, ?, ?, ?, ?, 'build', ?, ?, ?, NULL, 0, 0, 0, 0, ?, ?)",
        )
        .run(
          opts.workspaceKey,
          opts.workspaceKey,
          opts.taskId,
          opts.title,
          status,
          providerId,
          model,
          nowMs,
          nowMs,
          metaJson,
          opts.title,
        );
      return true;
    });
    return result ?? false;
  } catch (e) {
    warn(`tasks-index sync skipped: ${e instanceof Error ? e.message : String(e)}`);
    return false;
  }
}

/**
 * User-driven rename (remote rename endpoint): pins the title with
 * title_overridden=1 — the same marker the App's own rename flow sets — so no
 * later automatic write can touch it. Best-effort: returns false when the row
 * is missing or the index is unavailable.
 */
export async function renameSessionTask(taskId: string, title: string): Promise<boolean> {
  if (!existsSync(TASKS_INDEX_PATH)) return false;
  const trimmed = title.trim().slice(0, 80);
  if (!trimmed) return false;
  try {
    const result = await withSqliteRetry((con) => {
      const row = con
        .prepare("SELECT deleted, meta_json FROM tasks WHERE task_id=?")
        .get(taskId) as { deleted: number; meta_json: string } | undefined;
      // Deleted rows stay tombstoned: a rename racing a delete must not
      // refresh updated_at and keep the row looking alive (upstream
      // applyAgentPatch returns null on deleted rows for the same reason).
      if (!row || row.deleted === 1) return false;
      let metaJson: string;
      try {
        const meta = JSON.parse(row.meta_json ?? "{}") as Record<string, unknown>;
        meta["title"] = trimmed;
        metaJson = JSON.stringify(meta);
      } catch {
        // meta_json corrupt/unparseable — the App will fall back to the title
        // column anyway, so keep the stored bytes rather than guessing.
        metaJson = row.meta_json ?? "{}";
      }
      con
        .prepare(
          "UPDATE tasks SET title=?, title_overridden=1, updated_at=?, meta_json=? WHERE task_id=?",
        )
        .run(trimmed, Date.now(), metaJson, taskId);
      return true;
    });
    return result ?? false;
  } catch (e) {
    warn(`tasks-index rename skipped: ${e instanceof Error ? e.message : String(e)}`);
    return false;
  }
}

/**
 * Update a session's title + searchable_text after the first turn.
 *
 * session/create leaves title empty; once the first prompt completes, set a
 * meaningful title. Respects title_overridden: if the user already renamed in
 * the App, their title wins (but searchable_text is still refreshed — it's not
 * user-controlled).
 *
 * `searchableText` feeds the App's full-text search (the App builds it via
 * `buildSearchableTextFromMessages`: each message's content trimmed + joined
 * by newlines, capped at 200k chars). We pass the first user prompt here; the
 * App later overwrites it with the full conversation when it reindexes, but
 * having it non-empty from the start means the row shows up in search and
 * matches the shape of App-created rows.
 */
export async function updateSessionTitle(
  taskId: string,
  title: string,
  searchableText?: string,
): Promise<boolean> {
  if (!existsSync(TASKS_INDEX_PATH) || !title) return false;
  const trimmed = title.trim().slice(0, 80);
  if (!trimmed) return false;
  // Cap searchable_text at the App's limit (aD = 2e5 = 200000 chars).
  const search = (searchableText ?? trimmed).trim().slice(0, 200_000);
  // Title updates also write to tasks-index.sqlite and are equally exposed to
  // SQLITE_BUSY contention with the App's Electron host — go through the same
  // withSqliteRetry path as upsertSessionTask for consistent retry behaviour.
  try {
    const result = await withSqliteRetry((con) => {
      const row = con
        .prepare("SELECT deleted, title_overridden, meta_json FROM tasks WHERE task_id=?")
        .get(taskId) as
        { deleted: number; title_overridden: number; meta_json: string } | undefined;
      if (!row || row.deleted === 1) return false;

      if (row.title_overridden === 1) {
        // User renamed manually → the displayed title (title column AND
        // meta_json.title — the App may read either) must stay untouched;
        // only refresh searchable_text so search stays useful.
        con
          .prepare("UPDATE tasks SET updated_at=?, searchable_text=? WHERE task_id=?")
          .run(Date.now(), search, taskId);
        return true;
      }

      // The ZCode App reads title from meta_json first (falling back to the
      // title column only when meta_json fails to parse). If we update only the
      // column, the App keeps showing the stale meta_json title (empty at create
      // time). So patch meta_json.title as well.
      let metaJson: string;
      try {
        const meta = JSON.parse(row.meta_json ?? "{}") as Record<string, unknown>;
        meta["title"] = trimmed;
        metaJson = JSON.stringify(meta);
      } catch {
        // meta_json corrupt/unparseable — the App will fall back to the title
        // column anyway, so skip the meta_json write rather than guessing.
        metaJson = row.meta_json ?? "{}";
      }
      con
        .prepare(
          "UPDATE tasks SET title=?, updated_at=?, searchable_text=?, meta_json=? " +
            "WHERE task_id=? AND title_overridden=0",
        )
        .run(trimmed, Date.now(), search, metaJson, taskId);
      return true;
    });
    return result ?? false;
  } catch (e) {
    warn(`tasks-index title update skipped: ${e instanceof Error ? e.message : String(e)}`);
    return false;
  }
}

// ---------- soft delete (tombstones, upstream deleteTask semantics) ----------

/**
 * Soft-delete one session — the upstream App's own delete semantics
 * ("将已持久化 task 标记为列表不可见；CLI session 内容继续保留"): the tasks
 * row gets deleted=1, every reader (this bridge's listings, the hub's project
 * list, the desktop App sidebar) hides it, and the backend store keeps the
 * conversation intact. Reversible by clearing the flag; there is no
 * physical-delete path.
 *
 * A session with no tasks row yet (pre-sync era, App never reindexed) gets a
 * minimal tombstone row first — INSERT OR IGNORE never touches an existing
 * row's title/overrides; the UPDATE then flips the flag (idempotent).
 */
interface SoftDeleteTaskOptions {
  taskId: string;
  workspacePath: string;
  title?: string;
}

function prepareTaskTombstone(opts: SoftDeleteTaskOptions) {
  const nowMs = Date.now();
  const { providerId, modelRef } = resolveProviderModel();
  const title = (opts.title ?? "").trim().slice(0, 80) || "deleted session";
  const meta = {
    taskId: opts.taskId,
    traceId: opts.taskId,
    title,
    titleOverridden: false,
    workspacePath: opts.workspacePath,
    createdAt: nowMs,
    updatedAt: nowMs,
    mode: "build",
    model: modelRef,
    provider: providerId,
    status: "completed",
    target: null,
  };
  const metaJson = JSON.stringify(meta);
  return (con: InstanceType<DatabaseSyncCtor>, existing: boolean) => {
    if (!existing) {
      con
        .prepare(
          "INSERT OR IGNORE INTO tasks " +
            "(workspace_key, workspace_path, workspace_identity, task_id, " +
            " title, task_status, provider, mode, model, " +
            " created_at, updated_at, unread_at, pinned, archived, deleted, " +
            " title_overridden, meta_json, searchable_text) " +
            "VALUES (?, ?, NULL, ?, ?, 'completed', ?, 'build', ?, ?, ?, NULL, 0, 0, 1, 0, ?, ?)",
        )
        .run(
          opts.workspacePath,
          opts.workspacePath,
          opts.taskId,
          title,
          providerId,
          modelRef,
          nowMs,
          nowMs,
          metaJson,
          title,
        );
    }
    con
      .prepare("UPDATE tasks SET deleted=1, updated_at=? WHERE task_id=? AND deleted=0")
      .run(nowMs, opts.taskId);
  };
}

export async function softDeleteTask(opts: SoftDeleteTaskOptions): Promise<boolean> {
  if (!existsSync(TASKS_INDEX_PATH)) return false;
  try {
    const write = prepareTaskTombstone(opts);
    const result = await withSqliteRetry((con) => {
      // Insert only when this ID is absent, even if an existing row spells
      // its workspace_key differently from this bridge.
      write(con, !!con.prepare("SELECT 1 FROM tasks WHERE task_id=?").get(opts.taskId));
      return true;
    });
    // null = node:sqlite unavailable (withSqliteRetry ran nothing) — the
    // tombstone was NOT written; never report success (503 at the endpoint).
    return result ?? false;
  } catch (e) {
    warn(`tasks-index soft delete skipped: ${e instanceof Error ? e.message : String(e)}`);
    return false;
  }
}

/** Tombstone exactly one incarnation and capture its identity in the same write. */
export async function capturePurgeTombstone(
  opts: SoftDeleteTaskOptions,
): Promise<PurgeIndexRow | null> {
  try {
    const write = prepareTaskTombstone(opts);
    return await withPurgeIndex(TASKS_INDEX_PATH, true, (db) => {
      const read = db.prepare(
        "SELECT " + PURGE_INDEX_COLUMNS + " FROM tasks WHERE task_id=? LIMIT 2",
      );
      const before = read.all(opts.taskId) as unknown as PurgeIndexRow[];
      if (before.length > 1 || (before[0] && !hasPurgeIdentity(before[0]))) return null;
      write(db, before.length === 1);
      const row = read.get(opts.taskId) as unknown as PurgeIndexRow | undefined;
      return row?.deleted === 1 ? row : null;
    });
  } catch (error) {
    warn("tasks-index purge tombstone skipped: " + String(error));
    return null;
  }
}

/** Raw legacy index facts. Nullable timestamps are evidence for attribution, not for cleanup. */
function legacyMetaDigest(value: unknown): string | null {
  if (typeof value === "string") return "text:" + createHash("sha256").update(value).digest("hex");
  if (value instanceof Uint8Array)
    return "blob:" + createHash("sha256").update(value).digest("hex");
  if (value === null) return null;
  return typeof value + ":" + String(value);
}

export function readLegacyPurgeRows(
  db: InstanceType<DatabaseSyncCtor>,
  table: "tasks" | "purge_index.tasks",
  taskId: string,
): Record<string, unknown>[] {
  return db
    .prepare(
      "SELECT workspace_key, workspace_path, workspace_identity, created_at, updated_at, deleted, archived, meta_json " +
        "FROM " +
        table +
        " WHERE task_id=? ORDER BY workspace_key",
    )
    .all(taskId)
    .map(({ meta_json, ...row }) => ({
      ...row,
      meta_digest: legacyMetaDigest(meta_json),
    }));
}

export async function captureDirtyPurgeTombstone(
  taskId: string,
  workspaceKey: (path: string) => string,
): Promise<{
  taskId: string;
  workspacePath: string;
  dirtyRows: ReturnType<typeof readLegacyPurgeRows>;
} | null> {
  try {
    return await withPurgeIndex(TASKS_INDEX_PATH, true, (db) => {
      const rows = readLegacyPurgeRows(db, "tasks", taskId);
      const workspacePath = rows[0]?.["workspace_path"];
      if (
        typeof workspacePath !== "string" ||
        !workspacePath ||
        (rows.length === 1 &&
          typeof rows[0]?.["created_at"] === "number" &&
          typeof rows[0]?.["updated_at"] === "number" &&
          isPurgeIndexTimestamp(rows[0]["created_at"]) &&
          isPurgeIndexTimestamp(rows[0]["updated_at"]))
      ) {
        return null;
      }
      const key = workspaceKey(workspacePath);
      if (
        rows.some(
          (row) =>
            typeof row["workspace_path"] !== "string" ||
            !row["workspace_path"] ||
            workspaceKey(row["workspace_path"]) !== key,
        )
      )
        return null;
      db.prepare("UPDATE tasks SET deleted=1 WHERE task_id=? AND deleted=0").run(taskId);
      return { taskId, workspacePath, dirtyRows: readLegacyPurgeRows(db, "tasks", taskId) };
    });
  } catch {
    return null;
  }
}

/** Verify the tombstone under the write lock before clearing its archive flag. */
export async function clearPurgeTombstoneArchive(
  root: PurgeTaskSnapshot & { workspacePath: string },
  clear: () => boolean,
): Promise<boolean> {
  try {
    return await withPurgeIndex(TASKS_INDEX_PATH, true, (db) => {
      const rows = db
        .prepare("SELECT " + PURGE_INDEX_COLUMNS + " FROM tasks WHERE task_id=? LIMIT 2")
        .all(root.taskId) as unknown as PurgeIndexRow[];
      const row = taskWorkspaceCheck(rows, root.workspacePath);
      return row.status === "ok" &&
        row.deleted === 1 &&
        row.createdAt === root.createdAt &&
        row.updatedAt === root.updatedAt
        ? clear()
        : true;
    });
  } catch {
    return false;
  }
}

/**
 * Soft-delete EVERY task row of a workspace — "delete the project" is just
 * "delete its sessions" en masse: the hub's project list derives from
 * deleted=0 rows, so the project disappears until a new session runs there
 * again (a hide, not a ban). Idempotent; returns the number of rows flipped.
 */
export async function softDeleteWorkspaceTasks(
  workspacePath: string,
  dbPath: string = TASKS_INDEX_PATH,
): Promise<number> {
  if (!existsSync(dbPath)) return 0;
  try {
    const flipped = await withSqliteRetry(
      (con) =>
        Number(
          con
            .prepare(
              "UPDATE tasks SET deleted=1, updated_at=? WHERE workspace_path=? AND deleted=0",
            )
            .run(Date.now(), workspacePath).changes,
        ),
      dbPath,
    );
    return flipped ?? 0;
  } catch (e) {
    warn(`tasks-index workspace delete failed: ${e instanceof Error ? e.message : String(e)}`);
    return 0;
  }
}

/**
 * One tasks row the maintenance sweep may want to inspect: its identity and
 * the workspace attribution the backend's deletion preview needs.
 */
export interface MaintenanceTaskRow {
  taskId: string;
  workspacePath: string;
  title: string;
  archived: boolean;
}

/**
 * A row younger than this is never a sweep candidate. A session the store
 * has not persisted yet (created, first input not sent — the CLI writes the
 * session row at first input) previews as `not-found` exactly like a lost
 * one, while its index row is what keeps the project listed: an `includeLive`
 * sweep run while such a draft is open must not take the row away.
 */
const FRESH_TASK_ROW_MS = 24 * 60 * 60 * 1000;

/**
 * Candidate rows for the orphan-index sweep (see
 * `src/remote/orphan-archive-endpoint.ts` for what makes a row an orphan).
 *
 * Default scope is the ARCHIVED rows that are not soft-deleted: those are
 * exactly the rows the App's archive management offers for permanent
 * deletion, and the ones that can get stuck at `not-found` forever. With
 * `includeLive` the VISIBLE rows join the candidates too — useful once the
 * sweep has proven itself, and it is opt-in because a live row can still
 * hold a real conversation (the sweep keeps every `alive` verdict anyway).
 * Rows younger than a day stay out of both (see `FRESH_TASK_ROW_MS`).
 *
 * Read-only; any failure yields an empty list rather than an error, so a
 * broken index cannot masquerade as "nothing to clean" AND cannot fail the
 * request either — the caller reports the count it got back.
 */
export async function maintenanceTaskRows(
  opts: { includeLive?: boolean } = {},
  dbPath: string = TASKS_INDEX_PATH,
): Promise<MaintenanceTaskRow[]> {
  if (!existsSync(dbPath)) return [];
  try {
    const rows = await withSqliteRetry(
      (con) =>
        con
          .prepare(
            "SELECT task_id AS id, workspace_path AS ws, title AS t, archived AS a " +
              "FROM tasks WHERE deleted=0 AND coalesce(created_at,0) <= ?" +
              " AND (archived=1" +
              (opts.includeLive ? " OR archived=0" : "") +
              ")",
          )
          .all(Date.now() - FRESH_TASK_ROW_MS) as Array<{
          id: unknown;
          ws: unknown;
          t: unknown;
          a: unknown;
        }>,
      dbPath,
    );
    const out: MaintenanceTaskRow[] = [];
    for (const r of rows ?? []) {
      if (typeof r.id !== "string" || !r.id) continue;
      if (typeof r.ws !== "string" || !r.ws) continue;
      out.push({
        taskId: r.id,
        workspacePath: r.ws,
        title: typeof r.t === "string" ? r.t : "",
        archived: r.a === 1,
      });
    }
    return out;
  } catch (e) {
    warn(`tasks-index maintenance scan skipped: ${e instanceof Error ? e.message : String(e)}`);
    return [];
  }
}

function retireTasksOn(con: InstanceType<DatabaseSyncCtor>, ids: readonly string[]): number {
  if (!ids.length) return 0;
  return Number(
    con
      .prepare(
        "UPDATE tasks SET archived=1, updated_at=? " +
          `WHERE task_id IN (${ids.map(() => "?").join(",")}) AND deleted=1`,
      )
      .run(Date.now(), ...ids).changes,
  );
}

/**
 * RETIRE tombstones for sessions the backend can no longer serve
 * (physically deleted upstream via the 3.18+ v4 face, or soft-deleted —
 * upstream resume refuses both with "Session not found", so a revival could
 * only ever resurrect a zombie row whose every use fails with sessionEvicted).
 *
 * Retired = `archived=1` layered on the existing `deleted=1` (issue #376:
 * reuse of the archive filter): every listing already hides `deleted=1 OR
 * archived=1`, revival skips `archived=1` rows, and the hub's resume guard
 * still sees `deleted=1`. Only tombstoned rows are touched — a live row must
 * never gain our retirement marker. Best-effort, never throws.
 */
export async function retireTasks(
  taskIds: string[],
  dbPath: string = TASKS_INDEX_PATH,
): Promise<number> {
  const ids = [...new Set(taskIds)].filter((id) => typeof id === "string" && id);
  if (!ids.length || !existsSync(dbPath)) return 0;
  try {
    const flipped = await withSqliteRetry((con) => retireTasksOn(con, ids), dbPath);
    return flipped ?? 0;
  } catch (e) {
    warn(`tasks-index tombstone retirement skipped: ${e instanceof Error ? e.message : String(e)}`);
    return 0;
  }
}

/** Probe cap for the workspace-branch pre-pass below (matches sqlite's
 * classic 999 host-parameter ceiling with room to spare). */
const RETIRE_PROBE_MAX_IDS = 500;

/**
 * One tasks row's recorded workspace path — the remote hard-delete flow's
 * first-choice `workspace.workspacePath` for the upstream v4 deletion face
 * (the store must answer with the SAME path or the preview refuses with
 * `session-data.identity-mismatch`). Null when the row or index is absent.
 */
export async function taskWorkspacePath(
  taskId: string,
  dbPath: string = TASKS_INDEX_PATH,
): Promise<string | null> {
  if (!existsSync(dbPath)) return null;
  try {
    const row = await withSqliteRetry(
      (con) =>
        con.prepare("SELECT workspace_path AS p FROM tasks WHERE task_id=?").get(taskId) as
          { p: unknown } | undefined,
      dbPath,
    );
    return typeof row?.p === "string" && row.p ? row.p : null;
  } catch {
    return null;
  }
}

/**
 * Every task id recorded for a workspace (deleted or not) — the id list the
 * hub's project hard-delete loops through the per-session v4 deletion face.
 * Uncapped on purpose: the CALLER bounds one purge request and must report
 * the overflow as skipped (a silent truncation here would read as "bytes
 * destroyed" for ids nobody purged).
 */
export async function workspaceTaskIds(
  workspacePath: string,
  dbPath: string = TASKS_INDEX_PATH,
): Promise<string[]> {
  if (!existsSync(dbPath)) return [];
  try {
    const rows = await withSqliteRetry(
      (con) =>
        con
          .prepare("SELECT task_id AS id FROM tasks WHERE workspace_path=?")
          .all(workspacePath) as Array<{ id: unknown }>,
      dbPath,
    );
    const ids: string[] = [];
    for (const r of rows ?? []) if (typeof r.id === "string" && r.id) ids.push(r.id);
    return ids;
  } catch {
    return [];
  }
}

/**
 * Physically remove tasks rows — ONLY for sessions the upstream v4 deletion
 * face has already destroyed (the hard-delete success path) or reports as
 * holding no data (`not-found` / `completed`, the orphan sweep). The row
 * would otherwise be a zombie every future reader has to filter around.
 * Not a general-purpose delete: tombstones (hide) go through softDelete*.
 */
export async function deleteTaskRows(
  taskIds: string[],
  dbPath: string = TASKS_INDEX_PATH,
): Promise<number> {
  const ids = [...new Set(taskIds)].filter((id) => typeof id === "string" && id);
  if (!ids.length || !existsSync(dbPath)) return 0;
  try {
    const removed = await withSqliteRetry(
      (con) =>
        Number(
          con
            .prepare(`DELETE FROM tasks WHERE task_id IN (${ids.map(() => "?").join(",")})`)
            .run(...ids).changes,
        ),
      dbPath,
    );
    return removed ?? 0;
  } catch (e) {
    warn(`tasks-index row removal skipped: ${e instanceof Error ? e.message : String(e)}`);
    return 0;
  }
}

/**
 * Inspect whether a workspace is completely invisible (no `deleted=0 AND
 * archived=0` row) AND still has revivable `deleted=1 AND archived=0`
 * tombstones. Returns `null` when no workspace revival is needed (the common
 * path — either ≥1 visible row exists, or there are no revivable tombstones),
 * else the bounded probe candidate list.
 */
function revivableWorkspaceCandidatesOn(
  con: InstanceType<DatabaseSyncCtor>,
  workspacePath: string,
): { candidates: string[] } | null {
  const visible = con
    .prepare("SELECT 1 FROM tasks WHERE workspace_path=? AND deleted=0 AND archived=0 LIMIT 1")
    .get(workspacePath);
  if (visible !== undefined) return null;
  const rows = con
    .prepare("SELECT task_id AS id FROM tasks WHERE workspace_path=? AND deleted=1 AND archived=0")
    .all(workspacePath) as Array<{ id: unknown }>;
  if (rows.length === 0) return null;
  const candidates: string[] = [];
  for (const r of rows) if (typeof r.id === "string" && r.id) candidates.push(r.id);
  return { candidates: candidates.slice(0, RETIRE_PROBE_MAX_IDS) };
}

function readHiddenIdsOn(con: InstanceType<DatabaseSyncCtor>): Set<string> {
  const rows = con
    .prepare("SELECT task_id AS id FROM tasks WHERE deleted=1 OR archived=1")
    .all() as Array<{ id: unknown }>;
  const out = new Set<string>();
  for (const r of rows) {
    if (typeof r.id === "string") out.add(r.id);
  }
  return out;
}

function readOverriddenTitlesOn(con: InstanceType<DatabaseSyncCtor>): Map<string, string> {
  const rows = con
    .prepare("SELECT task_id AS id, title AS t FROM tasks WHERE title_overridden=1 AND deleted=0")
    .all() as Array<{ id: unknown; t: unknown }>;
  const out = new Map<string, string>();
  for (const r of rows) {
    if (typeof r.id === "string" && typeof r.t === "string" && r.t) out.set(r.id, r.t);
  }
  return out;
}

/**
 * Tasks-index overlays needed by `listSessions`: hidden tombstone ids and
 * durably user-overridden titles.
 */
export interface ListingTaskIndexState {
  hidden: Set<string>;
  overriddenTitles: Map<string, string>;
}

function emptyListingTaskIndexState(): ListingTaskIndexState {
  return { hidden: new Set(), overriddenTitles: new Map() };
}

/**
 * Read hidden ids and overridden titles on a single open SQLite connection,
 * keeping independent non-busy error degradation. Busy errors reach the shared
 * retry; on exhaustion the caller reads each overlay independently.
 */
function readListingOverlayOn(con: InstanceType<DatabaseSyncCtor>): ListingTaskIndexState {
  let hidden = new Set<string>();
  try {
    hidden = readHiddenIdsOn(con);
  } catch (e) {
    if (isBusyError(e)) throw e;
  }
  let overriddenTitles = new Map<string, string>();
  try {
    overriddenTitles = readOverriddenTitlesOn(con);
  } catch (e) {
    if (isBusyError(e)) throw e;
  }
  return { hidden, overriddenTitles };
}

/**
 * Clear delete tombstones when their sessions become USED again (ADR-0031's
 * amendment: a delete is a list-hide, and touching the project/session again
 * cancels it — "undelete = a flag flip", now automatic).
 *
 * Workspace scope: when EVERY row of the workspace is list-hidden (no
 * deleted=0 AND archived=0 row — the state a project delete leaves), any
 * session activity in it revives ALL its deleted rows at once: reopening a
 * project with the CLI/editor and touching any conversation (or creating a
 * new one) brings the whole project back. Runs BEFORE the task-scope flip —
 * reviving the one used session first would make the workspace visible again
 * and suppress the project-wide revival.
 *
 * Task scope: a single tombstoned session that is used again (load with
 * history, resume, a prompt turn) revives itself — the same self-heal
 * doctrine as discovery retirement (ADR-0006). Individually deleted sessions
 * of a VISIBLE workspace stay deleted: the workspace branch runs only at full
 * invisibility, and this branch touches exactly one task id.
 *
 * Archived rows are never revived — `archived=1` is the desktop App's own
 * archive marker (un-deleting would not even unhide them), and since #376 it
 * is also the RETIRED marker (a tombstone whose bytes are gone): flipping
 * `deleted` alone would leave a deleted=0+archived=1 row that masquerades as
 * a user archive.
 *
 * `probeGone` (optional): before the workspace-wide mass revival, the caller
 * can ask the backend which candidate ids it can no longer resume; those
 * RETIRE instead of reviving (see `retireTasks`). A probe that throws or
 * reports nothing leaves the blind revival in place — a probe hiccup must
 * never un-revive a session the store still has.
 *
 * Returns the number of rows revived (0 when there is nothing to revive, no
 * index, or the write fails — best-effort, never throws).
 */
export async function reviveTombstonesOnActivity(
  opts: {
    taskId?: string;
    workspacePath?: string;
    probeGone?: (ids: string[]) => Promise<Set<string>>;
  },
  dbPath: string = TASKS_INDEX_PATH,
): Promise<number> {
  if (!existsSync(dbPath)) return 0;
  try {
    const wsPath = opts.workspacePath;
    if (wsPath && opts.probeGone) {
      // Pre-pass (read-only): only when a mass revival is actually imminent
      // (the workspace is fully invisible and has revivable tombstones) do the
      // candidates matter, so the common visible-workspace path never takes a
      // write connection or re-opens the database.
      const prePass = await withSqliteRetry(
        (con) => ({ pending: revivableWorkspaceCandidatesOn(con, wsPath) }),
        dbPath,
        { readOnly: true },
      );
      if (!prePass) return 0;
      if (!prePass.pending) {
        if (!opts.taskId) return 0;
      } else if (prePass.pending.candidates.length > 0) {
        let gone = new Set<string>();
        try {
          gone = await opts.probeGone(prePass.pending.candidates);
        } catch {
          gone = new Set(); // no verdict — revive blindly (pre-#376 behavior)
        }
        if (gone.size) await retireTasks([...gone], dbPath);
      }
      if (!existsSync(dbPath)) return 0;
    }
    const revived = await withSqliteRetry((con) => {
      let flipped = 0;
      const now = Date.now();
      if (opts.workspacePath) {
        const visible = con
          .prepare(
            "SELECT 1 FROM tasks WHERE workspace_path=? AND deleted=0 AND archived=0 LIMIT 1",
          )
          .get(opts.workspacePath);
        if (visible === undefined) {
          flipped += Number(
            con
              .prepare(
                "UPDATE tasks SET deleted=0, updated_at=? " +
                  "WHERE workspace_path=? AND deleted=1 AND archived=0",
              )
              .run(now, opts.workspacePath).changes,
          );
        }
      }
      if (opts.taskId) {
        flipped += Number(
          con
            .prepare(
              "UPDATE tasks SET deleted=0, updated_at=? WHERE task_id=? AND deleted=1 AND archived=0",
            )
            .run(now, opts.taskId).changes,
        );
      }
      return flipped;
    }, dbPath);
    return revived ?? 0;
  } catch (e) {
    warn(`tasks-index tombstone revival skipped: ${e instanceof Error ? e.message : String(e)}`);
    return 0;
  }
}

/**
 * Consolidated tasks-index read for `listSessions`: checks whether a fully
 * hidden workspace needs tombstone revival, and returns the list-hidden ids
 * (`deleted=1 OR archived=1`) plus user-overridden titles
 * (`title_overridden=1 AND deleted=0`).
 *
 * Common path (no workspace revival needed — no workspace supplied, ≥1 visible
 * row exists, or zero revivable `deleted=1 AND archived=0` tombstones): opens
 * `tasks-index.sqlite` ONCE in read-only mode (no write lock) and closes the
 * handle before returning.
 *
 * Revival path (only when `workspacePath` is supplied, completely invisible,
 * and has ≥1 revivable tombstone): closes the read-only handle BEFORE awaiting
 * `probeGone`, then opens a single write connection to retire any gone ids,
 * re-verify invisibility, revive surviving tombstones, and read the resulting
 * overlays before closing. Best-effort: never throws.
 */
export async function readListingTaskIndex(
  opts: {
    workspacePath?: string;
    probeGone?: (ids: string[]) => Promise<Set<string>>;
  } = {},
  dbPath: string = TASKS_INDEX_PATH,
): Promise<ListingTaskIndexState> {
  if (!existsSync(dbPath)) return emptyListingTaskIndexState();
  const wsPath = opts.workspacePath;
  let firstPass:
    | { needsRevival: true; candidates: string[] }
    | { needsRevival: false; state: ListingTaskIndexState }
    | null;
  try {
    firstPass = await withSqliteRetry(
      (con) => {
        if (wsPath) {
          try {
            const pending = revivableWorkspaceCandidatesOn(con, wsPath);
            if (pending) return { needsRevival: true as const, candidates: pending.candidates };
          } catch (e) {
            if (isBusyError(e)) throw e;
            warn(
              `tasks-index tombstone revival skipped: ${e instanceof Error ? e.message : String(e)}`,
            );
          }
        }
        return { needsRevival: false as const, state: readListingOverlayOn(con) };
      },
      dbPath,
      { readOnly: true },
    );
  } catch (e) {
    if (wsPath) {
      warn(`tasks-index tombstone revival skipped: ${e instanceof Error ? e.message : String(e)}`);
    }
    // After shared retries are exhausted, degrade each overlay independently.
    return {
      hidden: await hiddenTaskIds(dbPath),
      overriddenTitles: await overriddenTaskTitles(dbPath),
    };
  }
  if (!firstPass) return emptyListingTaskIndexState();
  if (!firstPass.needsRevival) return firstPass.state;

  // Read-only handle is already closed; run async backend probe outside SQLite.
  let gone = new Set<string>();
  if (opts.probeGone && firstPass.candidates.length > 0) {
    try {
      gone = await opts.probeGone(firstPass.candidates);
    } catch {
      gone = new Set(); // no verdict — revive blindly (pre-#376 behavior)
    }
  }
  if (!existsSync(dbPath)) return emptyListingTaskIndexState();

  const goneIds = [...new Set(gone)].filter((id) => typeof id === "string" && id);
  try {
    const state = await withSqliteRetry((con) => {
      if (goneIds.length > 0) {
        try {
          retireTasksOn(con, goneIds);
        } catch (e) {
          if (isBusyError(e)) throw e;
          warn(
            `tasks-index tombstone retirement skipped: ${e instanceof Error ? e.message : String(e)}`,
          );
        }
      }
      try {
        const stillVisible = con
          .prepare(
            "SELECT 1 FROM tasks WHERE workspace_path=? AND deleted=0 AND archived=0 LIMIT 1",
          )
          .get(wsPath!);
        if (stillVisible === undefined) {
          con
            .prepare(
              "UPDATE tasks SET deleted=0, updated_at=? " +
                "WHERE workspace_path=? AND deleted=1 AND archived=0",
            )
            .run(Date.now(), wsPath!);
        }
      } catch (e) {
        if (isBusyError(e)) throw e;
        warn(
          `tasks-index tombstone revival skipped: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
      return readListingOverlayOn(con);
    }, dbPath);
    return state ?? emptyListingTaskIndexState();
  } catch (e) {
    warn(`tasks-index tombstone revival skipped: ${e instanceof Error ? e.message : String(e)}`);
    // Revival write could not open/commit (e.g. read-only permissions or lock
    // exhaustion): still serve the best-effort read-only overlays, matching the
    // independent hiddenTaskIds / overriddenTaskTitles degradation.
    try {
      const fallback = await withSqliteRetry(readListingOverlayOn, dbPath, { readOnly: true });
      return fallback ?? emptyListingTaskIndexState();
    } catch {
      return {
        hidden: await hiddenTaskIds(dbPath),
        overriddenTitles: await overriddenTaskTitles(dbPath),
      };
    }
  }
}

/**
 * Task-ids whose tasks rows are list-hidden (deleted or archived tombstones).
 * The sessions listing consults this BEFORE sorting/pagination so pages stay
 * dense and cursors keep naming the exact next row. Silent best-effort: any
 * failure (no index, sqlite unavailable) means "nothing hidden" — listings
 * degrade to showing everything rather than erroring.
 */
export async function hiddenTaskIds(dbPath: string = TASKS_INDEX_PATH): Promise<Set<string>> {
  if (!existsSync(dbPath)) return new Set();
  try {
    const out = await withSqliteRetry(readHiddenIdsOn, dbPath, { readOnly: true });
    return out ?? new Set();
  } catch {
    return new Set();
  }
}

/**
 * Whether a session's tasks row carries the deleted tombstone — guards the
 * hub's resume path so a stale client cannot resurrect a deleted thread.
 * False when the row or index is absent (unknown ≠ deleted).
 */
export async function isTaskDeleted(
  taskId: string,
  dbPath: string = TASKS_INDEX_PATH,
): Promise<boolean> {
  if (!existsSync(dbPath)) return false;
  try {
    const row = await withSqliteRetry(
      (con) =>
        con.prepare("SELECT deleted FROM tasks WHERE task_id=?").get(taskId) as
          { deleted: number } | undefined,
      dbPath,
    );
    return row?.deleted === 1;
  } catch {
    return false;
  }
}

// ---------- known workspaces (remote session-create, ADR-0014) ----------

/**
 * Whether the tasks-index row marks this conversation's title as manually
 * renamed (`title_overridden=1`, set by renameSessionTask). Read-only consult
 * for the title listener: the bridge's in-memory rename pin is lost on
 * restart, but the durable flag keeps a later backend `generated` title push
 * from overriding the user's rename. False when the index or row is absent.
 */
export async function isTitleOverridden(taskId: string): Promise<boolean> {
  return (await readTaskTitle(taskId))?.overridden === true;
}

/**
 * One tasks row's title state, for the load/resume title adoption
 * (`adoptStoredTitle`): `overridden: true` means the user renamed this
 * conversation and the durable title must win over the backend's stored
 * (possibly stale) auto title. Null when the row or index is absent.
 */
export async function readTaskTitle(
  taskId: string,
): Promise<{ title: string | null; overridden: boolean } | null> {
  if (!existsSync(TASKS_INDEX_PATH)) return null;
  try {
    const row = await withSqliteRetry(
      (con) =>
        con
          .prepare("SELECT deleted, title, title_overridden FROM tasks WHERE task_id=?")
          .get(taskId) as
          { deleted: number; title: string | null; title_overridden: number } | undefined,
    );
    if (!row || row.deleted === 1) return null;
    return { title: row.title ?? null, overridden: row.title_overridden === 1 };
  } catch {
    return null;
  }
}

/**
 * Every durably user-renamed title (task_id → title, `title_overridden=1`,
 * visible rows). Session listings overlay these onto the backend's rows: the
 * backend store can lag a rename (the v4 renameSession command may still be
 * cold-resuming the session), and the pin is the user's truth. Empty map on
 * any failure — no overlay, backend titles as-is.
 */
export async function overriddenTaskTitles(
  dbPath: string = TASKS_INDEX_PATH,
): Promise<Map<string, string>> {
  if (!existsSync(dbPath)) return new Map();
  try {
    const out = await withSqliteRetry(readOverriddenTitlesOn, dbPath, { readOnly: true });
    return out ?? new Map();
  } catch {
    // Best-effort overlay — an unreadable index must not fail the listing.
    return new Map();
  }
}

/** One known project workspace, as recorded by the App's tasks index. */
export interface KnownWorkspace {
  workspacePath: string;
  sessions: number;
  lastActive: number;
}

/**
 * Whether a recorded workspace path may be offered for remote session
 * creation. Excludes: degenerate roots, system temp trees (macOS /tmp is a
 * symlink to /private/tmp — both spellings; $TMPDIR lives under /var/folders),
 * and the ZCode data root itself (the config home, not a project). The
 * directory must still exist — a moved/deleted project disappears from the
 * list.
 */
export function isSelectableWorkspace(p: string): boolean {
  if (!p || p === "/") return false;
  const excluded = ["/tmp", "/private/tmp", "/var/folders", tmpdir(), zcodeHomeDir()];
  for (const ex of excluded) {
    if (p === ex || p.startsWith(ex + path.sep)) return false;
  }
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Every project workspace the tasks index has ever recorded a VISIBLE session
 * for — the machine's known-projects list. Serves the hub's remote
 * session-create API: the list gates which projects POST /api/instances
 * accepts. A convenience bound, not a security boundary — bridge-side session
 * materialization writes rows too, and a token holder can drive an
 * editor-bridge session in any cwd (the real boundary is the token).
 *
 * Rows the session listing hides (deleted OR archived tombstones) do not make
 * a workspace known: a project whose every row is archived renders as an
 * empty entry in the remote project list (nothing to resume), so it stays off
 * the list until a new unarchived session records it again — same hide-≠-ban
 * semantics as the delete tombstones.
 *
 * Read-only and best-effort: node:sqlite unavailable → empty list; lock
 * contention retries via withSqliteRetry; other failures warn and return
 * empty. `dbPath` defaults to the App's index (tests inject a fixture).
 */
export async function listKnownWorkspaces(
  dbPath: string = TASKS_INDEX_PATH,
): Promise<KnownWorkspace[]> {
  if (!existsSync(dbPath)) return [];
  try {
    const rows = await withSqliteRetry(
      (con) =>
        con
          .prepare(
            "SELECT workspace_path AS p, COUNT(*) AS n, MAX(updated_at) AS t " +
              "FROM tasks WHERE deleted=0 AND archived=0 GROUP BY workspace_key ORDER BY t DESC",
          )
          .all() as Array<{ p: unknown; n: unknown; t: unknown }>,
      dbPath,
    );
    if (!rows) return []; // node:sqlite unavailable (Node < 22)
    const out: KnownWorkspace[] = [];
    for (const r of rows) {
      const p = typeof r.p === "string" ? r.p : "";
      if (!isSelectableWorkspace(p)) continue;
      out.push({
        workspacePath: p,
        sessions: typeof r.n === "number" ? r.n : 0,
        lastActive: typeof r.t === "number" ? r.t : 0,
      });
    }
    return out;
  } catch (e) {
    warn(`tasks-index workspace list failed: ${e instanceof Error ? e.message : String(e)}`);
    return [];
  }
}
