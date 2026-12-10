import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, type RequestListener } from "node:http";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { recordMaterializedSession } from "../src/lazy-sessions.js";
import { zcodeBridgeTarget } from "../src/remote/endpoint.js";
import { writeHubHandoff } from "../src/remote/hub-handoff.js";
import { HubPurge } from "../src/remote/hub-purge.js";
import { type HubHandle, startHub } from "../src/remote/hub-server.js";
import { purgeQueue } from "../src/remote/purge-queue.js";
import { createQueuedPurgeHandler } from "../src/remote/session-delete-endpoint.js";
import { ZcodeAcpServer } from "../src/server.js";
import { markTasksPurgeQueued, reviveTombstonesOnActivity } from "../src/tasks-index.js";
import {
  barrier,
  enqueue,
  indexPath,
  intentRow,
  makeDue,
  resetPurgeFixture,
  seedTask,
  sidecarPath,
  sqlite,
  taskRow,
  value,
  workspace,
} from "./purge-fixture.js";

vi.mock("../src/quota/antigravity.js", () => ({ antigravityUsageStats: async () => null }));
const token = "hub-purge-test";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
beforeEach(() => {
  resetPurgeFixture();
  vi.stubEnv("ZCODE_ACP_DELETE_PURGE", "1");
});
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function boot(options: Partial<Parameters<typeof startHub>[0]> = {}) {
  const hub = await startHub({
    port: 0,
    host: "127.0.0.1",
    token,
    projectsDbPath: indexPath,
    spawnServe: () => null,
    // A real workspace build must not make these fixture bridges look stale.
    codePaths: {
      packageJson: path.join(path.dirname(indexPath), "fixture-package.json"),
      distDir: path.join(path.dirname(indexPath), "fixture-dist"),
    },
    ...options,
  });
  cleanups.push(() => hub.close());
  return hub;
}

function fetchHub(hub: HubHandle, route: string, body?: object) {
  return fetch("http://127.0.0.1:" + hub.port + route, {
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    ...(body && { method: "POST", body: JSON.stringify(body) }),
  });
}

function purge(hub: HubHandle, fields: object = {}) {
  return fetchHub(hub, "/api/projects/delete", {
    workspacePath: workspace,
    purge: true,
    ...fields,
  });
}

async function register(hub: HubHandle, port: number, fields: object = {}) {
  const reply = await fetchHub(hub, "/api/register", {
    id: "serve",
    token,
    origin: "serve",
    backendKind: "zcode",
    workspace,
    queuedPurgeVersion: 1,
    queuedPurgeBackendGeneration: 0,
    pid: process.pid,
    sessions: [],
    port,
    ...fields,
  });
  expect(reply.status).toBe(200);
}

async function status(hub: HubHandle, requestId: string) {
  const reply = await fetchHub(hub, "/api/projects/purge-status?requestId=" + requestId);
  expect(reply.status).toBe(200);
  return (await reply.json()) as { entries: Array<{ intentId: string; state: string }> };
}

async function listen(handler: RequestListener) {
  const http = createServer(handler);
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        http.closeAllConnections();
        http.close(() => resolve());
      }),
  );
  return (http.address() as { port: number }).port;
}

function gate() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release };
}

async function bridge(
  options: {
    ws?: string;
    hub?: HubHandle;
    intercept?: (method: string, params: Record<string, unknown>) => unknown;
    loseReply?: boolean;
  } = {},
) {
  const server = new ZcodeAcpServer();
  if (options.ws) vi.spyOn(server, "projectCwd").mockReturnValue(options.ws);
  const execute = vi.fn();
  const request = vi.fn(async (_id: number, method: string, params: Record<string, unknown>) => {
    if (method.endsWith("Execute")) execute(params);
    const override = await options.intercept?.(method, params);
    if (override !== undefined) return { id: _id, ...(override as object) };
    const id = params["sessionId"];
    if (method === "session/list")
      return {
        result: {
          sessions: (params["sessionIds"] as string[]).map((sessionId) => ({
            sessionId,
            createdAt: 10,
            updatedAt: 100,
          })),
        },
      };
    return {
      id: _id,
      result: {
        sessionId: id,
        sessionIds: [id],
        revision: "rev",
        ...(method.endsWith("Execute") && { status: "deleted" }),
      },
    };
  });
  server.backend = { request, isDead: false } as never;
  const run = zcodeBridgeTarget(server).purgeQueuedSession!;
  const queued = createQueuedPurgeHandler(async (claim) => {
    const result = await run(
      claim,
      options.hub
        ? async (ids) => {
            const reply = await fetchHub(options.hub!, "/api/projects/purge-live", { ids });
            expect(reply.ok).toBe(true);
            return ((await reply.json()) as { live: boolean }).live;
          }
        : async () => false,
    );
    if (options.loseReply) throw new Error("reply lost after sidecar commit");
    return result;
  }, token);
  const routes: string[] = [];
  const port = await listen((req, res) => {
    routes.push(req.url ?? "");
    const sid = req.url?.match(/^\/sessions\/([^/]+)\/purge-queued$/)?.[1];
    if (sid) queued(req, res, sid);
    else res.writeHead(404).end();
  });
  return { port, routes, request, execute, server };
}

