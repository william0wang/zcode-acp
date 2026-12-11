import { randomUUID } from "node:crypto";
import { mkdirSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";

import {
  deleteTaskRowsForWorkspace,
  projectPurgeTask,
  type PurgeIndexProof,
  purgeIndexUri,
  type PurgeProjection,
  type PurgeTaskIdentity,
  type PurgeTaskSnapshot,
  readLegacyPurgeRows,
  unretirePurgeProjection,
} from "../tasks-index.js";
import { zcodeHomeDir } from "../utils.js";
import { processIsGone, type PurgeProcess } from "./purge-process.js";

export const SESSION_ID_RE = /^[\w.:-]+$/;
export function isPurgeSessionId(id: string): boolean {
  return SESSION_ID_RE.test(id) && id !== "." && id !== "..";
}
export const PURGE_REQUEST_CAP = 200;
const LEASE_MS = 60_000;
const DAY_MS = 86_400_000;
export const PURGE_EXECUTE_CAP = 6;
const RECON_CAP = 10;
const requireBuiltin = createRequire(import.meta.url);

export type StoreMutationResult<T> =
  | { kind: "ok"; value: T }
  | { kind: "superseded"; currentState?: string }
  | { kind: "lock_busy"; retryAfterMs: number }
  | { kind: "store_unavailable"; error: string };

export type PurgeState =
  | "queued"
  | "claiming"
  | "executing"
  | "reconciling"
  | "incomplete_retry"
  | "cleanup_pending"
  | "completed"
  | "blocked"
  | "terminal"
  | "gave_up";

export interface QueuedPurgeRequest {
  sessionId: string;
  intentId: string;
  claimToken: string;
}

export type QueuedPurgeResponse = StoreMutationResult<{
  disposition: string;
  backendGeneration?: number;
  reason?: string;
}>;

export interface PurgeIntent {
  intent_id: string;
  engine: string;
  workspace_key: string;
  workspace_path: string;
  session_id: string;
  state: PurgeState;
  archived_at: number | null;
  recorded_at: number;
  snapshot_created_at: number;
  snapshot_updated_at: number | null;
  authorized_rows_json: string;
  claim_token: string | null;
  claim_expires_at: number | null;
  dispatch_started: number;
  operation_id: string;
  active_attempt_op_id: string | null;
  charged_attempt_op_id: string | null;
  revision: string | null;
  owner_pid: number | null;
  rpc_id: string | null;
  rpc_finished: number;
  rpc_process_json: string | null;
  legacy_proof_json: string | null;
  claimed_at: number | null;
  projection_applied: number;
  projection_retired_by_purge: number;
  restore_pending: number;
  projection_identity_json: string | null;
  owned_session_ids_json: string | null;
  confirmed_owned_identities_json: string | null;
  owned_created_at_json: string | null;
  receipt_json: string | null;
  replayed_attempt: number;
  execute_attempts: number;
  recon_attempts: number;
  defer_count: number;
  next_eligible_at: number;
  expires_at: number;
  last_disposition: string | null;
  last_error: string | null;
  cleanup_warning: string | null;
  created_at: number;
  updated_at: number;
  settled_at: number | null;
}

export type ExecuteDisposition =
  | { kind: "completed" }
  | { kind: "incomplete"; receipt: unknown; reason: string }
  | { kind: "refused" | "terminal" | "unconfirmed"; reason: string };

interface Admission {
  ids: string[];
  identities: PurgeTaskIdentity[];
  creationTimes?: Record<string, number>;
  indexProof?: PurgeIndexProof[];
  revision: string;
  completed?: boolean;
  replay?: boolean;
  /** Captured outside the transaction. Rechecked against the same persisted RPC. */
  finishedRpcId?: string | null;
  rpcProcess?: PurgeProcess;
  resumesReceipt?: boolean;
}

const MIGRATE_RECOVERY = [
  "ALTER TABLE purge_intents ADD COLUMN rpc_id TEXT;",
  "ALTER TABLE purge_intents ADD COLUMN rpc_finished INTEGER NOT NULL DEFAULT 0;",
  "ALTER TABLE purge_intents ADD COLUMN rpc_process_json TEXT;",
  "ALTER TABLE purge_intents ADD COLUMN legacy_proof_json TEXT;",
  "ALTER TABLE purge_intents ADD COLUMN projection_retired_by_purge INTEGER NOT NULL DEFAULT 0;",
  "ALTER TABLE purge_intents ADD COLUMN restore_pending INTEGER NOT NULL DEFAULT 0;",
  "UPDATE purge_intents SET rpc_finished=1 WHERE state='incomplete_retry' AND last_disposition='incomplete'" +
    " AND receipt_json IS NOT NULL AND last_error IS NOT NULL AND last_error<>'resumable receipt';",
  "PRAGMA user_version=2;",
].join("\n");

const SCHEMA = [
  "CREATE TABLE purge_intents (",
  " intent_id TEXT PRIMARY KEY, engine TEXT NOT NULL, workspace_key TEXT NOT NULL,",
  " workspace_path TEXT NOT NULL, session_id TEXT NOT NULL, archived_at INTEGER,",
  " recorded_at INTEGER NOT NULL, snapshot_created_at INTEGER NOT NULL, snapshot_updated_at INTEGER,",
  " authorized_rows_json TEXT NOT NULL, state TEXT NOT NULL, claim_token TEXT,",
  " claim_expires_at INTEGER, dispatch_started INTEGER NOT NULL DEFAULT 0,",
  " operation_id TEXT NOT NULL, active_attempt_op_id TEXT, charged_attempt_op_id TEXT,",
  " revision TEXT, owner_pid INTEGER, claimed_at INTEGER, projection_applied INTEGER NOT NULL DEFAULT 0,",
  " projection_identity_json TEXT, owned_session_ids_json TEXT, confirmed_owned_identities_json TEXT,",
  " owned_created_at_json TEXT,",
  " receipt_json TEXT, replayed_attempt INTEGER NOT NULL DEFAULT 0,",
  " execute_attempts INTEGER NOT NULL DEFAULT 0, recon_attempts INTEGER NOT NULL DEFAULT 0,",
  " defer_count INTEGER NOT NULL DEFAULT 0, next_eligible_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,",
  " last_disposition TEXT, last_error TEXT, cleanup_warning TEXT, armed_at_enqueue INTEGER NOT NULL,",
  " created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, settled_at INTEGER",
  ");",
  "CREATE UNIQUE INDEX idx_purge_intents_active ON purge_intents(engine, workspace_key, session_id)",
  " WHERE archived_at IS NULL;",
  "CREATE TABLE active_purge_locks (",
  " engine TEXT NOT NULL, session_id TEXT NOT NULL, intent_id TEXT NOT NULL, workspace_key TEXT NOT NULL,",
  " lock_phase TEXT NOT NULL, holder_pid INTEGER NOT NULL, operation_id TEXT, revision TEXT,",
  " updated_at INTEGER NOT NULL, PRIMARY KEY (engine, session_id)",
  ");",
  "CREATE INDEX idx_purge_locks_intent ON active_purge_locks(intent_id);",
  "CREATE TABLE purge_request_intents (",
  " request_id TEXT NOT NULL, intent_id TEXT NOT NULL, created_at INTEGER NOT NULL,",
  " PRIMARY KEY (request_id, intent_id)",
  ");",
  "CREATE INDEX idx_purge_requests_intent ON purge_request_intents(intent_id, created_at);",
  "PRAGMA user_version=1;",
].join("\n");

const SETTLED_STATES: ReadonlySet<PurgeState> = new Set([
  "completed",
  "blocked",
  "terminal",
  "gave_up",
]);
const CLAIMABLE_STATES: ReadonlySet<PurgeState> = new Set([
  "queued",
  "claiming",
  "executing",
  "reconciling",
  "incomplete_retry",
  "cleanup_pending",
  "gave_up",
]);
type SqlRow = Record<string, SQLInputValue>;
type SettleFields = Partial<Record<keyof PurgeIntent, SQLInputValue>>;

function ok<T>(value: T): StoreMutationResult<T> {
  return { kind: "ok", value };
}

function superseded(state?: string): StoreMutationResult<never> {
  return { kind: "superseded", currentState: state };
}

function backoff(attempts: number): number {
  return Math.min(30 * 60_000, 60_000 * 2 ** Math.max(0, Math.min(attempts - 1, 5)));
}

function one<T>(db: DatabaseSync, sql: string, ...args: SQLInputValue[]): T | undefined {
  return db.prepare(sql).get(...args) as T | undefined;
}

function all<T>(db: DatabaseSync, sql: string, ...args: SQLInputValue[]): T[] {
  return db.prepare(sql).all(...args) as T[];
}

function update(db: DatabaseSync, intent: PurgeIntent, now: number, values: SettleFields): void {
  const changes = { ...values, updated_at: now } as SqlRow;
  db.prepare(
    "UPDATE purge_intents SET " + Object.keys(changes).join("=?,") + "=? WHERE intent_id=?",
  ).run(...Object.values(changes), intent.intent_id);
}

function intentById(db: DatabaseSync, id: string): PurgeIntent | undefined {
  return one<PurgeIntent>(db, "SELECT * FROM purge_intents WHERE intent_id=?", id);
}

function withBinding(db: DatabaseSync, binding: QueuedPurgeRequest): PurgeIntent | undefined {
  const current = intentById(db, binding.intentId);
  return current?.session_id === binding.sessionId && current.claim_token === binding.claimToken
    ? current
    : undefined;
}

function ownsCleanup(db: DatabaseSync, intent: PurgeIntent, now: number): boolean {
  if (intent.state !== "cleanup_pending" || (intent.claim_expires_at ?? 0) <= now) return false;
  const lock = db.prepare(
    "SELECT 1 FROM active_purge_locks WHERE engine=? AND session_id=? AND intent_id=? " +
      "AND lock_phase='cleanup_pending' AND operation_id=?",
  );
  return ownedIds(intent).every((id) =>
    lock.get(intent.engine, id, intent.intent_id, intent.active_attempt_op_id),
  );
}

function ownsAdmission(db: DatabaseSync, intent: PurgeIntent): boolean {
  if (!intent.active_attempt_op_id || !intent.owned_session_ids_json) return false;
  const rows = all<{
    session_id: string;
    workspace_key: string;
    revision: string;
    operation_id: string;
  }>(
    db,
    "SELECT session_id,workspace_key,revision,operation_id FROM active_purge_locks WHERE engine=? AND intent_id=?",
    intent.engine,
    intent.intent_id,
  );
  const ids = ownedIds(intent);
  return (
    ids.length > 0 &&
    rows.length === ids.length &&
    rows.every(
      (row) =>
        ids.includes(row.session_id) &&
        row.workspace_key === intent.workspace_key &&
        row.revision === intent.revision &&
        row.operation_id === intent.active_attempt_op_id,
    )
  );
}

function bindings(intent: PurgeIntent): QueuedPurgeRequest {
  return {
    sessionId: intent.session_id,
    intentId: intent.intent_id,
    claimToken: intent.claim_token!,
  };
}

function hasBarrier(db: DatabaseSync, intentId: string): boolean {
  return !!one(db, "SELECT 1 FROM active_purge_locks WHERE intent_id=? LIMIT 1", intentId);
}

function expiredBeforeAdmission(db: DatabaseSync, intent: PurgeIntent, now: number): boolean {
  return (
    (intent.state === "queued" || intent.state === "claiming") &&
    intent.expires_at <= now &&
    !intent.receipt_json &&
    !hasBarrier(db, intent.intent_id)
  );
}

function attributionStillMatches(
  db: DatabaseSync,
  workspacePath: string,
  proofs: readonly PurgeIndexProof[],
): boolean {
  const query = db.prepare(
    "SELECT workspace_path AS workspacePath, created_at AS createdAt, " +
      "updated_at AS updatedAt, deleted, archived FROM purge_index.tasks WHERE task_id=? LIMIT 2",
  );
  return proofs.every(({ sessionId, row, requireTombstone, dirtyRows }) => {
    if (dirtyRows) {
      return (
        JSON.stringify(readLegacyPurgeRows(db, "purge_index.tasks", sessionId)) ===
        JSON.stringify(dirtyRows)
      );
    }
    const found = query.all(sessionId);
    if (!row) return found.length === 0;
    return (
      found.length === 1 &&
      found[0]?.["workspacePath"] === workspacePath &&
      found[0]["createdAt"] === row.createdAt &&
      found[0]["updatedAt"] === row.updatedAt &&
      (!requireTombstone || found[0]["deleted"] === 1) &&
      (requireTombstone !== "retired" || found[0]["archived"] === 1)
    );
  });
}

function conflicts(db: DatabaseSync, ids: readonly string[], intentId: string): boolean {
  const read = db.prepare(
    "SELECT 1 FROM active_purge_locks WHERE engine='zcode' AND session_id=? AND intent_id<>?",
  );
  return ids.some((id) => !!read.get(id, intentId));
}

function releaseBarrier(db: DatabaseSync, intent: PurgeIntent): void {
  db.prepare("DELETE FROM active_purge_locks WHERE intent_id=?").run(intent.intent_id);
}

/**
 * An explicit new request re-arms an entry that gave up behind its barrier:
 * back to reconciliation with a fresh attempt budget and time limit. Nothing is
 * re-sent here — recovery then runs behind the same proof and admission gates
 * as any other round, and gives up again on its own if they still refuse it.
 */
function rearmGaveUp(
  db: DatabaseSync,
  workspaceKey: string,
  ids: readonly string[],
  now: number,
): void {
  const held = db.prepare(
    "SELECT i.intent_id FROM purge_intents i JOIN active_purge_locks l ON l.intent_id=i.intent_id " +
      "WHERE i.state='gave_up' AND i.workspace_key=? AND l.engine='zcode' AND l.session_id=?",
  );
  for (const id of ids) {
    const row = held.get(workspaceKey, id) as { intent_id: string } | undefined;
    const intent = row && intentById(db, row.intent_id);
    if (!intent) continue;
    setBarrierPhase(db, intent, "reconciling", now);
    update(db, intent, now, {
      state: "reconciling",
      last_disposition: "recheck_requested",
      recon_attempts: 0,
      execute_attempts: 0,
      replayed_attempt: 0,
      charged_attempt_op_id: null,
      defer_count: 0,
      next_eligible_at: now,
      expires_at: now + 30 * DAY_MS,
      settled_at: null,
      claim_token: null,
      claim_expires_at: null,
      dispatch_started: 0,
    });
  }
}

function setBarrierPhase(db: DatabaseSync, intent: PurgeIntent, phase: string, now: number): void {
  db.prepare("UPDATE active_purge_locks SET lock_phase=?, updated_at=? WHERE intent_id=?").run(
    phase,
    now,
    intent.intent_id,
  );
}

function stop(
  db: DatabaseSync,
  intent: PurgeIntent,
  now: number,
  state: "blocked" | "terminal" | "gave_up",
  reason: string,
  preserveBarrier: boolean,
  changes: SettleFields = {},
): void {
  if (preserveBarrier) setBarrierPhase(db, intent, "unresolved_receipt", now);
  else releaseBarrier(db, intent);
  // Only a request that never reached admission may take its tombstone back:
  // no upstream receipt, nothing held. `active_attempt_op_id` cannot stand in
  // for that — it stays set after an execute upstream refused before admission,
  // which is "never admitted" all the same.
  const restore =
    !preserveBarrier &&
    !intent.receipt_json &&
    (intent.state === "queued" || intent.state === "claiming") &&
    (reason === "disarmed" || reason === "expired_ttl") &&
    intent.projection_retired_by_purge === 1;
  update(db, intent, now, {
    ...changes,
    state,
    last_disposition: state,
    last_error: reason,
    settled_at: now,
    claim_token: null,
    claim_expires_at: null,
    ...(restore && { restore_pending: 1 }),
  });
}

function recordProjection(
  db: DatabaseSync,
  intent: PurgeIntent,
  now: number,
  result: PurgeProjection,
): void {
  if (result.status === "attribution_conflict") {
    stop(db, intent, now, "terminal", "attribution_conflict", false);
  } else if (result.status !== "unavailable") {
    let retired = 0;
    if ("retiredByPurge" in result) retired = Number(!!result.retiredByPurge);
    else if (result.status === "already_applied") retired = intent.projection_retired_by_purge;
    update(db, intent, now, {
      projection_applied: 1,
      projection_identity_json: "identity" in result ? JSON.stringify(result.identity) : null,
      projection_retired_by_purge: retired,
    });
  }
}

function postpone(
  db: DatabaseSync,
  intent: PurgeIntent,
  now: number,
  state: PurgeState,
  disposition: string,
  reason = disposition,
  changes: SettleFields = {},
): void {
  const deferCount = intent.defer_count + 1;
  update(db, intent, now, {
    ...changes,
    state,
    last_disposition: disposition,
    last_error: reason,
    defer_count: deferCount,
    next_eligible_at: changes.next_eligible_at ?? now + backoff(deferCount),
    claim_token: null,
    claim_expires_at: null,
  });
}

export function ownerIsDead(pid: number | null): boolean {
  return processIsGone(pid);
}

export function purgeWorkspaceKey(workspacePath: string): string {
  let canonical = path.resolve(workspacePath);
  try {
    canonical = realpathSync.native(canonical);
  } catch {
    // The project may be offline or the directory may have been removed.
  }
  return process.platform === "win32" ? canonical.toLowerCase() : canonical;
}

export function ownedIds(intent: PurgeIntent): string[] {
  return intent.owned_session_ids_json
    ? (JSON.parse(intent.owned_session_ids_json) as string[])
    : [intent.session_id];
}

function defaultQueuePath(): string {
  return path.join(zcodeHomeDir(), "v2", "acp-purge-queue.sqlite");
}

function deadline(intent: PurgeIntent, now: number): number {
  if (intent.state === "executing") {
    const staleAt = ownerIsDead(intent.owner_pid) ? now : (intent.claimed_at ?? now) + LEASE_MS;
    return Math.max(staleAt, intent.next_eligible_at);
  }
  if (intent.state === "claiming") return intent.claim_expires_at ?? now;
  return Math.max(intent.next_eligible_at, intent.claim_expires_at ?? 0);
}

function enterCleanup(db: DatabaseSync, intent: PurgeIntent, now: number): void {
  setBarrierPhase(db, intent, "cleanup_pending", now);
  update(db, intent, now, {
    state: "cleanup_pending",
    last_disposition: "completed",
    last_error: null,
    settled_at: now,
    next_eligible_at: now,
    claim_expires_at: now + LEASE_MS,
  });
}

function admit(
  db: DatabaseSync,
  intent: PurgeIntent,
  now: number,
  input: Admission,
): StoreMutationResult<PurgeIntent> {
  const attempt = input.replay
    ? intent.active_attempt_op_id!
    : intent.execute_attempts === 0 && !intent.active_attempt_op_id
      ? intent.operation_id
      : randomUUID();
  const insert = db.prepare(
    "INSERT INTO active_purge_locks VALUES ('zcode',?,?,?,?,?,?,?,?) " +
      "ON CONFLICT(engine,session_id) DO UPDATE SET lock_phase=excluded.lock_phase, " +
      "holder_pid=excluded.holder_pid, operation_id=excluded.operation_id, " +
      "revision=excluded.revision, updated_at=excluded.updated_at",
  );
  for (const id of input.ids) {
    insert.run(
      id,
      intent.intent_id,
      intent.workspace_key,
      input.completed ? "cleanup_pending" : "executing",
      process.pid,
      attempt,
      input.revision,
      now,
    );
  }
  const charge = !input.completed && attempt !== intent.charged_attempt_op_id;
  update(db, intent, now, {
    state: "executing",
    owner_pid: process.pid,
    rpc_id: input.completed ? null : randomUUID(),
    rpc_finished: Number(!!input.completed),
    rpc_process_json: input.rpcProcess ? JSON.stringify(input.rpcProcess) : null,
    last_disposition: "executing",
    last_error: null,
    ...(input.resumesReceipt && {
      receipt_json: intent.receipt_json ?? JSON.stringify({ source: "owned upstream preview" }),
    }),
    claimed_at: now,
    revision: input.revision,
    active_attempt_op_id: attempt,
    charged_attempt_op_id: charge ? attempt : intent.charged_attempt_op_id,
    execute_attempts: intent.execute_attempts + Number(charge),
    replayed_attempt: Number(!!input.replay),
    owned_session_ids_json: JSON.stringify(input.ids),
    confirmed_owned_identities_json: JSON.stringify(input.identities),
    owned_created_at_json: input.creationTimes
      ? JSON.stringify(input.creationTimes)
      : intent.owned_created_at_json,
  });
  if (input.completed) enterCleanup(db, intent, now);
  return ok(intentById(db, intent.intent_id)!);
}

export class PurgeQueue {
  constructor(private readonly file: string | (() => string) = defaultQueuePath) {}

  private async access<T>(
    write: boolean,
    fn: (db: DatabaseSync, now: number) => StoreMutationResult<T>,
    lockTasksIndex: boolean | string = false,
  ): Promise<StoreMutationResult<T>> {
    let Sqlite: typeof DatabaseSync;
    try {
      Sqlite = (requireBuiltin("node:sqlite") as typeof import("node:sqlite")).DatabaseSync;
    } catch (error) {
      return { kind: "store_unavailable", error: String(error) };
    }
    const file = typeof this.file === "string" ? this.file : this.file();
    for (const ms of [20, 40, 80, 160, 0]) {
      let db: DatabaseSync | undefined;
      try {
        mkdirSync(path.dirname(file), { recursive: true });
        db = new Sqlite(file);
        db.exec("PRAGMA busy_timeout=50; PRAGMA synchronous=FULL;");
        const version = () => db!.prepare("PRAGMA user_version").get()?.["user_version"];
        if (version() === 0) {
          db.exec("PRAGMA journal_mode=WAL; BEGIN IMMEDIATE;");
          if (version() === 0) db.exec(SCHEMA);
          db.exec("COMMIT");
        }
        if (version() === 1) {
          db.exec("BEGIN IMMEDIATE");
          if (version() === 1) db.exec(MIGRATE_RECOVERY);
          db.exec("COMMIT");
        }
        if (version() !== 2) throw new Error("unsupported purge queue schema");
        // BEGIN IMMEDIATE takes both writer locks for a short local check.
        // This connection only reads the index. Both locks end before RPC.
        if (lockTasksIndex)
          db.prepare("ATTACH DATABASE ? AS purge_index").run(
            purgeIndexUri(typeof lockTasksIndex === "string" ? lockTasksIndex : undefined),
          );
        db.exec(write ? "BEGIN IMMEDIATE" : "BEGIN");
        const result = fn(db, Date.now());
        db.exec("COMMIT");
        return result;
      } catch (error) {
        const code = (error as { errcode?: number }).errcode;
        if (
          (code !== undefined && [5, 6].includes(code & 255)) ||
          /database (?:table )?is (?:busy|locked)/i.test(String(error))
        ) {
          if (!ms) return { kind: "lock_busy", retryAfterMs: 160 };
        } else {
          return { kind: "store_unavailable", error: String(error) };
        }
      } finally {
        db?.close();
      }
      await delay(ms);
    }
    return { kind: "lock_busy", retryAfterMs: 160 };
  }

  enqueue(workspacePath: string, rows: readonly PurgeTaskSnapshot[]) {
    const key = purgeWorkspaceKey(workspacePath);
    const requestId = randomUUID();
    if (!rows.length) return Promise.resolve(ok({ requestId, intents: [] as PurgeIntent[] }));
    const authorized = JSON.stringify(rows);
    return this.access(true, (db, now) => {
      const intents: PurgeIntent[] = [];
      const find = db.prepare(
        "SELECT * FROM purge_intents WHERE engine='zcode' AND workspace_key=? AND session_id=? AND archived_at IS NULL",
      );
      const findLegacy = db.prepare(
        "SELECT i.* FROM purge_intents i JOIN active_purge_locks l ON l.intent_id=i.intent_id " +
          "WHERE i.intent_id LIKE 'legacy:%' AND i.workspace_key=? AND i.session_id=? AND l.session_id=i.session_id",
      );
      const insert = db.prepare(
        "INSERT INTO purge_intents (intent_id,engine,workspace_key,workspace_path,session_id,recorded_at," +
          "snapshot_created_at,snapshot_updated_at,authorized_rows_json,state,operation_id,next_eligible_at," +
          "expires_at,armed_at_enqueue,created_at,updated_at) VALUES (?,'zcode',?,?,?,?,?,?,?,'queued',?,?,?,1,?,?)",
      );
      const map = db.prepare("INSERT INTO purge_request_intents VALUES (?,?,?)");
      for (const row of rows) {
        rearmGaveUp(db, key, [row.taskId], now);
        let intent = (find.get(key, row.taskId) ?? findLegacy.get(key, row.taskId)) as unknown as
          PurgeIntent | undefined;
        if (intent && SETTLED_STATES.has(intent.state) && !hasBarrier(db, intent.intent_id)) {
          update(db, intent, now, { archived_at: now });
          intent = undefined;
        }
        if (intent?.state === "queued") update(db, intent, now, { expires_at: now + 30 * DAY_MS });
        if (!intent) {
          const id = randomUUID();
          insert.run(
            id,
            key,
            workspacePath,
            row.taskId,
            now,
            row.createdAt,
            row.updatedAt,
            authorized,
            randomUUID(),
            now,
            now + 30 * DAY_MS,
            now,
            now,
          );
          intent = intentById(db, id)!;
        }
        map.run(requestId, intent.intent_id, now);
        intents.push(intent);
      }
      return ok({ requestId, intents });
    });
  }

  recordProjections(entries: readonly { intentId: string; result: PurgeProjection }[]) {
    return this.access(true, (db, now) => {
      for (const { intentId, result } of entries) {
        const current = intentById(db, intentId);
        if (
          !current ||
          current.projection_applied ||
          current.archived_at !== null ||
          !["queued", "claiming"].includes(current.state)
        )
          continue;
        recordProjection(db, current, now, result);
      }
      return ok(undefined);
    });
  }

  projectIntents(intentIds: readonly string[], dbPath?: string, binding?: QueuedPurgeRequest) {
    return this.access(
      true,
      (db, now) => {
        const results = new Map<string, PurgeProjection>();
        for (const id of intentIds) {
          const intent = binding ? withBinding(db, binding) : intentById(db, id);
          if (
            !intent ||
            intent.intent_id !== id ||
            intent.archived_at !== null ||
            !["queued", "claiming"].includes(intent.state) ||
            (intent.projection_applied && !binding) ||
            (binding && (intent.claim_expires_at ?? 0) <= now)
          )
            continue;
          let result: PurgeProjection;
          db.exec("SAVEPOINT project_purge_task");
          try {
            result = projectPurgeTask(
              db,
              {
                taskId: intent.session_id,
                createdAt: intent.snapshot_created_at,
                updatedAt: intent.snapshot_updated_at!,
              },
              intent.workspace_path,
              "purge_index.tasks",
            );
          } catch {
            db.exec("ROLLBACK TO project_purge_task");
            result = { status: "unavailable" };
          }
          db.exec("RELEASE project_purge_task");
          recordProjection(db, intent, now, result);
          results.set(intent.session_id, result);
        }
        return ok(results);
      },
      dbPath ?? true,
    );
  }

  claim(
    intentId: string,
    canClaim: (ids: readonly string[]) => boolean = () => true,
    closing = () => false,
  ) {
    return this.access(true, (db, now) => {
      if (closing()) return superseded("hub_closed");
      const intent = intentById(db, intentId);
      if (
        !intent ||
        (intent.archived_at !== null && !intent.intent_id.startsWith("legacy:")) ||
        !CLAIMABLE_STATES.has(intent.state) ||
        (intent.state === "gave_up" && !ownsAdmission(db, intent)) ||
        deadline(intent, now) > now
      )
        return superseded(intent?.state);
      const preAdmission = intent.state === "queued" || intent.state === "claiming";
      if (expiredBeforeAdmission(db, intent, now)) {
        stop(db, intent, now, "gave_up", "expired_ttl", false);
        return superseded("gave_up");
      }
      const ids = ownedIds(intent);
      if (preAdmission && (conflicts(db, ids, intentId) || !canClaim(ids))) {
        postpone(db, intent, now, "queued", "unavailable", "live session or purge lock");
        return superseded("deferred");
      }
      if (intent.state === "incomplete_retry" && !canClaim(ids)) {
        postpone(db, intent, now, "incomplete_retry", "unavailable", "live session");
        return superseded("deferred");
      }
      const state = preAdmission
        ? "claiming"
        : intent.state === "executing"
          ? "reconciling"
          : intent.state;
      if (intent.state === "executing") setBarrierPhase(db, intent, "reconciling", now);
      update(db, intent, now, {
        state,
        claim_token: randomUUID(),
        claim_expires_at: now + LEASE_MS,
        dispatch_started: 0,
        ...(preAdmission && { owner_pid: process.pid, claimed_at: now }),
        ...(state === "gave_up" && { last_disposition: "rechecking" }),
      });
      return ok(bindings(intentById(db, intentId)!));
    });
  }

  beginDispatch(workspacePath: string, binding: QueuedPurgeRequest) {
    const key = purgeWorkspaceKey(workspacePath);
    return this.access(true, (db, now) => {
      const intent = withBinding(db, binding);
      if (!intent || intent.engine !== "zcode" || intent.workspace_key !== key) return superseded();
      if (intent.dispatch_started || intent.state === "executing") {
        return superseded("in_progress");
      }
      if ((intent.claim_expires_at ?? 0) <= now) return superseded(intent.state);
      update(db, intent, now, { dispatch_started: 1, claim_expires_at: now + LEASE_MS });
      return ok(intent);
    });
  }

  renewClaim(binding: QueuedPurgeRequest) {
    return this.access(true, (db, now) => {
      const intent = withBinding(db, binding);
      if (
        !intent ||
        !intent.dispatch_started ||
        (intent.claim_expires_at ?? 0) <= now ||
        !["claiming", "reconciling", "incomplete_retry", "gave_up"].includes(intent.state)
      ) {
        return superseded(intent?.state);
      }
      update(db, intent, now, { claim_expires_at: now + LEASE_MS });
      return ok(undefined);
    });
  }

  deferUndispatched(id: string, reason: string, closing: () => boolean) {
    return this.access(true, (db, now) => {
      const intent = intentById(db, id);
      if (
        !intent ||
        closing() ||
        !CLAIMABLE_STATES.has(intent.state) ||
        deadline(intent, now) > now
      ) {
        return superseded(intent?.state);
      }
      if (intent.state === "executing") {
        // Preserve the original attempt's settlement authority until a
        // capable worker is actually available to take over recovery.
        update(db, intent, now, {
          defer_count: intent.defer_count + 1,
          next_eligible_at: now + backoff(intent.defer_count + 1),
        });
      } else {
        postpone(
          db,
          intent,
          now,
          intent.state === "claiming" ? "queued" : intent.state,
          intent.state === "gave_up" && intent.last_disposition === "recheck_requested"
            ? "recheck_requested"
            : "unavailable",
          reason,
        );
      }
      return ok(undefined);
    });
  }

  defer(
    binding: QueuedPurgeRequest,
    reason: string,
    outcome: "defer" | "blocked" | "terminal" = "defer",
    disposition = "unavailable",
    relayFailed = false,
  ) {
    return this.access(true, (db, now) => {
      const intent = withBinding(db, binding);
      if (
        !intent ||
        !["claiming", "reconciling", "incomplete_retry", "cleanup_pending"].includes(intent.state)
      ) {
        return superseded(intent?.state);
      }
      if (relayFailed && intent.dispatch_started) return superseded(intent.state);
      if (
        outcome !== "defer" &&
        (intent.state === "claiming" || intent.state === "incomplete_retry")
      ) {
        const barrier = hasBarrier(db, intent.intent_id);
        stop(db, intent, now, barrier ? "gave_up" : outcome, reason, barrier);
      } else {
        const state = intent.state === "claiming" ? "queued" : intent.state;
        postpone(db, intent, now, state, disposition, reason);
      }
      return ok(undefined);
    });
  }

  cancelDisarmed(binding: QueuedPurgeRequest, armed: () => boolean) {
    return this.access(true, (db, now) => {
      const intent = withBinding(db, binding);
      if (!intent || intent.state !== "claiming" || (intent.claim_expires_at ?? 0) <= now) {
        return superseded(intent?.state);
      }
      if (armed()) postpone(db, intent, now, "queued", "unavailable", "arming changed");
      else stop(db, intent, now, "terminal", "disarmed", false);
      return ok(undefined);
    });
  }

  admitExecute(
    binding: QueuedPurgeRequest,
    expectedAttempt: string | null,
    input: Admission,
    armed: () => boolean,
    live: (ids: readonly string[]) => boolean,
  ) {
    return this.access(
      true,
      (db, now) => {
        const intent = withBinding(db, binding);
        if (
          !intent ||
          !intent.dispatch_started ||
          intent.active_attempt_op_id !== expectedAttempt ||
          (intent.claim_expires_at ?? 0) <= now
        )
          return superseded(intent?.state);
        const replay =
          input.replay &&
          intent.state === "reconciling" &&
          !intent.replayed_attempt &&
          input.revision === intent.revision &&
          intent.execute_attempts < PURGE_EXECUTE_CAP &&
          (intent.rpc_finished === 1 || input.finishedRpcId === intent.rpc_id) &&
          !!expectedAttempt;
        if (!replay && intent.state !== "claiming" && intent.state !== "incomplete_retry") {
          return superseded(intent.state);
        }
        if (
          !input.completed &&
          intent.state === "incomplete_retry" &&
          intent.rpc_finished !== 1 &&
          input.finishedRpcId !== intent.rpc_id
        ) {
          return superseded("execution_not_confirmed");
        }
        if (expiredBeforeAdmission(db, intent, now)) {
          stop(db, intent, now, "gave_up", "expired_ttl", false);
          return superseded("gave_up");
        }
        const barrier = hasBarrier(db, intent.intent_id);
        if (barrier) {
          if (!ownsAdmission(db, intent)) return superseded("admission_lost");
          if (!input.completed && now >= intent.expires_at) {
            stop(db, intent, now, "gave_up", "expired_admission", true);
            return superseded("gave_up");
          }
          const existing = ownedIds(intent);
          if (
            input.ids.length !== existing.length ||
            !existing.every((id) => input.ids.includes(id))
          ) {
            stop(db, intent, now, "gave_up", "preview owned set changed", true);
            return superseded("gave_up");
          }
        }
        if (!input.completed && !armed()) {
          stop(db, intent, now, barrier ? "gave_up" : "terminal", "disarmed", barrier);
          return superseded("disarmed");
        }
        if (
          !intent.projection_applied ||
          live(input.ids) ||
          conflicts(db, input.ids, intent.intent_id)
        ) {
          postpone(
            db,
            intent,
            now,
            intent.state === "claiming" ? "queued" : intent.state,
            "unavailable",
            "projection pending, live session or purge lock",
          );
          return superseded("deferred");
        }
        if (
          input.indexProof &&
          !attributionStillMatches(db, intent.workspace_path, input.indexProof)
        ) {
          const next = intent.state === "claiming" ? "queued" : intent.state;
          postpone(db, intent, now, next, "unavailable", "task attribution changed during preview");
          return superseded("deferred");
        }
        if (!input.completed && !replay && intent.execute_attempts >= PURGE_EXECUTE_CAP) {
          stop(db, intent, now, "gave_up", "execute attempts exhausted", barrier);
          return superseded("gave_up");
        }
        return admit(db, intent, now, input);
      },
      !!input.indexProof,
    );
  }

  reserveLegacy(
    workspacePath: string,
    sessionId: string,
    input: Admission & { indexProof: PurgeIndexProof[] },
    snapshots: readonly PurgeTaskSnapshot[],
    armed: () => boolean,
    live: (ids: readonly string[]) => boolean,
  ) {
    const id = "legacy:" + randomUUID();
    const key = purgeWorkspaceKey(workspacePath);
    return this.access(
      true,
      (db, now) => {
        if (!armed()) return superseded("disarmed");
        if (live(input.ids) || conflicts(db, input.ids, id)) {
          rearmGaveUp(db, key, input.ids, now);
          return superseded("owned_set_busy");
        }
        if (!attributionStillMatches(db, workspacePath, input.indexProof)) {
          return superseded("attribution_conflict");
        }
        // A direct armed request has its own durable recovery record, outside
        // project enqueue's active uniqueness constraint and request mappings.
        db.prepare(
          "INSERT INTO purge_intents (intent_id,engine,workspace_key,workspace_path,session_id,archived_at,recorded_at," +
            "snapshot_created_at,authorized_rows_json,state,claim_token,claim_expires_at,dispatch_started,operation_id," +
            "projection_applied,next_eligible_at,expires_at,armed_at_enqueue,created_at,updated_at) " +
            "VALUES (?,'zcode',?,?,?,?,?,0,?,'claiming',?,?,1,?,1,?,?,1,?,?)",
        ).run(
          id,
          key,
          workspacePath,
          sessionId,
          now,
          now,
          JSON.stringify(snapshots),
          randomUUID(),
          now + LEASE_MS,
          randomUUID(),
          now,
          now + 30 * DAY_MS,
          now,
          now,
        );
        const intent = intentById(db, id)!;
        update(db, intent, now, { legacy_proof_json: JSON.stringify(input.indexProof) });
        return admit(db, intent, now, input);
      },
      true,
    );
  }

  requestDirectRecheck(workspacePath: string, sessionId: string) {
    const key = purgeWorkspaceKey(workspacePath);
    return this.access(true, (db, now) => {
      rearmGaveUp(db, key, [sessionId], now);
      return ok(conflicts(db, [sessionId], ""));
    });
  }

  noteRecheckIncubation(id: string) {
    return this.access(true, (db, now) => {
      const row = intentById(db, id);
      if (row?.state !== "gave_up" || row.last_disposition !== "recheck_requested")
        return ok(false);
      update(db, row, now, { last_disposition: "recheck_incubated" });
      return ok(true);
    });
  }

  settleExecute(
    binding: QueuedPurgeRequest,
    attempt: string,
    disposition: ExecuteDisposition,
    returned = false,
  ) {
    return this.access(true, (db, now) => {
      const intent = withBinding(db, binding);
      if (!intent || intent.active_attempt_op_id !== attempt || intent.state !== "executing") {
        return superseded(intent?.state);
      }
      if (!ownsAdmission(db, intent)) return superseded("admission_lost");
      if (returned || disposition.kind !== "unconfirmed") {
        update(db, intent, now, { rpc_finished: 1 });
      }
      if (disposition.kind === "completed") {
        enterCleanup(db, intent, now);
      } else if (disposition.kind === "incomplete") {
        const receipt = { receipt_json: JSON.stringify(disposition.receipt) };
        if (intent.execute_attempts >= PURGE_EXECUTE_CAP) {
          stop(db, intent, now, "gave_up", disposition.reason, true, receipt);
        } else {
          setBarrierPhase(db, intent, "unresolved_receipt", now);
          postpone(db, intent, now, "incomplete_retry", "incomplete", disposition.reason, receipt);
        }
      } else if (disposition.kind === "refused") {
        // `blocked` is upstream's word for "nothing was admitted": it answers
        // so before `beginSessionDeletion`, and a receipt already on disk would
        // have been resumed, not refused. That holds for a replay too, so a
        // refusal without a receipt on record always hands the session back —
        // a barrier kept here for a refused replay had no later exit.
        const preserve = !!intent.receipt_json;
        if (!preserve) releaseBarrier(db, intent);
        else setBarrierPhase(db, intent, "unresolved_receipt", now);
        if (intent.intent_id.startsWith("legacy:") && !preserve) {
          stop(db, intent, now, "terminal", disposition.reason, false, { execute_attempts: 0 });
        } else {
          postpone(
            db,
            intent,
            now,
            preserve ? "incomplete_retry" : "queued",
            "blocked",
            disposition.reason,
            {
              execute_attempts:
                intent.execute_attempts - Number(intent.charged_attempt_op_id === attempt),
              charged_attempt_op_id: null,
              ...(!preserve && {
                owned_session_ids_json: null,
                confirmed_owned_identities_json: null,
                owned_created_at_json: null,
              }),
            },
          );
        }
      } else if (
        disposition.kind === "terminal" &&
        (!intent.replayed_attempt || !intent.receipt_json)
      ) {
        // A definitive zero-admission answer ends the attempt, replayed or not;
        // only a receipt on record still has to be resolved.
        const preserve = !!intent.receipt_json;
        stop(db, intent, now, preserve ? "gave_up" : "terminal", disposition.reason, preserve, {
          execute_attempts:
            intent.execute_attempts - Number(intent.charged_attempt_op_id === attempt),
          charged_attempt_op_id: null,
        });
      } else {
        setBarrierPhase(db, intent, "reconciling", now);
        postpone(db, intent, now, "reconciling", "unconfirmed", disposition.reason);
      }
      return ok(undefined);
    });
  }

  recordRpcFinished(id: string, attempt: string, rpcId: string, lateRefusal?: ExecuteDisposition) {
    return this.access(true, (db, now) => {
      const intent = intentById(db, id);
      if (
        !intent ||
        intent.active_attempt_op_id !== attempt ||
        intent.rpc_id !== rpcId ||
        !["executing", "reconciling", "gave_up"].includes(intent.state) ||
        !ownsAdmission(db, intent)
      ) {
        return superseded(intent?.state);
      }
      if (
        lateRefusal &&
        (lateRefusal.kind === "refused" || lateRefusal.kind === "terminal") &&
        !intent.receipt_json
      ) {
        const changes = {
          rpc_finished: 1,
          execute_attempts:
            intent.execute_attempts - Number(intent.charged_attempt_op_id === attempt),
          charged_attempt_op_id: null,
        };
        if (
          lateRefusal.kind === "terminal" ||
          intent.intent_id.startsWith("legacy:") ||
          intent.state === "gave_up"
        ) {
          stop(db, intent, now, "terminal", lateRefusal.reason, false, changes);
        } else {
          releaseBarrier(db, intent);
          postpone(db, intent, now, "queued", "blocked", lateRefusal.reason, {
            ...changes,
            owned_session_ids_json: null,
            confirmed_owned_identities_json: null,
            owned_created_at_json: null,
          });
        }
        return ok(undefined);
      }
      update(db, intent, now, {
        rpc_finished: 1,
        ...(intent.state !== "executing" && {
          next_eligible_at: now,
        }),
        ...(intent.state === "gave_up" && { last_disposition: "recheck_requested" }),
      });
      return ok(undefined);
    });
  }

  settleRecovery(
    binding: QueuedPurgeRequest,
    attempt: string,
    outcome: "completed" | "absent" | "incomplete" | "inconclusive",
    reason: string,
    finishedRpcId?: string | null,
  ) {
    return this.access(true, (db, now) => {
      const intent = withBinding(db, binding);
      const receiptChecked = intent?.state === "incomplete_retry" && outcome !== "incomplete";
      if (
        !intent ||
        (intent.state !== "reconciling" && intent.state !== "gave_up" && !receiptChecked) ||
        intent.active_attempt_op_id !== attempt ||
        !intent.dispatch_started ||
        (intent.claim_expires_at ?? 0) <= now ||
        !ownsAdmission(db, intent)
      ) {
        return superseded(intent?.state);
      }
      if (outcome === "completed") enterCleanup(db, intent, now);
      else if (outcome === "absent") {
        if (!intent.rpc_finished && finishedRpcId !== intent.rpc_id)
          return superseded(intent.state);
        stop(db, intent, now, "terminal", reason, false, { receipt_json: null });
        update(db, intent, now, { last_disposition: "backend_absent" });
      } else if (intent.state === "gave_up") {
        update(db, intent, now, {
          // A new matching Delete wakes this read-only check; no endless spawn.
          next_eligible_at:
            intent.last_disposition === "recheck_requested" ? now : Number.MAX_SAFE_INTEGER,
          last_error: reason,
          claim_token: null,
          claim_expires_at: null,
        });
      } else if (
        outcome === "incomplete" &&
        (intent.rpc_finished === 1 || finishedRpcId === intent.rpc_id) &&
        intent.execute_attempts < PURGE_EXECUTE_CAP
      ) {
        setBarrierPhase(db, intent, "unresolved_receipt", now);
        postpone(db, intent, now, "incomplete_retry", "incomplete", reason, {
          receipt_json: intent.receipt_json ?? JSON.stringify({ source: "owned upstream preview" }),
          rpc_finished: 1,
        });
      } else {
        setBarrierPhase(db, intent, "reconciling", now);
        const changes = { recon_attempts: intent.recon_attempts + 1 };
        if (changes.recon_attempts >= RECON_CAP)
          stop(db, intent, now, "gave_up", reason, true, changes);
        else postpone(db, intent, now, "reconciling", "unconfirmed", reason, changes);
      }
      return ok(undefined);
    });
  }

  deleteCleanupRows(binding: QueuedPurgeRequest) {
    return this.access(
      true,
      (db, now) => {
        const intent = withBinding(db, binding);
        if (!intent || !ownsCleanup(db, intent, now)) return superseded(intent?.state);
        const owned = new Set(ownedIds(intent));
        const identities = JSON.parse(
          intent.confirmed_owned_identities_json ?? "[]",
        ) as PurgeTaskIdentity[];
        const rows = deleteTaskRowsForWorkspace(
          db,
          identities.filter(({ sessionId }) => owned.has(sessionId)),
          intent.workspace_path,
          intent.intent_id.startsWith("legacy:") ? intent.session_id : undefined,
        );
        for (const proof of JSON.parse(intent.legacy_proof_json ?? "[]") as PurgeIndexProof[]) {
          if (!proof.dirtyRows || proof.cleanupAllowed === false || !owned.has(proof.sessionId))
            continue;
          if (!attributionStillMatches(db, intent.workspace_path, [proof])) {
            rows.set(proof.sessionId, "identity_changed");
            continue;
          }
          db.prepare("UPDATE purge_index.tasks SET archived=1 WHERE task_id=? AND deleted=1").run(
            proof.sessionId,
          );
          rows.set(proof.sessionId, "retired_dirty");
        }
        return ok(rows);
      },
      true,
    );
  }

  clearCleanupArchives(
    binding: QueuedPurgeRequest,
    ids: readonly string[],
    clear: (ids: string[]) => boolean,
  ) {
    return this.access(
      true,
      (db, now) => {
        const intent = withBinding(db, binding);
        if (!intent || !ownsCleanup(db, intent, now)) {
          return superseded(intent?.state);
        }
        const read = db.prepare("SELECT 1 FROM purge_index.tasks WHERE task_id=? LIMIT 1");
        const owned = new Set(ownedIds(intent));
        const absent: string[] = [];
        const replaced: string[] = [];
        for (const id of ids) if (owned.has(id)) (read.get(id) ? replaced : absent).push(id);
        if (absent.length && !clear(absent)) {
          return { kind: "store_unavailable", error: "archive cleanup unavailable" };
        }
        return ok(replaced);
      },
      true,
    );
  }

  finishCleanup(binding: QueuedPurgeRequest, warning: string | null, retry: boolean) {
    return this.access(true, (db, now) => {
      const intent = withBinding(db, binding);
      if (!intent || intent.state !== "cleanup_pending") return superseded(intent?.state);
      if (retry && now < intent.expires_at)
        postpone(db, intent, now, "cleanup_pending", "completed", "cleanup pending", {
          cleanup_warning: warning ?? intent.cleanup_warning,
        });
      else {
        update(db, intent, now, {
          state: "completed",
          receipt_json: null,
          claim_token: null,
          claim_expires_at: null,
          last_error: null,
          cleanup_warning: warning ?? intent.cleanup_warning,
        });
        releaseBarrier(db, intent);
      }
      return ok(undefined);
    });
  }

  private restoreProjections(ids: readonly string[]) {
    return this.access(
      true,
      (db, now) => {
        const newer = db.prepare(
          "SELECT 1 FROM purge_intents WHERE engine=? AND session_id=? AND intent_id<>? AND created_at>=? LIMIT 1",
        );
        // A request the client repeated maps onto the same intent; that alone
        // is no reason to keep its tombstone once the request is undone.
        const held = db.prepare("SELECT 1 FROM active_purge_locks WHERE engine=? AND session_id=?");
        let deferred = false;
        for (const id of ids) {
          const row = intentById(db, id);
          if (!row?.restore_pending) continue;
          if (held.get(row.engine, row.session_id)) {
            deferred = true;
            continue;
          }
          const identity =
            row.projection_identity_json &&
            (JSON.parse(row.projection_identity_json) as PurgeTaskIdentity);
          if (identity && !newer.get(row.engine, row.session_id, id, row.created_at)) {
            unretirePurgeProjection(db, identity);
          }
          update(db, row, now, { restore_pending: 0 });
        }
        return ok(deferred);
      },
      true,
    );
  }

  async schedule() {
    const result = await this.access(true, (db, now) => {
      const rows = all<PurgeIntent>(
        db,
        "SELECT * FROM purge_intents WHERE state IN ('queued','claiming','executing','reconciling','incomplete_retry','cleanup_pending')" +
          " OR (state='gave_up' AND EXISTS (SELECT 1 FROM active_purge_locks l WHERE l.intent_id=purge_intents.intent_id))",
      );
      const due: PurgeIntent[] = [];
      let next = Infinity;
      for (const row of rows) {
        const at = deadline(row, now);
        if (row.state === "gave_up" && at === Number.MAX_SAFE_INTEGER) continue;
        if (at <= now) {
          if (expiredBeforeAdmission(db, row, now)) {
            stop(db, row, now, "gave_up", "expired_ttl", false);
          } else if (
            row.expires_at <= now &&
            ["incomplete_retry", "reconciling"].includes(row.state) &&
            hasBarrier(db, row.intent_id)
          ) {
            stop(db, row, now, "gave_up", "expired_admission", true);
          } else if (row.expires_at <= now && row.state === "cleanup_pending") {
            update(db, row, now, {
              state: "completed",
              claim_token: null,
              claim_expires_at: null,
              receipt_json: null,
              cleanup_warning: row.cleanup_warning ?? "cleanup time limit reached",
            });
            releaseBarrier(db, row);
          } else due.push(row);
        } else next = Math.min(next, at);
      }
      // Never prune unsettled history or an unresolved owned-set barrier.
      const safeHistory =
        "state IN ('completed','blocked','terminal','gave_up') AND receipt_json IS NULL AND restore_pending=0 " +
        "AND NOT EXISTS (SELECT 1 FROM active_purge_locks l WHERE l.intent_id=purge_intents.intent_id)";
      db.prepare(
        "DELETE FROM purge_intents WHERE " +
          safeHistory +
          " AND (settled_at<? OR intent_id IN (" +
          "SELECT intent_id FROM purge_intents WHERE " +
          safeHistory +
          " ORDER BY settled_at DESC, intent_id LIMIT -1 OFFSET 1000))",
      ).run(now - 14 * DAY_MS);
      db.exec(
        "DELETE FROM purge_request_intents WHERE NOT EXISTS " +
          "(SELECT 1 FROM purge_intents i WHERE i.intent_id=purge_request_intents.intent_id)",
      );
      const restore = all<{ intent_id: string }>(
        db,
        "SELECT i.intent_id FROM purge_intents i WHERE i.restore_pending=1 AND NOT EXISTS " +
          "(SELECT 1 FROM active_purge_locks l WHERE l.engine=i.engine AND l.session_id=i.session_id) LIMIT ?",
        PURGE_REQUEST_CAP,
      ).map((row) => row.intent_id);
      return ok({ due, next, restore });
    });
    if (result.kind !== "ok") return result;
    const { due, next, restore } = result.value;
    if (!restore.length) return ok({ due, next });
    const restored = await this.restoreProjections(restore);
    if (restored.kind !== "ok" || restored.value) {
      return ok({ due, next: Math.min(next, Date.now() + 30_000) });
    }
    return ok({
      due,
      next: restore.length === PURGE_REQUEST_CAP ? Math.min(next, Date.now() + 1000) : next,
    });
  }

  status(workspacePath?: string, requestId?: string, includeSettled = false) {
    const key = workspacePath ? purgeWorkspaceKey(workspacePath) : undefined;
    return this.access(false, (db) => {
      const predicates: string[] = [];
      const args: string[] = [];
      if (key) {
        predicates.push("workspace_key=?");
        args.push(key);
      }
      if (requestId !== undefined) {
        predicates.push(
          "EXISTS (SELECT 1 FROM purge_request_intents r WHERE r.intent_id=i.intent_id AND request_id=?)",
        );
        args.push(requestId);
      } else if (!includeSettled) {
        predicates.push(
          "state NOT IN ('completed','terminal') AND (archived_at IS NULL OR intent_id LIKE 'legacy:%')",
        );
      }
      const where = predicates.length ? " WHERE " + predicates.join(" AND ") : "";
      const rows = all<PurgeIntent>(
        db,
        "SELECT * FROM purge_intents i" + where + " ORDER BY created_at DESC, intent_id",
        ...args,
      );
      return ok(
        rows.map((row) => {
          const hasActiveBarrier = hasBarrier(db, row.intent_id);
          return {
            intentId: row.intent_id,
            requestIds: all<{ request_id: string }>(
              db,
              "SELECT request_id FROM purge_request_intents WHERE intent_id=? ORDER BY created_at, request_id",
              row.intent_id,
            ).map((mapping) => mapping.request_id),
            sessionId: row.session_id,
            workspacePath: row.workspace_path,
            state: row.state,
            lastDisposition: row.last_disposition,
            lastError: row.last_error,
            cleanupWarning: row.cleanup_warning,
            executeAttempts: row.execute_attempts,
            reconAttempts: row.recon_attempts,
            deferCount: row.defer_count,
            hasActiveBarrier,
            recordedAt: row.recorded_at,
            createdAt: row.created_at,
            updatedAt: row.updated_at,
            settledAt: row.settled_at,
            archivedAt: row.archived_at,
          };
        }),
      );
    });
  }
}

export const purgeQueue = new PurgeQueue();
