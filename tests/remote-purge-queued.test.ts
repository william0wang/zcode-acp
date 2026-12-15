import { writeFileSync } from "node:fs";
import { createServer } from "node:http";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { isArchivedSession, setSessionArchived } from "../src/archive-store.js";
import { startBridgeEndpoint, zcodeBridgeTarget } from "../src/remote/endpoint.js";
import {
  capturePurgeRpcProcess,
  executeAdmittedPurge,
  hasPendingPurgeExecution,
  purgeQueuedZcodeSession,
} from "../src/remote/purge-executor.js";
import { readProcessBirth } from "../src/remote/purge-process.js";
import * as purgeProcess from "../src/remote/purge-process.js";
import { purgeQueue } from "../src/remote/purge-queue.js";
import { deleteZcodeSession } from "../src/remote/session-delete-endpoint.js";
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

async function admitWithoutReply(ids = ["root"]) {
  const { intent, claim } = await queue();
  const projected = (
    await markTasksPurgeQueued([{ taskId: "root", createdAt: 10, updatedAt: 100 }], workspace)
  ).get("root")!;
  value(await purgeQueue.recordProjections([{ intentId: intent.intent_id, result: projected }]));
  value(await purgeQueue.beginDispatch(workspace, claim));
  return value(
    await purgeQueue.admitExecute(
      claim,
      null,
      {
        ids,
        revision: "rev1",
        identities: "identity" in projected ? [projected.identity] : [],
      },
      () => true,
      () => false,
    ),
  );
}

