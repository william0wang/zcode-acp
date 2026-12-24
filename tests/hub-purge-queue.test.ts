import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, type RequestListener } from "node:http";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { recordMaterializedSession } from "../src/lazy-sessions.js";
import { zcodeBridgeTarget } from "../src/remote/endpoint.js";
import { type HubHandle, startHub } from "../src/remote/hub-server.js";
import { purgeQueue } from "../src/remote/purge-queue.js";
import { createQueuedPurgeHandler } from "../src/remote/session-delete-endpoint.js";
import { ZcodeAcpServer } from "../src/server.js";
import { markTasksPurgeQueued } from "../src/tasks-index.js";
import {
  barrier,
  enqueue,
  indexPath,
  intentRow,
  makeDue,
  resetPurgeFixture,
  seedTask,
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

async function bridge(
  options: {
    hub?: HubHandle;
    intercept?: (method: string, params: Record<string, unknown>) => unknown;
  } = {},
) {
  const server = new ZcodeAcpServer();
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
    return run(
      claim,
      options.hub
        ? async (ids) => {
            const reply = await fetchHub(options.hub!, "/api/projects/purge-live", { ids });
            expect(reply.ok).toBe(true);
            return ((await reply.json()) as { live: boolean }).live;
          }
        : async () => false,
    );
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
      await recordMaterializedSession("editor-alias", "child", workspace);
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

  it("reconciles stale executing on startup and retains a not-found barrier", async () => {
    seedTask("root");
    const {
      intents: [row],
      requestId,
    } = await enqueue(["root"]);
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
});
