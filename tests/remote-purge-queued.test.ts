import { createServer } from "node:http";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { isArchivedSession, setSessionArchived } from "../src/archive-store.js";
import { startBridgeEndpoint, zcodeBridgeTarget } from "../src/remote/endpoint.js";
import { purgeQueuedZcodeSession } from "../src/remote/purge-executor.js";
import { purgeQueue } from "../src/remote/purge-queue.js";
import { deleteZcodeSession } from "../src/remote/session-delete-endpoint.js";
import { ZcodeAcpServer } from "../src/server.js";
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

// Real HTTP bridge registration, SQLite sidecar writes, and win32 PowerShell
// process-birth probes can outrun vitest's 5s default under full-suite parallel
// load on Windows.
vi.setConfig({ testTimeout: 15_000 });
const WAIT_OPTS = { timeout: 5_000 };

const token = "queued-purge-test";
const previewMethod = "v4/storage/sessionData/deletionPreview";
const executeMethod = "v4/storage/sessionData/deletionExecute";
const cleanups: Array<() => unknown | Promise<unknown>> = [];

beforeEach(() => {
  resetPurgeFixture();
  vi.stubEnv("ZCODE_ACP_DELETE_PURGE", "1");
});
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function queue(id = "root", ids = [id]) {
  const recorded = await enqueue(ids);
  const intent = recorded.intents.find((entry) => entry.session_id === id)!;
  const claim = value(await purgeQueue.claim(intent.intent_id));
  return { ...recorded, intent, claim };
}

type Rpc = (method: string, params: Record<string, unknown>) => unknown;
function backend(overrides?: Rpc) {
  const server = new ZcodeAcpServer();
  const request = vi.fn(async (_id: number, method: string, params: Record<string, unknown>) => {
    const overridden = await overrides?.(method, params);
    if (overridden !== undefined) return { id: _id, ...(overridden as object) };
    const id = params["sessionId"];
    if (method === previewMethod)
      return { id: _id, result: { sessionId: id, sessionIds: [id], revision: "rev1" } };
    if (method === executeMethod)
      return { id: _id, result: { sessionId: id, sessionIds: [id], status: "deleted" } };
    if (method === "session/list")
      return {
        result: {
          sessions: (params["sessionIds"] as string[]).map((id) => ({
            sessionId: id,
            createdAt: 10,
            updatedAt: 100,
          })),
        },
      };
    throw new Error("unexpected RPC " + method);
  });
  server.backend = { request, isDead: false } as never;
  return { server, request };
}