describe("project purge API with durable storage", () => {
  it("validates explicit ids and returns stable empty request lookups with zero writes", async () => {
    seedTask("unselected");
    seedTask("foreign", workspace + "-foreign");
    seedTask("ambiguous");
    seedTask("ambiguous", workspace, { key: "duplicate" });
    const hub = await boot();
    for (const fields of [
      { ids: [] },
      { ids: null },
      { ids: ["bad/id"] },
      { ids: [".", ".."] },
      { ids: [10] },
      { purge: false, ids: ["unselected"] },
    ]) {
      expect((await purge(hub, fields)).status).toBe(400);
    }
    for (const fields of [
      { ids: ["missing", "foreign", "ambiguous"] },
      { workspacePath: workspace + "-empty" },
    ]) {
      const response = await purge(hub, fields);
      expect(response.status).toBe(200);
      const body = (await response.json()) as { requestId: string };
      expect(body).toMatchObject({
        requestId: expect.any(String),
        deletedTasks: 0,
        queued: 0,
        queuedIds: [],
        purged: [],
      });
      expect(await status(hub, body.requestId)).toEqual({ entries: [] });
    }
    expect(taskRow("unselected")).toMatchObject({ deleted: 0, archived: 0 });
    expect(await reviveTombstonesOnActivity({ workspacePath: workspace })).toBe(0);
  });

  it("returns retryable 503 before writes when index enumeration or enqueue is unavailable", async () => {
    const hub = await boot();
    sqlite(indexPath, (db) => db.exec("ALTER TABLE tasks RENAME TO unavailable"));
    expect((await purge(hub, { ids: ["first"] })).status).toBe(503);
    expect((await purge(hub)).status).toBe(503);
    sqlite(indexPath, (db) => db.exec("ALTER TABLE unavailable RENAME TO tasks"));
    seedTask("first");
    seedTask("fail");
    value(await purgeQueue.schedule());
    sqlite(sidecarPath, (db) =>
      db.exec(
        "CREATE TRIGGER reject_batch BEFORE INSERT ON purge_intents WHEN new.session_id='fail' " +
          "BEGIN SELECT raise(ABORT,'fixture failure'); END",
      ),
    );
    expect((await purge(hub, { ids: ["first", "fail"] })).status).toBe(503);
    expect(value(await purgeQueue.status())).toEqual([]);
    expect(taskRow("first")).toMatchObject({ deleted: 0, archived: 0 });
    expect(taskRow("fail")).toMatchObject({ deleted: 0, archived: 0 });
  });

  it("reports queued ids after a committed enqueue when projection fails, then repairs them", async () => {
    seedTask("root");
    sqlite(indexPath, (db) =>
      db.exec(
        "CREATE TRIGGER reject_mark BEFORE UPDATE ON tasks BEGIN SELECT raise(ABORT,'retry'); END",
      ),
    );
    const hub = await boot();
    const response = await purge(hub);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { requestId: string };
    expect(body).toMatchObject({
      deletedTasks: 0,
      purged: [],
      queued: 1,
      queuedIds: ["root"],
      warning: expect.any(String),
      skipped: [{ id: "root", reason: "queued for background purge" }],
    });
    const {
      entries: [entry],
    } = await status(hub, body.requestId);
    expect(intentRow(entry!.intentId).projection_applied).toBe(0);
    expect(taskRow("root")).toMatchObject({ deleted: 0, archived: 0 });
    await vi.waitFor(() => expect(intentRow(entry!.intentId).defer_count).toBe(1), {
      timeout: 2000,
    });
    sqlite(indexPath, (db) => db.exec("DROP TRIGGER reject_mark"));
    const current = await bridge();
    await register(hub, current.port);
    makeDue(entry!.intentId);
    // Wake the drain without replacing the serve registration while its
    // asynchronous freshness check is in flight.
    await register(hub, current.port, { id: "wake", origin: "editor", queuedPurgeVersion: null });
    await vi.waitFor(
      async () => {
        expect((await status(hub, body.requestId)).entries[0]).toMatchObject({
          state: "completed",
        });
      },
      { timeout: 2000 },
    );
    expect(current.execute).toHaveBeenCalledTimes(1);
    expect(taskRow("root")).toBeUndefined();
  });

  it.each([true, false])("bounds writes on overflow with explicit ids = %s", async (explicit) => {
    const ids = Array.from({ length: 201 }, (_, n) => "s" + n.toString().padStart(3, "0"));
    for (const id of ids) seedTask(id);
    const hub = await boot();
    const reply = await purge(hub, explicit ? { ids: [ids[0], ...ids] } : {});
    expect(reply.status).toBe(200);
    const body = (await reply.json()) as { requestId: string };
    expect(body).toMatchObject({
      queued: 200,
      overflowIds: ["s200"],
      deletedTasks: explicit ? 200 : 201,
    });
    expect((await status(hub, body.requestId)).entries).toHaveLength(200);
    expect(taskRow("s200")).toMatchObject({ deleted: explicit ? 0 : 1, archived: 0 });
    expect(taskRow("s199")).toMatchObject({ deleted: 1, archived: 1 });
  });

  it("keeps both merged request ids readable after a lost reply and never executes twice", async () => {
    seedTask("root");
    const hub = await boot();
    const gateExecute = gate();
    const backend = await bridge({
      loseReply: true,
      intercept: async (method) => {
        if (method.endsWith("Execute")) await gateExecute.wait;
      },
    });
    await register(hub, backend.port);
    const pending = purge(hub, { ids: ["root"] });
    let second: { requestId: string };
    try {
      await vi.waitFor(() => expect(backend.execute).toHaveBeenCalledTimes(1));
      second = (await (await purge(hub, { ids: ["root"] })).json()) as { requestId: string };
    } finally {
      gateExecute.release();
    }
    const first = (await (await pending).json()) as { requestId: string };
    for (const requestId of [first.requestId, second!.requestId]) {
      expect((await status(hub, requestId)).entries).toMatchObject([{ state: "completed" }]);
    }
    expect(backend.execute).toHaveBeenCalledTimes(1);
  });

  it("exposes blocked sessions through authenticated status and keeps their data and tombstone", async () => {
    seedTask("root");
    const hub = await boot();
    const current = await bridge({
      intercept: (method) =>
        method === "session/list"
          ? {
              result: { sessions: [{ sessionId: "root", updatedAt: Date.now() + 60_010 }] },
            }
          : undefined,
    });
    await register(hub, current.port);
    const body = (await (await purge(hub)).json()) as { requestId: string };
    expect((await status(hub, body.requestId)).entries).toMatchObject([
      {
        state: "blocked",
        lastError: "session updated after purge was recorded",
        executeAttempts: 0,
      },
    ]);
    expect(
      (await fetch("http://127.0.0.1:" + hub.port + "/api/projects/purge-status")).status,
    ).toBe(401);
    expect(taskRow("root")).toMatchObject({ deleted: 1, archived: 1 });
    expect(current.execute).not.toHaveBeenCalled();
  });

  it("round-trips a percent-encoded session ID through its durable claim", async () => {
    seedTask("root:alias");
    const current = await bridge();
    const hub = await boot();
    await register(hub, current.port);
    expect(await (await purge(hub, { ids: ["root:alias"] })).json()).toMatchObject({
      purged: ["root:alias"],
    });
    expect(current.routes).toEqual(["/sessions/root%3Aalias/purge-queued"]);
    expect(current.execute).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "root:alias" }),
    );
  });

  it.each([true, false])(
    "vetoes a child held under an ACP alias (raw live IDs: %s)",
    async (currentEditor) => {
      seedTask("root");
      const hub = await boot();
      const current = await bridge({
        hub,
        intercept: (method) =>
          method.endsWith("Preview")
            ? {
                result: { sessionId: "root", sessionIds: ["root", "child"], revision: "rev" },
              }
            : undefined,
      });
      await register(hub, current.port);
      recordMaterializedSession("editor-alias", "child", workspace);
      await register(hub, current.port, {
        id: "editor",
        origin: "editor",
        codeFingerprint: "stale-code",
        queuedPurgeVersion: currentEditor ? 1 : null,
        ...(currentEditor && { purgeLiveSessionIds: ["child"] }),
        sessions: [{ sessionId: "editor-alias", title: "child", status: "idle", updatedAt: 100 }],
      });
      const body = (await (await purge(hub)).json()) as { requestId: string };
      expect((await status(hub, body.requestId)).entries).toMatchObject([
        { state: "queued", lastError: "live session", executeAttempts: 0 },
      ]);
      expect(current.request.mock.calls.some((call) => call[1].endsWith("Preview"))).toBe(true);
      expect(current.execute).not.toHaveBeenCalled();
    },
  );

  it("restores the legacy live-ID veto at handoff even with an unrelated malformed alias", async () => {
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const { port } = probe.address() as { port: number };
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    writeFileSync(
      path.join(path.dirname(indexPath), "acp-lazy-sessions.json"),
      JSON.stringify({
        bad: null,
        "editor-alias": { zcodeSid: "raw-child", cwd: workspace, createdAt: Date.now() },
      }),
    );
    expect(
      writeHubHandoff(port, [
        {
          id: "legacy",
          port,
          pid: process.pid,
          startedAt: Date.now(),
          workspace,
          backendKind: "zcode",
          origin: "editor",
          sessions: [{ sessionId: "editor-alias", title: "held", status: "idle", updatedAt: 100 }],
        },
      ]),
    ).toBe(1);
    const hub = await boot({ port });
    expect(
      await (await fetchHub(hub, "/api/projects/purge-live", { ids: ["raw-child"] })).json(),
    ).toEqual({ live: true });
  });
});