function emptyTree(id: string) {
  return {
    result: {
      sessionId: id,
      sessionIds: [],
      revision: "a".repeat(64),
      blockedReason: "not-found",
      completed: false,
      incomplete: false,
      deletedFiles: 0,
      forks: [],
      retainedArtifacts: [],
    },
  };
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

  it.each([
    [{ result: { sessions: [{ sessionId: "root", updatedAt: "100" }] } }, "unavailable"],
    [
      { result: { sessions: [{ sessionId: "root", updatedAt: 100, workspace: [] }] } },
      "unavailable",
    ],
    [{ result: { sessions: [], nextCursor: "next" } }, "unavailable"],
    [{ result: { sessions: [], truncated: true } }, "unavailable"],
    [{ result: { sessions: [{ sessionId: "foreign", updatedAt: 100 }] } }, "unavailable"],
    [{ error: { message: "database gone" } }, "unavailable"],
    [{ error: { message: "Unrecognized key: sessionIds" } }, "unsupported_backend"],
  ])("defers before execute when session/list answers %j", async (reply, disposition) => {
    seedTask("root");
    const { claim, intent } = await queue();
    const { server, request } = backend((method) =>
      method === "session/list" ? reply : undefined,
    );
    expect(await purgeQueuedZcodeSession(server, claim, workspace)).toMatchObject({
      value: { disposition },
    });
    expect(request.mock.calls.map((call) => call[1])).toEqual([previewMethod, "session/list"]);
    expect(intentRow(intent.intent_id)).toMatchObject({
      state: "queued",
      execute_attempts: 0,
      defer_count: 1,
    });
  });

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

  it("still refuses an unindexed child the listing omits: nothing proves it predates the request", async () => {
    seedTask("root");
    const { claim, intent } = await queue();
    const { server, request } = backend((method) => {
      if (method === previewMethod)
        return { result: { sessionId: "root", sessionIds: ["root", "child"], revision: "r" } };
      if (method === "session/list")
        return { result: { sessions: [{ sessionId: "root", createdAt: 10, updatedAt: 100 }] } };
      return undefined;
    });
    expect(await purgeQueuedZcodeSession(server, claim, workspace)).toMatchObject({
      value: { disposition: "blocked" },
    });
    expect(request.mock.calls.map((call) => call[1])).toEqual([previewMethod, "session/list"]);
    expect(intentRow(intent.intent_id)).toMatchObject({
      state: "blocked",
      execute_attempts: 0,
      last_error: expect.stringContaining("preview includes unauthorized"),
    });
    expect(taskRow("root")).toMatchObject({ deleted: 1, archived: 1 });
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

  it("rechecks the timestamp guard after revision mismatch and on receipt continuation", async () => {
    seedTask("root");
    const { claim, intent } = await queue();
    let pass = 0;
    const { server, request } = backend((method, params) => {
      const id = params["sessionId"];
      if (method === previewMethod) {
        pass++;
        return {
          result: {
            sessionId: id,
            sessionIds: [id],
            revision: "rev" + pass,
            incomplete: pass === 3,
          },
        };
      }
      if (method === "session/list" && pass === 3)
        return {
          result: { sessions: [{ sessionId: "root", updatedAt: intent.recorded_at + 60_001 }] },
        };
      if (method === executeMethod)
        return {
          result: {
            sessionId: id,
            sessionIds: [id],
            ...(pass === 1
              ? { status: "blocked", reason: "changed", sessionIds: [id, "changed-preview-child"] }
              : { status: "incomplete", reason: "EACCES", remaining: ["artifact"] }),
          },
        };
    });
    await purgeQueuedZcodeSession(server, claim, workspace);
    expect(intentRow(intent.intent_id).execute_attempts).toBe(0);
    for (let i = 0; i < 2; i++) {
      makeDue(intent.intent_id);
      await purgeQueuedZcodeSession(
        server,
        value(await purgeQueue.claim(intent.intent_id)),
        workspace,
      );
    }
    const executes = request.mock.calls.filter((call) => call[1] === executeMethod);
    expect(executes.map((call) => call[2]["revision"])).toEqual(["rev1", "rev2"]);
    expect(executes[0]![2]["operationId"]).not.toBe(executes[1]![2]["operationId"]);
    expect(intentRow(intent.intent_id)).toMatchObject({
      state: "gave_up",
      execute_attempts: 1,
      receipt_json: expect.stringContaining("artifact"),
    });
    expect(barrier(intent.intent_id)).toHaveLength(1);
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

  it("does not delete a tasks row after the cleanup worker loses its lease", async () => {
    seedTask("root");
    const { claim, intent } = await queue();
    const { server } = backend();
    const remove = purgeQueue.deleteCleanupRows.bind(purgeQueue);
    vi.spyOn(purgeQueue, "deleteCleanupRows").mockImplementationOnce(async (binding) => {
      makeDue(intent.intent_id);
      return remove(binding);
    });
    expect(await purgeQueuedZcodeSession(server, claim, workspace)).toMatchObject({
      kind: "superseded",
    });
    expect(taskRow("root")).toMatchObject({ deleted: 1, archived: 1 });
    expect(barrier(intent.intent_id)).toEqual([
      { session_id: "root", lock_phase: "cleanup_pending" },
    ]);
    const successor = value(await purgeQueue.claim(intent.intent_id));
    await purgeQueuedZcodeSession(server, successor, workspace);
    expect(taskRow("root")).toBeUndefined();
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

  it("retains an incomplete receipt when the original RPC might still land", async () => {
    seedTask("root");
    const { claim, intent } = await queue();
    let previews = 0;
    const { server, request } = backend((method) => {
      if (method === executeMethod)
        return { error: { message: "timeout" }, transportError: "timeout" };
      if (method === previewMethod)
        return {
          result: {
            sessionId: "root",
            sessionIds: ["root"],
            revision: "rev1",
            incomplete: ++previews > 1,
          },
        };
    });
    await purgeQueuedZcodeSession(server, claim, workspace);
    makeDue(intent.intent_id);
    const recovery = value(await purgeQueue.claim(intent.intent_id));
    await purgeQueuedZcodeSession(server, recovery, workspace);
    expect(intentRow(intent.intent_id)).toMatchObject({
      state: "reconciling",
      receipt_json: null,
      recon_attempts: 0,
      execute_attempts: 1,
    });
    expect(request.mock.calls.filter((call) => call[1] === executeMethod)).toHaveLength(1);
    expect(barrier(intent.intent_id)).toHaveLength(1);
  });

  it("adopts a bare persisted receipt after backend PID reuse without widening its owned set", async () => {
    seedTask("root");
    const prior = await admitWithoutReply();
    expect(await readProcessBirth(process.pid)).toBeTruthy();
    const boot = { machine: "test-machine", id: "test-boot", namespace: "test-namespace" };
    vi.spyOn(purgeProcess, "readPurgeBoot").mockResolvedValue(boot);
    sqlite(sidecarPath, (db) =>
      db
        .prepare("UPDATE purge_intents SET rpc_process_json=? WHERE intent_id=?")
        .run(
          JSON.stringify({ boot, pid: process.pid, birth: "different prior process" }),
          prior.intent_id,
        ),
    );
    const { server, request } = backend((method) =>
      method === previewMethod
        ? {
            result: {
              sessionId: "root",
              sessionIds: ["root"],
              revision: "receipt-rev",
              incomplete: true,
            },
          }
        : undefined,
    );
    makeDue(prior.intent_id);
    expect(
      await purgeQueuedZcodeSession(
        server,
        value(await purgeQueue.claim(prior.intent_id)),
        workspace,
      ),
    ).toMatchObject({ value: { disposition: "incomplete" } });
    expect(intentRow(prior.intent_id)).toMatchObject({
      operation_id: prior.operation_id,
      active_attempt_op_id: prior.active_attempt_op_id,
      state: "incomplete_retry",
      execute_attempts: 1,
    });
    makeDue(prior.intent_id);
    await purgeQueuedZcodeSession(
      server,
      value(await purgeQueue.claim(prior.intent_id)),
      workspace,
    );
    expect(request.mock.calls.filter((call) => call[1] === executeMethod)).toHaveLength(1);
    expect(intentRow(prior.intent_id)).toMatchObject({ state: "completed", execute_attempts: 2 });
    expect(barrier(prior.intent_id)).toEqual([]);
  });

  it("can adopt a wrapper-owned receipt after a proven new boot on the same machine", async () => {
    seedTask("root");
    const prior = await admitWithoutReply();
    const old = { machine: "test-machine", id: "old", namespace: "test-namespace" };
    let boot = { ...old, machine: "other-machine" };
    vi.spyOn(purgeProcess, "readPurgeBoot").mockImplementation(async () => boot);
    sqlite(sidecarPath, (db) =>
      db
        .prepare("UPDATE purge_intents SET rpc_process_json=? WHERE intent_id=?")
        .run(JSON.stringify({ boot: old }), prior.intent_id),
    );
    const { server, request } = backend((method) =>
      method === previewMethod
        ? {
            result: {
              sessionId: "root",
              sessionIds: ["root"],
              incomplete: true,
              revision: "receipt-rev",
            },
          }
        : undefined,
    );
    makeDue(prior.intent_id);
    sqlite(sidecarPath, (db) =>
      db
        .prepare("UPDATE purge_intents SET claimed_at=? WHERE intent_id=?")
        .run(Date.now() - 120_000, prior.intent_id),
    );
    await purgeQueuedZcodeSession(
      server,
      value(await purgeQueue.claim(prior.intent_id)),
      workspace,
    );
    expect(intentRow(prior.intent_id)).toMatchObject({ state: "reconciling", receipt_json: null });
    boot = { ...old, id: "new" };
    sqlite(sidecarPath, (db) =>
      db
        .prepare("UPDATE purge_intents SET next_eligible_at=0 WHERE intent_id=?")
        .run(prior.intent_id),
    );
    await purgeQueuedZcodeSession(
      server,
      value(await purgeQueue.claim(prior.intent_id)),
      workspace,
    );
    expect(intentRow(prior.intent_id)).toMatchObject({
      state: "incomplete_retry",
      active_attempt_op_id: prior.active_attempt_op_id,
    });
    expect(request.mock.calls.filter((call) => call[1] === executeMethod)).toHaveLength(0);
  });

  it("does not replay on local timeout but does after a definitive late reply from the live backend", async () => {
    seedTask("root");
    const prior = await admitWithoutReply();
    let finish!: (reply: unknown) => void;
    const pending = new Promise((resolve) => {
      finish = resolve;
    });
    let executes = 0;
    const { server, request } = backend((method) =>
      method === executeMethod && ++executes === 1 ? pending : undefined,
    );
    expect(
      await executeAdmittedPurge(server, server.backend!, prior, server.backendGeneration, 10),
    ).toMatchObject({ value: { disposition: "unconfirmed" } });
    expect(hasPendingPurgeExecution(server)).toBe(true);
    makeDue(prior.intent_id);
    await purgeQueuedZcodeSession(
      server,
      value(await purgeQueue.claim(prior.intent_id)),
      workspace,
    );
    expect(executes).toBe(1);
    expect(barrier(prior.intent_id)).toHaveLength(1);
    finish({ error: { message: "handler error after local timeout" } });
    await vi.waitFor(() => {
      expect(hasPendingPurgeExecution(server)).toBe(false);
      expect(intentRow(prior.intent_id).rpc_finished).toBe(1);
    }, WAIT_OPTS);
    await purgeQueuedZcodeSession(
      server,
      value(await purgeQueue.claim(prior.intent_id)),
      workspace,
    );
    expect(
      request.mock.calls
        .filter((call) => call[1] === executeMethod)
        .map((call) => call[2]["operationId"]),
    ).toEqual([prior.active_attempt_op_id, prior.active_attempt_op_id]);
    expect(barrier(prior.intent_id)).toEqual([]);
  });

  it.each([false, true])(
    "does not use an earlier receipt as proof the second execute ended (v1: %s)",
    async (v1) => {
      seedTask("root");
      const { claim, intent } = await queue();
      vi.spyOn(purgeProcess, "readPurgeBoot").mockResolvedValue(null);
      let release!: (reply: unknown) => void;
      const pending = new Promise((resolve) => {
        release = resolve;
      });
      let executes = 0;
      const { server } = backend((method) => {
        if (method === executeMethod) {
          if (++executes === 1)
            return {
              result: {
                sessionId: "root",
                sessionIds: ["root"],
                status: "incomplete",
                reason: "IO",
              },
            };
          return pending;
        }
        if (method === previewMethod && executes)
          return {
            result: {
              sessionId: "root",
              sessionIds: ["root"],
              incomplete: true,
              revision: "receipt-rev",
            },
          };
      });
      await purgeQueuedZcodeSession(server, claim, workspace);
      const first = intentRow(intent.intent_id);
      expect(first).toMatchObject({ state: "incomplete_retry", rpc_finished: 1 });
      makeDue(intent.intent_id);
      const second = purgeQueuedZcodeSession(
        server,
        value(await purgeQueue.claim(intent.intent_id)),
        workspace,
      );
      try {
        await vi.waitFor(() => expect(executes).toBe(2), WAIT_OPTS);
        const running = intentRow(intent.intent_id);
        expect(running).toMatchObject({ state: "executing", rpc_finished: 0, execute_attempts: 2 });
        expect(running.rpc_id).not.toBe(first.rpc_id);
        // v1 retained this metadata. Also put it back on a v2 fixture to prove
        // that its nonce and finished bit take precedence even if it reappears.
        sqlite(sidecarPath, (db) =>
          db
            .prepare(
              "UPDATE purge_intents SET last_disposition='incomplete', rpc_id=? WHERE intent_id=?",
            )
            .run(v1 ? null : running.rpc_id, intent.intent_id),
        );
        makeDue(intent.intent_id);
        await purgeQueuedZcodeSession(
          server,
          value(await purgeQueue.claim(intent.intent_id)),
          workspace,
        );
        expect(intentRow(intent.intent_id)).toMatchObject({
          state: "reconciling",
          execute_attempts: 2,
        });
        expect(executes).toBe(2);
        expect(barrier(intent.intent_id)).toHaveLength(1);
      } finally {
        release({ error: { message: "settled fixture" } });
        await second;
      }
    },
  );

  it("does not treat a launcher PID as execution ownership evidence", async () => {
    const { server } = backend();
    const boot = { machine: "fixture-machine", id: "fixture-boot" };
    vi.spyOn(purgeProcess, "readPurgeBoot").mockResolvedValue(boot);
    Object.assign(server.backend!, {
      proc: {
        pid: process.pid,
        spawnargs: ["cmd.exe", "/c", "zcode-wrapper.cmd", "app-server", "--stdio"],
      },
    });
    expect(await capturePurgeRpcProcess(server.backend!)).toEqual({ boot });
  });

  it("refunds an unlisted but definitive pre-admission blocked response", async () => {
    seedTask("root");
    const { claim, intent } = await queue();
    const { server } = backend((method) =>
      method === executeMethod
        ? {
            result: {
              sessionId: "root",
              sessionIds: ["root"],
              status: "blocked",
              reason: "SQLITE_BUSY",
            },
          }
        : undefined,
    );
    await purgeQueuedZcodeSession(server, claim, workspace);
    expect(intentRow(intent.intent_id)).toMatchObject({ state: "queued", execute_attempts: 0 });
    expect(barrier(intent.intent_id)).toEqual([]);
  });

  it("decides the deadline on wire arrival, not time spent persisting a known refusal", async () => {
    seedTask("root");
    const prior = await admitWithoutReply();
    const { server } = backend((method) =>
      method === executeMethod
        ? {
            result: {
              sessionId: "root",
              sessionIds: ["root"],
              status: "blocked",
              reason: "SQLITE_BUSY",
            },
          }
        : undefined,
    );
    const record = purgeQueue.recordRpcFinished.bind(purgeQueue);
    vi.spyOn(purgeQueue, "recordRpcFinished").mockImplementation(async (...args) => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      return record(...args);
    });
    expect(
      await executeAdmittedPurge(server, server.backend!, prior, server.backendGeneration, 10),
    ).toMatchObject({ value: { disposition: "SQLITE_BUSY" } });
    expect(intentRow(prior.intent_id)).toMatchObject({ state: "queued", execute_attempts: 0 });
    expect(barrier(prior.intent_id)).toEqual([]);
  });

  it("records a genuine reply for the same nonce after a recovery claim replaces the original claim", async () => {
    seedTask("root");
    const prior = await admitWithoutReply();
    let complete!: (reply: unknown) => void;
    const pending = new Promise((resolve) => {
      complete = resolve;
    });
    const { server, request } = backend((method) =>
      method === executeMethod ? pending : undefined,
    );
    const sent = executeAdmittedPurge(server, server.backend!, prior, server.backendGeneration);
    try {
      await vi.waitFor(
        () => expect(request.mock.calls.some((call) => call[1] === executeMethod)).toBe(true),
        WAIT_OPTS,
      );
      makeDue(prior.intent_id);
      value(await purgeQueue.claim(prior.intent_id));
    } finally {
      complete({ error: { message: "handler returned" } });
    }
    expect(await sent).toMatchObject({ kind: "superseded" });
    await vi.waitFor(() => expect(intentRow(prior.intent_id).rpc_finished).toBe(1), WAIT_OPTS);
    expect(barrier(prior.intent_id)).toHaveLength(1);
  });

  it("repairs a lost index projection before execute even if the sidecar applied bit survived", async () => {
    seedTask("root");
    const { claim, intent } = await queue();
    value(await purgeQueue.projectIntents([intent.intent_id]));
    expect(intentRow(intent.intent_id).projection_applied).toBe(1);
    sqlite(indexPath, (db) => db.exec("UPDATE tasks SET deleted=0, archived=0"));
    const { server, request } = backend((method) => {
      if (method === executeMethod)
        expect(taskRow("root")).toMatchObject({ deleted: 1, archived: 1 });
    });
    expect(await purgeQueuedZcodeSession(server, claim, workspace)).toMatchObject({
      value: { disposition: "completed" },
    });
    expect(request.mock.calls.filter((call) => call[1] === executeMethod)).toHaveLength(1);
  });

  it("does not grandfather an empty preview taken just before a definitive late return", async () => {
    seedTask("root");
    const prior = await admitWithoutReply();
    makeDue(prior.intent_id);
    const { server } = backend(async (method) => {
      if (method !== previewMethod) return;
      await purgeQueue.recordRpcFinished(
        prior.intent_id,
        prior.active_attempt_op_id!,
        prior.rpc_id!,
      );
      return emptyTree("root");
    });
    await purgeQueuedZcodeSession(
      server,
      value(await purgeQueue.claim(prior.intent_id)),
      workspace,
    );
    expect(barrier(prior.intent_id)).toHaveLength(1);
    makeDue(prior.intent_id);
    await purgeQueuedZcodeSession(
      server,
      value(await purgeQueue.claim(prior.intent_id)),
      workspace,
    );
    expect(intentRow(prior.intent_id)).toMatchObject({
      state: "terminal",
      last_disposition: "backend_absent",
    });
    expect(barrier(prior.intent_id)).toEqual([]);
  });

  it("does not count a root omitted from a historical completion report as covered", async () => {
    seedTask("root");
    const prior = await admitWithoutReply();
    makeDue(prior.intent_id);
    const { server } = backend((method) =>
      method === previewMethod
        ? { result: { sessionId: "root", sessionIds: [], completed: true } }
        : undefined,
    );
    await purgeQueuedZcodeSession(
      server,
      value(await purgeQueue.claim(prior.intent_id)),
      workspace,
    );
    expect(barrier(prior.intent_id)).toHaveLength(1);
    expect(taskRow("root")).toMatchObject({ deleted: 1, archived: 1 });
  });

  it("re-arms a gave_up barrier on an explicit request, keeping it on partial evidence and releasing it on a full empty tree", async () => {
    seedTask("root");
    seedTask("child");
    await setSessionArchived("root", true);
    const prior = await admitWithoutReply(["root", "child"]);
    sqlite(sidecarPath, (db) =>
      db
        .prepare(
          "UPDATE purge_intents SET state='gave_up', rpc_finished=1, claim_token=NULL, claim_expires_at=NULL WHERE intent_id=?",
        )
        .run(prior.intent_id),
    );
    let complete = false;
    const { server, request } = backend((method, args) =>
      method === previewMethod && (args.sessionId === "root" || complete)
        ? emptyTree(String(args.sessionId))
        : undefined,
    );
    for (const round of [false, true]) {
      complete = round;
      await enqueue(["root"]);
      makeDue(prior.intent_id);
      await purgeQueuedZcodeSession(
        server,
        value(await purgeQueue.claim(prior.intent_id)),
        workspace,
      );
      expect(barrier(prior.intent_id)).toHaveLength(round ? 0 : 2);
    }
    expect(intentRow(prior.intent_id)).toMatchObject({
      state: "terminal",
      last_disposition: "backend_absent",
    });
    expect(taskRow("root")).toMatchObject({ deleted: 1, archived: 1 });
    expect(isArchivedSession("root")).toBe(true);
    expect(request.mock.calls.filter((call) => call[1] === executeMethod)).toHaveLength(0);
    const next = await enqueue(["root"]);
    expect(next.intents[0]!.intent_id).not.toBe(prior.intent_id);
    expect(await purgeQueue.claim(next.intents[0]!.intent_id)).toMatchObject({ kind: "ok" });
  });

  it("returns a refused replay to the queue with the barrier released", async () => {
    seedTask("root");
    const prior = await admitWithoutReply();
    let executes = 0;
    const { server, request } = backend((method) => {
      if (method !== executeMethod) return undefined;
      executes++;
      return executes === 1
        ? { error: { message: "reply lost" } }
        : executes === 2
          ? {
              result: {
                sessionId: "root",
                sessionIds: ["root"],
                status: "blocked",
                reason: "running",
              },
            }
          : undefined;
    });
    expect(
      await executeAdmittedPurge(server, server.backend!, prior, server.backendGeneration, 10),
    ).toMatchObject({ value: { disposition: "unconfirmed" } });
    makeDue(prior.intent_id);
    await purgeQueuedZcodeSession(
      server,
      value(await purgeQueue.claim(prior.intent_id)),
      workspace,
    );
    expect(intentRow(prior.intent_id)).toMatchObject({ state: "queued", execute_attempts: 0 });
    expect(barrier(prior.intent_id)).toEqual([]);
    // An ordinary retry follows, as after any first-attempt refusal.
    makeDue(prior.intent_id);
    expect(
      await purgeQueuedZcodeSession(
        server,
        value(await purgeQueue.claim(prior.intent_id)),
        workspace,
      ),
    ).toMatchObject({ value: { disposition: "completed" } });
    const operations = request.mock.calls
      .filter((call) => call[1] === executeMethod)
      .map((call) => call[2]["operationId"]);
    expect(operations.slice(0, 2)).toEqual([
      prior.active_attempt_op_id,
      prior.active_attempt_op_id,
    ]);
    expect(operations[2]).not.toBe(prior.active_attempt_op_id);
    expect(taskRow("root")).toBeUndefined();
  });

  it("waits out a preview upstream merely blocks instead of charging a recovery round", async () => {
    seedTask("root");
    const prior = await admitWithoutReply();
    value(
      await purgeQueue.recordRpcFinished(
        prior.intent_id,
        prior.active_attempt_op_id!,
        prior.rpc_id!,
      ),
    );
    const { server, request } = backend((method) =>
      method === previewMethod
        ? {
            result: {
              sessionId: "root",
              sessionIds: ["root"],
              revision: "rev1",
              blockedReason: "in-use",
            },
          }
        : undefined,
    );
    for (let round = 0; round < 12; round++) {
      makeDue(prior.intent_id);
      expect(
        await purgeQueuedZcodeSession(
          server,
          value(await purgeQueue.claim(prior.intent_id)),
          workspace,
        ),
      ).toMatchObject({ value: { disposition: "unavailable" } });
    }
    expect(intentRow(prior.intent_id)).toMatchObject({ state: "reconciling", recon_attempts: 0 });
    expect(barrier(prior.intent_id)).toHaveLength(1);
    expect(request.mock.calls.filter((call) => call[1] === executeMethod)).toHaveLength(0);
  });

  it("re-arms a barriered gave_up entry on an explicit request and replays it to completion", async () => {
    seedTask("root");
    const prior = await admitWithoutReply();
    value(
      await purgeQueue.recordRpcFinished(
        prior.intent_id,
        prior.active_attempt_op_id!,
        prior.rpc_id!,
      ),
    );
    let executes = 0;
    const { server } = backend((method) => {
      if (method !== executeMethod) return undefined;
      executes++;
      return executes === 1
        ? { error: { message: "reply lost" } }
        : { result: { sessionId: "root", sessionIds: ["root"], status: "deleted" } };
    });
    const round = async () =>
      purgeQueuedZcodeSession(server, value(await purgeQueue.claim(prior.intent_id)), workspace);
    makeDue(prior.intent_id);
    // The one replay an entry gets, lost again: every later round is inconclusive.
    await round();
    expect(intentRow(prior.intent_id)).toMatchObject({ state: "reconciling", replayed_attempt: 1 });
    for (let i = 0; i < 10; i++) {
      makeDue(prior.intent_id);
      await round();
    }
    expect(intentRow(prior.intent_id)).toMatchObject({ state: "gave_up", recon_attempts: 10 });
    expect(barrier(prior.intent_id)).toHaveLength(1);
    expect(executes).toBe(1);
    // The request re-arms the entry; recovery sends the replay it now allows.
    const again = await enqueue(["root"]);
    expect(again.intents[0]!.intent_id).toBe(prior.intent_id);
    expect(intentRow(prior.intent_id)).toMatchObject({
      state: "reconciling",
      recon_attempts: 0,
      replayed_attempt: 0,
      execute_attempts: 0,
    });
    expect(executes).toBe(1);
    makeDue(prior.intent_id);
    expect(await round()).toMatchObject({ value: { disposition: "completed" } });
    expect(executes).toBe(2);
    expect(barrier(prior.intent_id)).toEqual([]);
    expect(taskRow("root")).toBeUndefined();
  });

  it("re-arms an exhausted receipt on an explicit request and resumes it to completion", async () => {
    seedTask("root");
    const { intent } = await queue();
    let executes = 0;
    const { server } = backend((method) => {
      if (method === executeMethod) {
        executes++;
        return executes >= 7
          ? { result: { sessionId: "root", sessionIds: ["root"], status: "deleted" } }
          : {
              result: {
                sessionId: "root",
                sessionIds: ["root"],
                status: "incomplete",
                remaining: ["artifact"],
              },
            };
      }
      if (method === previewMethod && executes)
        return {
          result: {
            sessionId: "root",
            sessionIds: ["root"],
            incomplete: true,
            revision: "receipt-rev",
          },
        };
      return undefined;
    });
    const round = async () =>
      purgeQueuedZcodeSession(server, value(await purgeQueue.claim(intent.intent_id)), workspace);
    for (let attempt = 1; attempt <= 6; attempt++) {
      makeDue(intent.intent_id);
      await round();
      expect(intentRow(intent.intent_id).state).toBe(attempt < 6 ? "incomplete_retry" : "gave_up");
    }
    // From here the entry only looks, never sends.
    makeDue(intent.intent_id);
    await round();
    expect(intentRow(intent.intent_id)).toMatchObject({ state: "gave_up", execute_attempts: 6 });
    expect(executes).toBe(6);
    const again = await enqueue(["root"]);
    expect(again.intents[0]!.intent_id).toBe(intent.intent_id);
    expect(intentRow(intent.intent_id)).toMatchObject({
      state: "reconciling",
      execute_attempts: 0,
      receipt_json: expect.any(String),
    });
    expect(barrier(intent.intent_id)).toEqual([{ session_id: "root", lock_phase: "reconciling" }]);
    makeDue(intent.intent_id);
    await round();
    expect(intentRow(intent.intent_id).state).toBe("incomplete_retry");
    makeDue(intent.intent_id);
    expect(await round()).toMatchObject({ value: { disposition: "completed" } });
    expect(executes).toBe(7);
    expect(barrier(intent.intent_id)).toEqual([]);
    expect(taskRow("root")).toBeUndefined();
  });

  it("does not let an expired recovery claim clear a fully verified absence", async () => {
    seedTask("root");
    const prior = await admitWithoutReply();
    value(
      await purgeQueue.recordRpcFinished(
        prior.intent_id,
        prior.active_attempt_op_id!,
        prior.rpc_id!,
      ),
    );
    makeDue(prior.intent_id);
    const recovery = value(await purgeQueue.claim(prior.intent_id));
    const { server } = backend((method) => {
      if (method === previewMethod) {
        makeDue(prior.intent_id);
        return emptyTree("root");
      }
    });
    expect(await purgeQueuedZcodeSession(server, recovery, workspace)).toMatchObject({
      kind: "superseded",
    });
    expect(barrier(prior.intent_id)).toHaveLength(1);
  });

  it("retains dirty same-workspace tombstones but physically purges after backend attribution", async () => {
    seedTask("root");
    seedTask("root", workspace, { key: "older-workspace-spelling" });
    sqlite(indexPath, (db) => db.exec("UPDATE tasks SET updated_at=NULL"));
    const { server, request } = backend();
    expect(await deleteZcodeSession(server, "root", true, async () => false)).toMatchObject({
      code: 200,
      body: { purged: true },
    });
    expect(request.mock.calls.filter((call) => call[1] === executeMethod)).toHaveLength(1);
    expect(
      sqlite(indexPath, (db) =>
        db.prepare("SELECT deleted,updated_at FROM tasks ORDER BY workspace_key").all(),
      ),
    ).toEqual([
      { deleted: 1, updated_at: null },
      { deleted: 1, updated_at: null },
    ]);
  });

  it("moves a receipt continuation that sees not-found into bounded reconciliation", async () => {
    seedTask("root");
    const { claim, intent } = await queue();
    let tries = 0;
    const { server } = backend((method) => {
      if (method === executeMethod)
        return {
          result: {
            sessionId: "root",
            sessionIds: ["root"],
            status: "incomplete",
            remaining: ["artifact"],
          },
        };
      if (method === previewMethod && ++tries > 1)
        return {
          result: {
            sessionId: "root",
            sessionIds: [],
            revision: "gone",
            blockedReason: "not-found",
          },
        };
    });
    await purgeQueuedZcodeSession(server, claim, workspace);
    makeDue(intent.intent_id);
    await purgeQueuedZcodeSession(
      server,
      value(await purgeQueue.claim(intent.intent_id)),
      workspace,
    );
    expect(intentRow(intent.intent_id)).toMatchObject({
      state: "reconciling",
      receipt_json: expect.stringContaining("artifact"),
      recon_attempts: 1,
    });
    expect(barrier(intent.intent_id)).toEqual([{ session_id: "root", lock_phase: "reconciling" }]);
  });

  it("reports the generation that rejected sessionIds even if it changes during settlement", async () => {
    seedTask("root");
    const { claim } = await queue();
    const { server } = backend((method) =>
      method === "session/list"
        ? {
            error: { message: "Unrecognized key: sessionIds" },
          }
        : undefined,
    );
    server.backendGeneration = 7;
    const defer = purgeQueue.defer.bind(purgeQueue);
    vi.spyOn(purgeQueue, "defer").mockImplementation(async (...args) => {
      server.backendGeneration = 8;
      server.sessionIdsQueryRejected = null;
      return defer(...args);
    });
    expect(await purgeQueuedZcodeSession(server, claim, workspace)).toMatchObject({
      value: { disposition: "unsupported_backend", backendGeneration: 7 },
    });
  });

  it("preserves a replacement created during a completed legacy preview", async () => {
    seedTask("root");
    await setSessionArchived("root", true);
    const { server, request } = backend((method) => {
      if (method !== previewMethod) return;
      sqlite(indexPath, (db) =>
        db.exec("UPDATE tasks SET created_at=99, updated_at=101, deleted=0"),
      );
      return { result: { sessionId: "root", sessionIds: ["root"], completed: true } };
    });
    expect(await deleteZcodeSession(server, "root", true)).toMatchObject({
      code: 409,
      body: { purged: false, reason: "attribution_conflict" },
    });
    expect(taskRow("root")).toMatchObject({ deleted: 0, archived: 0, created_at: 99 });
    expect(isArchivedSession("root")).toBe(true);
    expect(request.mock.calls.map((call) => call[1])).toEqual([previewMethod]);
  });

  it.each([{ incomplete: true }, { blockedReason: "identity-mismatch" }])(
    "rejects a contradictory completion preview with %j without removing index rows",
    async (conflict) => {
      seedTask("root");
      const { claim, intent } = await queue();
      const { server, request } = backend((method) =>
        method === previewMethod
          ? {
              result: { sessionId: "root", sessionIds: ["root"], completed: true, ...conflict },
            }
          : undefined,
      );
      expect(await purgeQueuedZcodeSession(server, claim, workspace)).toMatchObject({
        value: { disposition: "unavailable" },
      });
      expect(request.mock.calls.map((call) => call[1])).toEqual([previewMethod]);
      expect(intentRow(intent.intent_id)).toMatchObject({ state: "queued", execute_attempts: 0 });
      expect(taskRow("root")).toMatchObject({ deleted: 1, archived: 1 });
    },
  );

  it("does not adopt current child rows from a historical queued receipt", async () => {
    seedTask("root");
    seedTask("child");
    await setSessionArchived("child", true);
    const { claim } = await queue("root", ["root", "child"]);
    const { server, request } = backend((method) =>
      method === previewMethod
        ? { result: { sessionId: "root", sessionIds: ["root", "child"], completed: true } }
        : undefined,
    );
    expect(await purgeQueuedZcodeSession(server, claim, workspace)).toMatchObject({
      value: { disposition: "completed" },
    });
    expect(request.mock.calls.map((call) => call[1])).toEqual([previewMethod]);
    expect(taskRow("root")).toBeUndefined();
    expect(taskRow("child")).toMatchObject({ deleted: 0, archived: 0 });
    expect(isArchivedSession("child")).toBe(true);
  });

  it("fences an index ownership change during the hub liveness check", async () => {
    seedTask("root");
    const { claim, intent } = await queue();
    const { server, request } = backend((method) =>
      method === previewMethod
        ? {
            result: { sessionId: "root", sessionIds: ["root", "child"], revision: "rev" },
          }
        : undefined,
    );
    expect(
      await purgeQueuedZcodeSession(server, claim, workspace, async () => {
        seedTask("child", workspace + "-foreign");
        return false;
      }),
    ).toMatchObject({ kind: "superseded", currentState: "deferred" });
    expect(request.mock.calls.map((call) => call[1])).toEqual([previewMethod, "session/list"]);
    expect(intentRow(intent.intent_id)).toMatchObject({ state: "queued", execute_attempts: 0 });
    expect(taskRow("child")).toMatchObject({ deleted: 0, archived: 0 });
  });

  it("rechecks the retirement flags inside admission after the Hub liveness check", async () => {
    seedTask("root");
    const { claim, intent } = await queue();
    const { server, request } = backend();
    expect(
      await purgeQueuedZcodeSession(server, claim, workspace, async () => {
        sqlite(indexPath, (db) => db.exec("UPDATE tasks SET archived=0 WHERE task_id='root'"));
        return false;
      }),
    ).toMatchObject({ kind: "superseded", currentState: "deferred" });
    expect(request.mock.calls.map((call) => call[1])).toEqual([previewMethod, "session/list"]);
    expect(intentRow(intent.intent_id)).toMatchObject({ state: "queued", execute_attempts: 0 });
  });

  it("does not execute a legacy purge against an index incarnation adopted after tombstoning", async () => {
    seedTask("root");
    await setSessionArchived("root", true);
    const { server, request } = backend();
    const result = await deleteZcodeSession(server, "root", true, async () => {
      sqlite(indexPath, (db) =>
        db.exec("UPDATE tasks SET created_at=99, updated_at=101, deleted=0"),
      );
      return false;
    });
    expect(result).toMatchObject({ code: 409, body: { reason: "attribution_conflict" } });
    expect(request.mock.calls.map((call) => call[1])).toEqual([previewMethod]);
    expect(taskRow("root")).toMatchObject({ deleted: 0, created_at: 99 });
    expect(isArchivedSession("root")).toBe(true);
  });

  it("does not execute a legacy purge when another bridge holds its previewed child", async () => {
    seedTask("root");
    seedTask("child");
    await setSessionArchived("root", true);
    const { server, request } = backend((method) =>
      method === previewMethod
        ? { result: { sessionId: "root", sessionIds: ["root", "child"], revision: "rev" } }
        : undefined,
    );
    const live = vi.fn(async () => true);
    expect(await deleteZcodeSession(server, "root", true, live)).toMatchObject({ code: 409 });
    expect(live).toHaveBeenCalledWith(["root", "child"]);
    expect(request.mock.calls.map((call) => call[1])).toEqual([previewMethod]);
    expect(taskRow("root")).toMatchObject({ deleted: 1 });
    expect(isArchivedSession("root")).toBe(false);
    expect(taskRow("child")).toMatchObject({ deleted: 0 });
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

  it("settles a legacy reservation without executing when the backend changes before dispatch", async () => {
    seedTask("root");
    const { server, request } = backend();
    const reserve = purgeQueue.reserveLegacy.bind(purgeQueue);
    vi.spyOn(purgeQueue, "reserveLegacy").mockImplementation(async (...args) => {
      const result = await reserve(...args);
      server.backendGeneration++;
      return result;
    });
    expect(await deleteZcodeSession(server, "root", true, async () => false)).toMatchObject({
      code: 409,
      body: { reason: "backend replaced before execute" },
    });
    expect(request.mock.calls.map((call) => call[1])).toEqual([previewMethod]);
    expect(
      sqlite(sidecarPath, (db) => db.prepare("SELECT state FROM purge_intents").get()),
    ).toEqual({
      state: "terminal",
    });
    expect(
      sqlite(sidecarPath, (db) => db.prepare("SELECT * FROM active_purge_locks").all()),
    ).toEqual([]);
  });

  it("clears a verified unindexed descendant's archive flag after byte deletion", async () => {
    seedTask("root");
    await setSessionArchived("child", true);
    const { claim } = await queue();
    const { server } = backend((method) => {
      if (method === previewMethod || method === executeMethod) {
        return {
          result: {
            sessionId: "root",
            sessionIds: ["root", "child"],
            revision: "rev",
            status: "deleted",
          },
        };
      }
    });
    expect(await purgeQueuedZcodeSession(server, claim, workspace)).toMatchObject({
      value: { disposition: "completed" },
    });
    expect(isArchivedSession("child")).toBe(false);
  });

  it("refuses a cross-workspace duplicate but continues a direct pre-existing receipt", async () => {
    seedTask("ambiguous");
    seedTask("ambiguous", workspace + "-foreign");
    seedTask("root");
    const { server, request } = backend((method) =>
      method === previewMethod
        ? {
            result: { sessionId: "root", sessionIds: ["root"], revision: "rev", incomplete: true },
          }
        : undefined,
    );
    expect(await deleteZcodeSession(server, "ambiguous", true)).toMatchObject({ code: 503 });
    expect(taskRow("ambiguous")).toMatchObject({ deleted: 0, archived: 0 });
    expect(await deleteZcodeSession(server, "root", true, async () => false)).toMatchObject({
      code: 200,
      body: { purged: true },
    });
    expect(request.mock.calls.map((call) => call[1])).toEqual([previewMethod, executeMethod]);
  });

  it("locks a historical receipt child without deleting today's index incarnation or archive", async () => {
    seedTask("root");
    seedTask("child", workspace, { createdAt: 999 });
    await setSessionArchived("child", true);
    const { server } = backend((method) => {
      if (method === previewMethod)
        return {
          result: {
            sessionId: "root",
            sessionIds: ["root", "child"],
            incomplete: true,
            revision: "prior-receipt",
          },
        };
      if (method === executeMethod)
        return {
          result: {
            sessionId: "root",
            sessionIds: ["root", "child"],
            status: "deleted",
          },
        };
    });
    expect(await deleteZcodeSession(server, "root", true, async () => false)).toMatchObject({
      body: { purged: true },
    });
    expect(taskRow("child")).toMatchObject({ deleted: 0, created_at: 999 });
    expect(isArchivedSession("child")).toBe(true);
  });

  it("keeps workspace revival independent from a corrupt purge sidecar", async () => {
    seedTask("root");
    const { claim } = await queue();
    const { server } = backend((method) =>
      method === previewMethod ? { error: { message: "offline" } } : undefined,
    );
    await purgeQueuedZcodeSession(server, claim, workspace);
    seedTask("soft", workspace, { deleted: 1 });
    writeFileSync(sidecarPath, "bad sqlite");
    expect(await reviveTombstonesOnActivity({ workspacePath: workspace })).toBe(1);
    expect(taskRow("soft")).toMatchObject({ archived: 0, deleted: 0 });
    expect(taskRow("root")).toMatchObject({ archived: 1, deleted: 1 });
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
