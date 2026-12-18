import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { DatabaseSync as SQLite } from "node:sqlite";

import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

const realSqlite = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");

interface TrackedOpen {
  location: string;
  options: Record<string, unknown> | undefined;
  closed: boolean;
}

const sqliteOpens = vi.hoisted(() => ({
  calls: [] as TrackedOpen[],
  failSql: "",
  onBusy: undefined as (() => void) | undefined,
}));

vi.mock("node:sqlite", () => {
  const real = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
  class TrackingDatabaseSync extends real.DatabaseSync {
    readonly #record: TrackedOpen;
    constructor(location: string | URL | Buffer, options?: Record<string, unknown>) {
      super(location as never, options as never);
      this.#record = { location: String(location), options, closed: false };
      sqliteOpens.calls.push(this.#record);
    }
    override prepare(sql: string): ReturnType<SQLite["prepare"]> {
      if (sqliteOpens.failSql && sql.includes(sqliteOpens.failSql)) {
        sqliteOpens.onBusy?.();
        throw new Error("database is locked");
      }
      return super.prepare(sql);
    }
    override close(): void {
      super.close();
      this.#record.closed = true;
    }
  }
  return { ...real, DatabaseSync: TrackingDatabaseSync };
});

import type { ZcodeBackend } from "../src/backend/client.js";
import { listSessions } from "../src/handlers/session.js";
import { ZcodeAcpServer } from "../src/server.js";
import { readListingTaskIndex, reviveTombstonesOnActivity } from "../src/tasks-index.js";
import { ZCODE_CREDS_PATH } from "../src/utils.js";

const WORKSPACE = "/test/project-tasks-index";
const INDEX_PATH = path.join(path.dirname(ZCODE_CREDS_PATH), "tasks-index.sqlite");

function removeIndexFiles(): void {
  for (const file of [INDEX_PATH, `${INDEX_PATH}-wal`, `${INDEX_PATH}-shm`]) {
    rmSync(file, { force: true });
  }
}

function withRawDb<T>(fn: (db: SQLite) => T): T {
  mkdirSync(path.dirname(INDEX_PATH), { recursive: true });
  const db = new realSqlite.DatabaseSync(INDEX_PATH);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

function createTasksTable(): void {
  withRawDb((db) => {
    db.exec(
      "CREATE TABLE tasks (" +
        "workspace_key TEXT, workspace_path TEXT, workspace_identity TEXT, task_id TEXT, " +
        "title TEXT, task_status TEXT, provider TEXT, mode TEXT, model TEXT, " +
        "created_at INTEGER, updated_at INTEGER, unread_at INTEGER, pinned INTEGER, " +
        "archived INTEGER DEFAULT 0, deleted INTEGER DEFAULT 0, title_overridden INTEGER DEFAULT 0, " +
        "meta_json TEXT, searchable_text TEXT, PRIMARY KEY (workspace_key, task_id))",
    );
  });
}

function seedRow(row: {
  taskId: string;
  workspacePath?: string;
  title?: string;
  deleted?: number;
  archived?: number;
  titleOverridden?: number;
}): void {
  const ws = row.workspacePath ?? WORKSPACE;
  withRawDb((db) => {
    db.prepare(
      "INSERT INTO tasks (workspace_key, workspace_path, task_id, title, created_at, updated_at, archived, deleted, title_overridden) " +
        "VALUES (?, ?, ?, ?, 1000, 2000, ?, ?, ?)",
    ).run(
      ws,
      ws,
      row.taskId,
      row.title ?? "",
      row.archived ?? 0,
      row.deleted ?? 0,
      row.titleOverridden ?? 0,
    );
  });
}

function readRow(
  taskId: string,
): { deleted: number; archived: number; title: string; title_overridden: number } | undefined {
  return withRawDb(
    (db) =>
      db
        .prepare("SELECT deleted, archived, title, title_overridden FROM tasks WHERE task_id=?")
        .get(taskId) as
        { deleted: number; archived: number; title: string; title_overridden: number } | undefined,
  );
}

interface BackendSessionRow {
  sessionId: string;
  title?: string;
  updatedAt?: number;
  workspace?: { workspacePath: string };
}

function makeServer(
  rows: BackendSessionRow[],
  opts: {
    onSessionIdsProbe?: (ids: string[]) => Promise<{
      result?: { sessions: Array<{ sessionId: string }> };
      error?: { code: number; message: string };
    }>;
  } = {},
) {
  const request = vi.fn(async (id: number, method: string, params: Record<string, unknown>) => {
    if (method === "session/list" && Array.isArray(params.sessionIds)) {
      if (opts.onSessionIdsProbe) {
        const res = await opts.onSessionIdsProbe(params.sessionIds as string[]);
        return { id, ...res };
      }
      const wanted = new Set(params.sessionIds as string[]);
      return {
        id,
        result: {
          sessions: rows
            .filter((r) => wanted.has(r.sessionId))
            .map((r) => ({ sessionId: r.sessionId })),
        },
      };
    }
    if (method === "session/list") {
      return {
        id,
        result: {
          sessions: rows.map((r) => ({
            sessionId: r.sessionId,
            workspace: r.workspace ?? { workspacePath: WORKSPACE },
            title: r.title,
            updatedAt: r.updatedAt ?? 1_700_000_000_000,
          })),
        },
      };
    }
    return { id, result: {} };
  });
  const server = new ZcodeAcpServer();
  onTestFinished(() => server.dispose());
  const backend = { isDead: false, request } as unknown as ZcodeBackend;
  server.backend = backend;
  return { server, request };
}

beforeEach(() => {
  removeIndexFiles();
  sqliteOpens.calls.length = 0;
  sqliteOpens.failSql = "";
  sqliteOpens.onBusy = undefined;
  onTestFinished(() => removeIndexFiles());
});

it.each([
  {
    sql: "title_overridden=1",
    expected: [{ id: "s-vis", title: "Stale" }],
  },
  {
    sql: "deleted=1 OR archived=1",
    expected: [
      { id: "s-vis", title: "Pinned" },
      { id: "s-del", title: "Deleted" },
    ],
  },
])(
  "preserves the other overlay when $sql stays locked and closes handles before backoff",
  async ({ sql, expected }) => {
    createTasksTable();
    seedRow({ taskId: "s-vis", title: "Pinned", titleOverridden: 1 });
    seedRow({ taskId: "s-del", deleted: 1 });
    const { server } = makeServer([
      { sessionId: "s-vis", title: "Stale" },
      { sessionId: "s-del", title: "Deleted" },
    ]);
    const closedDuringRetry: boolean[] = [];
    sqliteOpens.failSql = sql;
    sqliteOpens.onBusy = () => {
      setTimeout(() => closedDuringRetry.push(sqliteOpens.calls.every((c) => c.closed)), 0);
    };

    const result = await listSessions(server, { cwd: WORKSPACE });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(result.sessions.map((s) => ({ id: s.sessionId, title: s.title }))).toEqual(expected);
    expect(closedDuringRetry.length).toBeGreaterThan(0);
    expect(closedDuringRetry.every(Boolean)).toBe(true);
    expect(sqliteOpens.calls.every((c) => c.closed)).toBe(true);
  },
);

describe("listSessions tasks-index single-open read consolidation", () => {
  it("opens tasks-index.sqlite once read-only on the common visible-workspace path and sees cross-request writes immediately", async () => {
    createTasksTable();
    seedRow({ taskId: "s-vis", title: "Backend title" });
    seedRow({ taskId: "s-renamed", title: "User Renamed", titleOverridden: 1 });
    seedRow({ taskId: "s-deleted", title: "Deleted", deleted: 1 });
    seedRow({ taskId: "s-archived", title: "Archived", archived: 1 });
    seedRow({
      taskId: "s-del-renamed",
      title: "Deleted Renamed",
      deleted: 1,
      titleOverridden: 1,
    });

    const { server } = makeServer([
      { sessionId: "s-vis", title: "Backend title" },
      { sessionId: "s-renamed", title: "Stale backend title" },
      { sessionId: "s-deleted", title: "Deleted" },
      { sessionId: "s-archived", title: "Archived" },
      { sessionId: "s-del-renamed", title: "Deleted Renamed" },
    ]);

    sqliteOpens.calls.length = 0;
    const first = await listSessions(server, { cwd: WORKSPACE });

    expect(sqliteOpens.calls.length).toBeLessThanOrEqual(1);
    expect(sqliteOpens.calls).toHaveLength(1);
    expect(sqliteOpens.calls[0]!.options?.readOnly).toBe(true);
    expect(sqliteOpens.calls[0]!.closed).toBe(true);
    expect(first.sessions.map((s) => ({ id: s.sessionId, title: s.title }))).toEqual([
      { id: "s-vis", title: "Backend title" },
      { id: "s-renamed", title: "User Renamed" },
    ]);
    // Individually deleted row in a visible workspace stays tombstoned.
    expect(readRow("s-deleted")?.deleted).toBe(1);

    // Simulate another bridge renaming s-vis and soft-deleting s-renamed between requests.
    withRawDb((db) => {
      db.prepare("UPDATE tasks SET title=?, title_overridden=1 WHERE task_id=?").run(
        "Cross-bridge rename",
        "s-vis",
      );
      db.prepare("UPDATE tasks SET deleted=1 WHERE task_id=?").run("s-renamed");
    });

    sqliteOpens.calls.length = 0;
    const second = await listSessions(server, { cwd: WORKSPACE });

    expect(sqliteOpens.calls).toHaveLength(1);
    expect(sqliteOpens.calls[0]!.options?.readOnly).toBe(true);
    expect(sqliteOpens.calls[0]!.closed).toBe(true);
    expect(second.sessions.map((s) => ({ id: s.sessionId, title: s.title }))).toEqual([
      { id: "s-vis", title: "Cross-bridge rename" },
    ]);
  });

  it("opens tasks-index.sqlite once read-only when workspace has only archived rows or no indexed rows", async () => {
    createTasksTable();
    seedRow({ taskId: "s-arch", archived: 1 });
    seedRow({ taskId: "s-other-del", workspacePath: "/other/ws", deleted: 1 });

    const { server } = makeServer([
      { sessionId: "s-arch", title: "Archived" },
      { sessionId: "s-unindexed", title: "Fresh" },
    ]);

    sqliteOpens.calls.length = 0;
    const res = await listSessions(server, { cwd: WORKSPACE });

    expect(sqliteOpens.calls).toHaveLength(1);
    expect(sqliteOpens.calls[0]!.options?.readOnly).toBe(true);
    expect(sqliteOpens.calls[0]!.closed).toBe(true);
    expect(res.sessions.map((s) => s.sessionId)).toEqual(["s-unindexed"]);
    expect(readRow("s-arch")?.archived).toBe(1);
  });

  it("opens tasks-index.sqlite once read-only when cwd is omitted or '/' without reviving tombstones", async () => {
    createTasksTable();
    seedRow({ taskId: "s-del", deleted: 1 });
    seedRow({ taskId: "s-ren", title: "Pinned", titleOverridden: 1 });

    const { server } = makeServer([
      { sessionId: "s-del", title: "Del" },
      { sessionId: "s-ren", title: "Old" },
    ]);

    for (const params of [{}, { cwd: "/" }]) {
      sqliteOpens.calls.length = 0;
      const res = await listSessions(server, params);
      expect(sqliteOpens.calls).toHaveLength(1);
      expect(sqliteOpens.calls[0]!.options?.readOnly).toBe(true);
      expect(sqliteOpens.calls[0]!.closed).toBe(true);
      expect(res.sessions.map((s) => ({ id: s.sessionId, title: s.title }))).toEqual([
        { id: "s-ren", title: "Pinned" },
      ]);
      expect(readRow("s-del")?.deleted).toBe(1);
    }
  });

  it("does not open SQLite when tasks-index.sqlite does not exist", async () => {
    const { server } = makeServer([{ sessionId: "s-1", title: "One" }]);
    sqliteOpens.calls.length = 0;

    const res = await listSessions(server, { cwd: WORKSPACE });

    expect(sqliteOpens.calls).toHaveLength(0);
    expect(res.sessions.map((s) => s.sessionId)).toEqual(["s-1"]);
  });

  it("closes read handle before probeGone, retires gone rows, revives surviving tombstones with title overrides, then returns to 1 read-only open", async () => {
    createTasksTable();
    // Fully invisible workspace: 0 visible rows, 3 deleted+unarchived rows, 1 archived row.
    seedRow({ taskId: "s-survive", title: "Normal", deleted: 1 });
    seedRow({
      taskId: "s-survive-renamed",
      title: "Custom Title",
      deleted: 1,
      titleOverridden: 1,
    });
    seedRow({ taskId: "s-gone", title: "Physically Deleted", deleted: 1 });
    seedRow({ taskId: "s-archived", title: "User Archived", archived: 1 });

    let probeObservedAllHandlesClosed = false;
    let probedIds: string[] = [];

    const { server } = makeServer(
      [
        { sessionId: "s-survive", title: "Normal" },
        { sessionId: "s-survive-renamed", title: "Stale Backend Title" },
        { sessionId: "s-gone", title: "Physically Deleted" },
        { sessionId: "s-archived", title: "User Archived" },
      ],
      {
        onSessionIdsProbe: async (ids) => {
          probedIds = [...ids].sort();
          // Must never hold an open SQLite handle across async backend IPC.
          probeObservedAllHandlesClosed =
            sqliteOpens.calls.length > 0 && sqliteOpens.calls.every((c) => c.closed);
          return {
            result: {
              sessions: [{ sessionId: "s-survive" }, { sessionId: "s-survive-renamed" }],
            },
          };
        },
      },
    );

    sqliteOpens.calls.length = 0;
    const revived = await listSessions(server, { cwd: WORKSPACE });

    expect(probedIds).toEqual(["s-gone", "s-survive", "s-survive-renamed"]);
    expect(probeObservedAllHandlesClosed).toBe(true);
    expect(sqliteOpens.calls.every((c) => c.closed)).toBe(true);
    expect(sqliteOpens.calls[0]!.options?.readOnly).toBe(true);
    expect(revived.sessions.map((s) => ({ id: s.sessionId, title: s.title }))).toEqual([
      { id: "s-survive", title: "Normal" },
      { id: "s-survive-renamed", title: "Custom Title" },
    ]);
    expect(readRow("s-survive")?.deleted).toBe(0);
    expect(readRow("s-survive-renamed")?.deleted).toBe(0);
    expect(readRow("s-gone")).toMatchObject({ deleted: 1, archived: 1 });
    expect(readRow("s-archived")).toMatchObject({ deleted: 0, archived: 1 });

    // Next listing sees visible rows and takes the single read-only open path.
    sqliteOpens.calls.length = 0;
    const next = await listSessions(server, { cwd: WORKSPACE });
    expect(sqliteOpens.calls).toHaveLength(1);
    expect(sqliteOpens.calls[0]!.options?.readOnly).toBe(true);
    expect(sqliteOpens.calls[0]!.closed).toBe(true);
    expect(next.sessions.map((s) => s.sessionId)).toEqual(["s-survive", "s-survive-renamed"]);
  });

  it("skips mass revival when a visible row appears concurrently during probeGone", async () => {
    createTasksTable();
    seedRow({ taskId: "s-del-1", deleted: 1 });
    seedRow({ taskId: "s-del-2", deleted: 1 });

    const { server } = makeServer(
      [
        { sessionId: "s-del-1", title: "One" },
        { sessionId: "s-del-2", title: "Two" },
        { sessionId: "s-new-vis", title: "New" },
      ],
      {
        onSessionIdsProbe: async (ids) => {
          // Simulate another bridge creating a visible row while probe is in flight.
          seedRow({ taskId: "s-new-vis", deleted: 0, archived: 0 });
          return { result: { sessions: ids.map((sessionId) => ({ sessionId })) } };
        },
      },
    );

    const res = await listSessions(server, { cwd: WORKSPACE });
    expect(sqliteOpens.calls.every((c) => c.closed)).toBe(true);
    expect(readRow("s-del-1")?.deleted).toBe(1);
    expect(readRow("s-del-2")?.deleted).toBe(1);
    expect(res.sessions.map((s) => s.sessionId)).toEqual(["s-new-vis"]);
  });

  it("falls back to blind revival when probeGone fails", async () => {
    createTasksTable();
    seedRow({ taskId: "s-del", deleted: 1 });

    const { server } = makeServer([{ sessionId: "s-del", title: "Back" }], {
      onSessionIdsProbe: async () => ({
        error: { code: -32000, message: "transient backend error" },
      }),
    });

    const res = await listSessions(server, { cwd: WORKSPACE });
    expect(sqliteOpens.calls.every((c) => c.closed)).toBe(true);
    expect(readRow("s-del")?.deleted).toBe(0);
    expect(res.sessions.map((s) => s.sessionId)).toEqual(["s-del"]);
  });

  it("degrades gracefully on corrupt database and partial schema drift", async () => {
    // 1. Corrupt file → unfiltered sessions, never throws.
    mkdirSync(path.dirname(INDEX_PATH), { recursive: true });
    writeFileSync(INDEX_PATH, "not-a-sqlite-database", "utf8");
    const { server } = makeServer([
      { sessionId: "s-1", title: "One" },
      { sessionId: "s-2", title: "Two" },
    ]);

    const corruptRes = await listSessions(server, { cwd: WORKSPACE });
    expect(corruptRes.sessions.map((s) => s.sessionId)).toEqual(["s-1", "s-2"]);
    expect(sqliteOpens.calls.every((c) => c.closed)).toBe(true);

    // 2. Schema without title_overridden column → hidden filter still works, titles stay as-is.
    removeIndexFiles();
    withRawDb((db) => {
      db.exec(
        "CREATE TABLE tasks (workspace_path TEXT, task_id TEXT, deleted INTEGER DEFAULT 0, archived INTEGER DEFAULT 0)",
      );
      db.prepare("INSERT INTO tasks VALUES (?, ?, 0, 0)").run(WORKSPACE, "s-1");
      db.prepare("INSERT INTO tasks VALUES (?, ?, 1, 0)").run(WORKSPACE, "s-2");
    });

    sqliteOpens.calls.length = 0;
    const partialRes = await listSessions(server, { cwd: WORKSPACE });
    expect(sqliteOpens.calls).toHaveLength(1);
    expect(sqliteOpens.calls[0]!.options?.readOnly).toBe(true);
    expect(sqliteOpens.calls[0]!.closed).toBe(true);
    expect(partialRes.sessions.map((s) => ({ id: s.sessionId, title: s.title }))).toEqual([
      { id: "s-1", title: "One" },
    ]);
  });

  it("opens SQLite once read-only in reviveTombstonesOnActivity when a workspace is already visible", async () => {
    createTasksTable();
    seedRow({ taskId: "s-vis", deleted: 0, archived: 0 });
    seedRow({ taskId: "s-del", deleted: 1, archived: 0 });

    const probeGone = vi.fn(async () => new Set<string>());
    sqliteOpens.calls.length = 0;

    const revived = await reviveTombstonesOnActivity(
      { workspacePath: WORKSPACE, probeGone },
      INDEX_PATH,
    );

    expect(revived).toBe(0);
    expect(probeGone).not.toHaveBeenCalled();
    expect(sqliteOpens.calls).toHaveLength(1);
    expect(sqliteOpens.calls[0]!.options?.readOnly).toBe(true);
    expect(sqliteOpens.calls[0]!.closed).toBe(true);
    expect(readRow("s-del")?.deleted).toBe(1);
  });

  it("still returns hidden ids and overridden titles if the revival write fails", async () => {
    createTasksTable();
    seedRow({ taskId: "s-del", title: "Deleted", deleted: 1 });
    seedRow({
      taskId: "s-other-ren",
      workspacePath: "/other/ws",
      title: "Other Renamed",
      deleted: 0,
      titleOverridden: 1,
    });
    // Trigger aborts the revival UPDATE cleanly to simulate a write refusal without OS chmod flakes.
    withRawDb((db) => {
      db.exec(
        "CREATE TRIGGER deny_revive BEFORE UPDATE ON tasks BEGIN SELECT RAISE(ABORT, 'read-only simulation'); END",
      );
    });

    sqliteOpens.calls.length = 0;
    const state = await readListingTaskIndex({ workspacePath: WORKSPACE }, INDEX_PATH);

    expect(sqliteOpens.calls.every((c) => c.closed)).toBe(true);
    expect(state.hidden.has("s-del")).toBe(true);
    expect(state.overriddenTitles.get("s-other-ren")).toBe("Other Renamed");
  });
});