describe("durable purge dispatch", () => {
  it("un-retires an unadmitted offline request without incubating when purge is disarmed", async () => {
    seedTask("root");
    const {
      intents: [intent],
    } = await enqueue(["root"]);
    const projection = (
      await markTasksPurgeQueued([{ taskId: "root", createdAt: 10, updatedAt: 100 }], workspace)
    ).get("root")!;
    value(
      await purgeQueue.recordProjections([{ intentId: intent!.intent_id, result: projection }]),
    );
    vi.stubEnv("ZCODE_ACP_DELETE_PURGE", "0");
    const spawnServe = vi.fn(() => null);
    await boot({ spawnServe });
    await vi.waitFor(() => {
      expect(intentRow(intent!.intent_id)).toMatchObject({
        state: "terminal",
        last_error: "disarmed",
      });
      expect(taskRow("root")).toMatchObject({ deleted: 1, archived: 0 });
    });
    expect(spawnServe).not.toHaveBeenCalled();
  });

  it("skips mixed-version and stale-code bridges without using legacy delete; raw holders veto", async () => {
    seedTask("root");
    const current = await bridge();
    const old = await bridge();
    const distDir = path.join(path.dirname(indexPath), "dist");
    mkdirSync(distDir, { recursive: true });
    writeFileSync(
      path.join(distDir, "code-fingerprint.json"),
      JSON.stringify({ fingerprint: "current" }),
    );
    const hub = await boot({
      codePaths: { packageJson: path.join(distDir, "package.json"), distDir },
    });
    await register(hub, old.port, {
      id: "legacy",
      queuedPurgeVersion: null,
      codeFingerprint: "current",
    });
    await register(hub, old.port, {
      id: "stale",
      codeFingerprint: "stale",
      sessions: [{ sessionId: "root", title: "held", updatedAt: 1, status: "idle" }],
    });
    await register(hub, current.port, { codeFingerprint: "current" });
    const body = (await (await purge(hub)).json()) as { requestId: string };
    expect(body).toMatchObject({ queuedIds: ["root"], purged: [] });
    expect(current.routes).toEqual([]);
    expect(old.routes).toEqual([]);
    const {
      entries: [entry],
    } = await status(hub, body.requestId);
    const gone = await fetchHub(hub, "/api/unregister", { token, id: "stale" });
    expect(gone.status).toBe(200);
    makeDue(entry!.intentId);
    await register(hub, current.port, { codeFingerprint: "current" });
    await vi.waitFor(() => expect(current.execute).toHaveBeenCalledTimes(1));
    expect(old.routes).toEqual([]);
    expect(current.routes).toEqual(["/sessions/root/purge-queued"]);
  });

  it("excludes unsupported generations until the bridge backend respawns", async () => {
    const current = await bridge({
      intercept: (method) =>
        method === "session/list"
          ? {
              error: { message: "Unrecognized key: sessionIds" },
            }
          : undefined,
    });
    const hub = await boot();
    await register(hub, current.port);
    seedTask("first");
    const result = (await (await purge(hub, { ids: ["first"] })).json()) as { requestId: string };
    expect((await status(hub, result.requestId)).entries).toMatchObject([
      { lastDisposition: "unsupported_backend", executeAttempts: 0 },
    ]);
    await register(hub, current.port);
    seedTask("second");
    await purge(hub, { ids: ["second"] });
    expect(current.routes).toEqual(["/sessions/first/purge-queued"]);
    current.server.backendGeneration++;
    current.server.sessionIdsQueryRejected = null;
    await register(hub, current.port, { queuedPurgeBackendGeneration: 1 });
    seedTask("third");
    await purge(hub, { ids: ["third"] });
    expect(current.routes).toContain("/sessions/third/purge-queued");
    expect(current.execute).not.toHaveBeenCalled();
  });

  it("uses an unsupported generation for preview-only settlement of an expired execute", async () => {
    let completed = false;
    const current = await bridge({
      intercept: (method, params) => {
        if (method === "session/list" && (params["sessionIds"] as string[]).includes("probe"))
          return { error: { message: "Unrecognized key: sessionIds" } };
        if (method.endsWith("Preview") && params["sessionId"] === "root" && completed)
          return { result: { sessionId: "root", sessionIds: ["root"], completed: true } };
      },
    });
    const hub = await boot();
    await register(hub, current.port);
    seedTask("probe");
    expect(await (await purge(hub, { ids: ["probe"] })).json()).toMatchObject({ queued: 1 });

    // Build the state left behind if the original bridge executed upstream
    // but died before recording the reply.
    seedTask("root");
    const {
      intents: [intent],
      requestId,
    } = await enqueue(["root"]);
    const claim = value(await purgeQueue.claim(intent!.intent_id));
    const row = {
      sessionId: "root",
      workspacePath: workspace,
      createdAt: 10,
      projectionUpdatedAt: 100,
    };
    sqlite(indexPath, (db) =>
      db.exec("UPDATE tasks SET deleted=1, archived=1 WHERE task_id='root'"),
    );
    value(
      await purgeQueue.recordProjections([
        {
          intentId: intent!.intent_id,
          result: {
            status: "committed",
            identity: row,
          },
        },
      ]),
    );
    value(await purgeQueue.beginDispatch(workspace, claim));
    value(
      await purgeQueue.admitExecute(
        claim,
        null,
        {
          ids: ["root"],
          identities: [row],
          revision: "rev",
        },
        () => true,
        () => false,
      ),
    );
    completed = true;
    makeDue(intent!.intent_id);
    await register(hub, current.port);
    await vi.waitFor(async () =>
      expect((await status(hub, requestId)).entries).toMatchObject([
        { state: "completed", executeAttempts: 1 },
      ]),
    );
    expect(current.routes).toEqual(["/sessions/probe/purge-queued", "/sessions/root/purge-queued"]);
    expect(current.execute).not.toHaveBeenCalled();
    expect(taskRow("root")).toBeUndefined();
  });

  it.each(["Preview", "Execute"])("allows other work while deletion%s is hung", async (phase) => {
    seedTask("root");
    seedTask("quick", workspace + "-other");
    seedTask("revive", workspace + "-other", { deleted: 1 });
    const pending = gate();
    const slow = await bridge({
      intercept: async (method) => {
        if (method.endsWith(phase)) await pending.wait;
      },
    });
    const fast = await bridge({ ws: workspace + "-other" });
    const hub = await boot();
    await register(hub, slow.port);
    await register(hub, fast.port, { id: "other", workspace: workspace + "-other" });
    const first = purge(hub, { ids: ["root"] });
    try {
      await vi.waitFor(() =>
        expect(slow.request.mock.calls.some((call) => call[1].endsWith(phase))).toBe(true),
      );
      expect(await reviveTombstonesOnActivity({ taskId: "revive" })).toBe(1);
      const reply = await purge(hub, { workspacePath: workspace + "-other", ids: ["quick"] });
      expect(await reply.json()).toMatchObject({ purged: ["quick"] });
      expect(taskRow("root")).toMatchObject({ deleted: 1, archived: 1 });
    } finally {
      pending.release();
      await first;
    }
  });

  it("applies one four-relay limit to a startup scan and a concurrent delete", async () => {
    const stalled = gate();
    let concurrent = 0;
    let high = 0;
    const current = await bridge({
      intercept: async (method) => {
        if (!method.endsWith("Execute")) return;
        high = Math.max(high, ++concurrent);
        await stalled.wait;
        concurrent--;
      },
    });
    const ids = ["first", "second", "third", "fourth"];
    for (const id of [...ids, "extra"]) seedTask(id);
    await enqueue(ids);
    const hub = await boot();
    await register(hub, current.port);
    try {
      await vi.waitFor(() => expect(current.execute).toHaveBeenCalledTimes(4), { timeout: 2000 });
      expect(await (await purge(hub, { ids: ["extra"] })).json()).toMatchObject({
        queuedIds: ["extra"],
      });
      expect(current.execute).toHaveBeenCalledTimes(4);
    } finally {
      stalled.release();
    }
    await vi.waitFor(() => expect(current.execute).toHaveBeenCalledTimes(5), { timeout: 2000 });
    expect(high).toBe(4);
  });

  it("reconciles stale executing on startup and retains a not-found barrier", async () => {
    seedTask("root");
    const {
      intents: [row],
      requestId,
    } = await enqueue(["root"]);
    const { markTasksPurgeQueued } = await import("../src/tasks-index.js");
    const projected = await markTasksPurgeQueued(
      [{ taskId: "root", createdAt: 10, updatedAt: 100 }],
      workspace,
    );
    value(
      await purgeQueue.recordProjections([
        { intentId: row!.intent_id, result: projected.get("root")! },
      ]),
    );
    const claim = value(await purgeQueue.claim(row!.intent_id));
    value(await purgeQueue.beginDispatch(workspace, claim));
    const admitted = value(
      await purgeQueue.admitExecute(
        claim,
        null,
        { ids: ["root"], identities: [], revision: "old" },
        () => true,
        () => false,
      ),
    );
    makeDue(admitted.intent_id);
    const current = await bridge({
      intercept: (method) =>
        method.endsWith("Preview")
          ? {
              result: { sessionId: "root", sessionIds: [], blockedReason: "not-found" },
            }
          : undefined,
    });
    const hub = await boot();
    await register(hub, current.port);
    await vi.waitFor(async () =>
      expect((await status(hub, requestId)).entries).toMatchObject([
        {
          state: "reconciling",
          reconAttempts: 0,
          hasActiveBarrier: true,
          lastError: "original execute may still be in flight",
        },
      ]),
    );
    expect(current.execute).not.toHaveBeenCalled();
    expect(barrier(admitted.intent_id)).toHaveLength(1);
  });

  it("retries offline incubation on quiet deadlines and cancels wakes on close", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    seedTask("root");
    const {
      intents: [row],
    } = await enqueue(["root"]);
    const incubate = vi.fn(async () => {
      throw new Error("offline fixture");
    });
    const scheduler = new HubPurge({
      token,
      dbPath: indexPath,
      select: async () => undefined,
      markUnsupported: () => undefined,
      live: () => false,
      incubate,
    });
    cleanups.push(() => scheduler.close());
    const flush = async () => {
      for (let i = 0; i < 5; i++) await new Promise<void>((resolve) => setImmediate(resolve));
    };
    scheduler.kick();
    await vi.advanceTimersByTimeAsync(25);
    await flush();
    expect(incubate).toHaveBeenCalledTimes(1);
    expect(intentRow(row!.intent_id)).toMatchObject({ state: "queued", defer_count: 1 });
    await vi.advanceTimersByTimeAsync(59_000);
    await flush();
    expect(incubate).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_050);
    await flush();
    expect(incubate).toHaveBeenCalledTimes(2);
    scheduler.close();
    await vi.advanceTimersByTimeAsync(1_000_000);
    expect(incubate).toHaveBeenCalledTimes(2);
  });
});