describe("queued purge bridge", () => {
  it("authenticates the mounted route and binds SID, workspace, engine and claim before RPC", async () => {
    seedTask("root");
    const { claim } = await queue();
    const { server, request } = backend();
    const registrations: Array<Record<string, unknown>> = [];
    const hub = createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      if (req.url === "/api/register")
        registrations.push(JSON.parse(Buffer.concat(chunks).toString()));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(req.url === "/api/projects/purge-live" ? '{"live":false}' : "{}");
    });
    await new Promise<void>((resolve) => hub.listen(0, "127.0.0.1", resolve));
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          hub.closeAllConnections?.();
          hub.close(() => resolve());
        }),
    );
    const config = {
      token,
      hubHost: "127.0.0.1",
      hubPort: (hub.address() as { port: number }).port,
      bridgePort: 27371,
      origin: "serve" as const,
    };
    const zcode = { ...zcodeBridgeTarget(server), collectAdvertisedSessions: async () => [] };
    const current = (await startBridgeEndpoint(zcode, {} as never, config))!;
    cleanups.push(() => current.stop());
    const { purgeQueuedSession: _purge, queuedPurgeGeneration: _generation, ...other } = zcode;
    const relay = (await startBridgeEndpoint(
      { ...other, backendKind: "pi" },
      {} as never,
      config,
    ))!;
    cleanups.push(() => relay.stop());
    await vi.waitFor(() => expect(registrations).toHaveLength(2), WAIT_OPTS);
    expect(registrations.find((item) => item["backendKind"] === "zcode")).toMatchObject({
      queuedPurgeVersion: 1,
    });
    expect(registrations.find((item) => item["backendKind"] === "pi")).not.toHaveProperty(
      "queuedPurgeVersion",
    );
    const send = (port: number, sid: string, bearer?: string, body = claim) =>
      fetch("http://127.0.0.1:" + port + "/sessions/" + sid + "/purge-queued", {
        method: "POST",
        headers: bearer ? { Authorization: "Bearer " + bearer } : {},
        body: JSON.stringify(body),
      });
    expect((await send(relay.port, "root", token)).status).toBe(404);
    expect((await send(current.port, "root")).status).toBe(401);
    expect((await send(current.port, "different", token)).status).toBe(409);
    expect(
      (await send(current.port, "root", token, { ...claim, claimToken: "wrong" })).status,
    ).toBe(409);
    expect(await purgeQueuedZcodeSession(server, claim, workspace + "-foreign")).toEqual({
      kind: "superseded",
    });
    const relayServer = new ZcodeAcpServer();
    Object.defineProperty(relayServer, "backendKind", { value: "pi" });
    expect(await purgeQueuedZcodeSession(relayServer, claim, workspace)).toEqual({
      kind: "superseded",
    });
    expect(request).not.toHaveBeenCalled();
    expect((await send(current.port, "root", token)).status).toBe(200);
    expect(taskRow("root")).toBeUndefined();
  });

  it("purges within the grace window and never touches sessions created after enqueue", async () => {
    const snapshot = Date.now() + 1_000;
    seedTask("root", workspace, { updatedAt: snapshot });
    const { claim } = await queue();
    seedTask("new", workspace, { createdAt: Date.now() });
    const { server, request } = backend((method) =>
      method === "session/list"
        ? {
            result: { sessions: [{ sessionId: "root", updatedAt: snapshot + 60_000 }] },
          }
        : undefined,
    );
    expect(await purgeQueuedZcodeSession(server, claim, workspace)).toMatchObject({
      value: { disposition: "completed" },
    });
    expect(request.mock.calls.map((call) => call[1])).toEqual([
      previewMethod,
      "session/list",
      executeMethod,
    ]);
    expect(request.mock.calls[1]![2]).toEqual({ sessionIds: ["root"] });
    expect(taskRow("root")).toBeUndefined();
    expect(taskRow("new")).toMatchObject({ deleted: 0, archived: 0 });
  });

  it.each(["updated", "new-child", "foreign", "same-workspace-outside-subset"])(
    "blocks preview changes (%s), preserving the root tombstone",
    async (reason) => {
      seedTask("root");
      const { claim, intent } = await queue();
      const extra = reason === "updated" ? [] : ["extra"];
      if (reason === "foreign") seedTask("extra", workspace + "-other");
      if (reason === "same-workspace-outside-subset") seedTask("extra");
      const { server, request } = backend((method) => {
        if (method === previewMethod)
          return { result: { sessionId: "root", sessionIds: ["root", ...extra], revision: "r" } };
        if (method === "session/list")
          return {
            result: {
              sessions: [
                {
                  sessionId: "root",
                  updatedAt: reason === "updated" ? intent.recorded_at + 60_001 : 100,
                },
                ...extra.map((id) => ({
                  sessionId: id,
                  createdAt: reason === "new-child" ? intent.recorded_at + 1 : 10,
                  updatedAt: 100,
                })),
              ],
            },
          };
      });
      expect(await purgeQueuedZcodeSession(server, claim, workspace)).toMatchObject({
        value: { disposition: "blocked" },
      });
      expect(request.mock.calls.map((call) => call[1])).toEqual([previewMethod, "session/list"]);
      expect(intentRow(intent.intent_id)).toMatchObject({
        state: "blocked",
        execute_attempts: 0,
        last_error: expect.stringContaining(
          reason === "updated" ? "session updated after" : "preview includes unauthorized",
        ),
      });
      expect(taskRow("root")).toMatchObject({ deleted: 1, archived: 1 });
      if (reason === "foreign" || reason === "same-workspace-outside-subset") {
        expect(taskRow("extra")).toMatchObject({ deleted: 0, archived: 0 });
      }
    },
  );

  it("purges a session the listing omits: upstream drops a soft-deleted session the preview still owns", async () => {
    seedTask("root");
    const { claim } = await queue();
    const { server, request } = backend((method) =>
      method === "session/list" ? { result: { sessions: [] } } : undefined,
    );
    expect(await purgeQueuedZcodeSession(server, claim, workspace)).toMatchObject({
      value: { disposition: "completed" },
    });
    expect(request.mock.calls.map((call) => call[1])).toEqual([
      previewMethod,
      "session/list",
      executeMethod,
    ]);
    expect(taskRow("root")).toBeUndefined();
  });

  it("batches the post-preview timestamp guard and validates every owned SID", async () => {
    const ids = ["root", ...Array.from({ length: 64 }, (_, n) => "child" + n)];
    for (const id of ids) seedTask(id);
    const { claim, intent } = await queue("root", ids);
    const { server, request } = backend((method, params) => {
      if (method === previewMethod)
        return { result: { sessionId: "root", sessionIds: ids, revision: "r" } };
      if (method === "session/list" && (params["sessionIds"] as string[]).length === 1) {
        return {
          result: { sessions: [{ sessionId: ids.at(-1), updatedAt: intent.recorded_at + 60_001 }] },
        };
      }
    });
    expect(await purgeQueuedZcodeSession(server, claim, workspace)).toMatchObject({
      value: { disposition: "blocked" },
    });
    expect(
      request.mock.calls
        .filter((call) => call[1] === "session/list")
        .map((call) => (call[2]["sessionIds"] as string[]).length),
    ).toEqual([64, 1]);
  });

  it("renews the claim during a healthy preview and list sequence longer than 60 seconds", async () => {
    seedTask("root");
    const { claim, intent } = await queue();
    const ids = ["root", ...Array.from({ length: 64 }, (_, n) => "child" + n)];
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const { server } = backend((method) => {
      now += 25_000;
      if (method === previewMethod) {
        return { result: { sessionId: "root", sessionIds: ids, revision: "rev" } };
      }
      if (method === executeMethod) {
        return { result: { sessionId: "root", sessionIds: ids, status: "deleted" } };
      }
    });
    expect(await purgeQueuedZcodeSession(server, claim, workspace)).toMatchObject({
      value: { disposition: "completed" },
    });
    expect(now - intent.recorded_at).toBeGreaterThan(60_000);
    expect(taskRow("root")).toBeUndefined();
  });

  it("keeps the barrier when cleanup fails and preserves an index replacement and archive flag", async () => {
    seedTask("root");
    await setSessionArchived("root", true);
    const { claim, intent } = await queue();
    const { server } = backend((method) => {
      if (method === executeMethod) {
        sqlite(indexPath, (db) =>
          db.exec(
            "CREATE TRIGGER hold_cleanup BEFORE DELETE ON tasks BEGIN SELECT raise(ABORT,'retry'); END",
          ),
        );
      }
    });
    await purgeQueuedZcodeSession(server, claim, workspace);
    expect(barrier(intent.intent_id)).toEqual([
      { session_id: "root", lock_phase: "cleanup_pending" },
    ]);
    sqlite(indexPath, (db) =>
      db.exec("DROP TRIGGER hold_cleanup; UPDATE tasks SET created_at=200, updated_at=201"),
    );
    makeDue(intent.intent_id);
    await purgeQueuedZcodeSession(
      server,
      value(await purgeQueue.claim(intent.intent_id)),
      workspace,
    );
    expect(taskRow("root")).toMatchObject({ created_at: 200, updated_at: 201 });
    expect(isArchivedSession("root")).toBe(true);
    expect(intentRow(intent.intent_id)).toMatchObject({
      state: "completed",
      cleanup_warning: "identity_changed: root",
    });
    expect(barrier(intent.intent_id)).toEqual([]);
  });

  it("replays a dead owner's operation at most once using the same operation id", async () => {
    seedTask("root");
    const { claim, intent } = await queue();
    const { server, request } = backend((method) =>
      method === executeMethod ? { error: { message: "reply lost" } } : undefined,
    );
    await purgeQueuedZcodeSession(server, claim, workspace);
    const stale = intentRow(intent.intent_id);
    const dead = 2_140_000_000;
    const kill = process.kill.bind(process);
    vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (pid === dead && signal === 0) throw Object.assign(new Error("gone"), { code: "ESRCH" });
      return kill(pid, signal);
    });
    for (let i = 0; i < 2; i++) {
      sqlite(sidecarPath, (db) =>
        db
          .prepare("UPDATE purge_intents SET owner_pid=? WHERE intent_id=?")
          .run(dead, intent.intent_id),
      );
      makeDue(intent.intent_id);
      await purgeQueuedZcodeSession(
        server,
        value(await purgeQueue.claim(intent.intent_id)),
        workspace,
      );
    }
    expect(
      request.mock.calls
        .filter((call) => call[1] === executeMethod)
        .map((call) => call[2]["operationId"]),
    ).toEqual([stale.active_attempt_op_id, stale.active_attempt_op_id]);
    expect(intentRow(intent.intent_id)).toMatchObject({
      state: "reconciling",
      execute_attempts: 1,
      recon_attempts: 1,
    });
    expect(barrier(intent.intent_id)).toHaveLength(1);
  });

  it("degrades to a soft delete without a Hub precheck for an uncompleted direct purge", async () => {
    seedTask("root");
    const { server, request } = backend();
    expect(await deleteZcodeSession(server, "root", true)).toMatchObject({
      code: 200,
      body: { purged: false, reason: "hub liveness unavailable" },
    });
    expect(request.mock.calls.map((call) => call[1])).toEqual([previewMethod]);
    expect(taskRow("root")).toMatchObject({ deleted: 1, archived: 0 });
  });

  it("reserves the full legacy preview set before executing, with no duplicate queued RPC", async () => {
    seedTask("legacy");
    seedTask("root");
    seedTask("child");
    await setSessionArchived("child", true);
    const { claim, intent } = await queue();
    let unblock!: () => void;
    const blocked = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    const { server, request } = backend(async (method, params) => {
      if (method === previewMethod && params["sessionId"] === "legacy") {
        return {
          result: { sessionId: "legacy", sessionIds: ["legacy", "root", "child"], revision: "r" },
        };
      }
      if (method === executeMethod && params["sessionId"] === "legacy") {
        await blocked;
        return {
          result: {
            sessionId: "legacy",
            sessionIds: ["legacy", "root", "child"],
            status: "deleted",
          },
        };
      }
    });
    const pending = deleteZcodeSession(server, "legacy", true, async () => false);
    try {
      await vi.waitFor(
        () => expect(request.mock.calls.some((call) => call[1] === executeMethod)).toBe(true),
        WAIT_OPTS,
      );
      expect(
        sqlite(sidecarPath, (db) =>
          db.prepare("SELECT session_id FROM active_purge_locks ORDER BY session_id").all(),
        ),
      ).toEqual([{ session_id: "child" }, { session_id: "legacy" }, { session_id: "root" }]);
      await purgeQueuedZcodeSession(server, claim, workspace);
      expect(intentRow(intent.intent_id).execute_attempts).toBe(0);
      expect(request.mock.calls.filter((call) => call[1] === executeMethod)).toHaveLength(1);
    } finally {
      unblock();
      await pending;
    }
    expect(taskRow("legacy")).toBeUndefined();
    expect(taskRow("root")).toBeUndefined();
    expect(taskRow("child")).toBeUndefined();
    expect(isArchivedSession("child")).toBe(false);
  });
});
