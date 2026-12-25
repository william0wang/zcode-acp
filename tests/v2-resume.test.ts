/**
 * V2 face: `session/resume` and the replay contract (ADR-0039 B4), plus the
 * compaction lifecycle and loading progress the V2 face adds (B8).
 *
 * Harness: the real router over an in-memory transport (tests/v2-helpers.ts)
 * on a fake backend whose `session/messages` answers a fixed history.
 */

import { mkdtempSync } from "node:fs";
import { join } from "node:path";

import { AgentContext } from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ZcodeResponse } from "../src/backend/types.js";
import { writeGoalState } from "../src/goal-loop/state.js";
import { beginCompaction, failCompaction, settleCompaction } from "../src/handlers/compaction.js";
import { sendSessionUpdate } from "../src/handlers/io.js";
import { recordMaterializedSession, rememberLazySession } from "../src/lazy-sessions.js";
import { runningZcodeSids } from "../src/remote/status-endpoint.js";
import { ZcodeAcpServer } from "../src/server.js";
import { resetV4TrackerForTests } from "../src/v2/queue.js";
import { emitV2, noteStartupProgress } from "../src/v2/state.js";
import { connect, connectV2, faces, type TestClient } from "./v2-helpers.js";

const SESSION = "sess_v2";
const ZSID = "zs_v2";

type History = Array<{ info: Record<string, unknown>; parts: Array<Record<string, unknown>> }>;

function makeBackend(history: History) {
  const calls: string[] = [];
  const backend = {
    isDead: false,
    request: async (id: number, method: string): Promise<ZcodeResponse> => {
      calls.push(method);
      if (method === "session/messages")
        return { id, result: { messages: history } } as ZcodeResponse;
      if (method === "session/read") {
        return {
          id,
          result: { projection: { status: "idle", contextUsed: 42 }, settings: {} },
        } as ZcodeResponse;
      }
      if (method === "session/subagents") {
        return { id, error: { code: -32601, message: "Method not found" } } as ZcodeResponse;
      }
      return { id, result: {} } as ZcodeResponse;
    },
    send: vi.fn(),
    pollServerRequests: () => [],
    registerEventListener: () => {},
    unregisterEventListener: () => {},
  } as unknown as NonNullable<ZcodeAcpServer["backend"]>;
  return { backend, calls };
}

function setup(history: History = []): ZcodeAcpServer {
  const server = new ZcodeAcpServer();
  const { backend } = makeBackend(history);
  server.backend = backend;
  server.registerSession(SESSION, ZSID);
  server.markBackendLoaded(SESSION);
  return server;
}

async function v2Client(server: ZcodeAcpServer): Promise<TestClient> {
  return connectV2(server);
}

/** A V1 connection over the wire that advertised `session.compaction`. */
async function compactionAdvertiser(server: ZcodeAcpServer): Promise<TestClient> {
  const client = connect(faces(server));
  const response = await client.request("initialize", {
    protocolVersion: 1,
    clientCapabilities: { session: { compaction: {} } },
  });
  expect(response.result).toMatchObject({ protocolVersion: 1 });
  return client;
}

/** The `compaction_update` payloads a client received for the test session, in order. */
function compactionUpdates(client: TestClient): Array<Record<string, unknown>> {
  return client
    .sessionUpdates(SESSION)
    .filter((p) => p.update.sessionUpdate === "compaction_update")
    .map((p) => p.update);
}

const HISTORY: History = [
  { info: { id: "m1", role: "user" }, parts: [{ type: "text", text: "hello" }] },
  { info: { id: "m2", role: "assistant" }, parts: [{ type: "text", text: "hi" }] },
  { info: { id: "m3", role: "user" }, parts: [{ type: "text", text: "again" }] },
  { info: { id: "m4", role: "assistant" }, parts: [{ type: "text", text: "sure" }] },
];

beforeEach(() => vi.stubEnv("ZCODE_ACP_LANG", "en"));
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  resetV4TrackerForTests();
});

describe("v2 session/resume", () => {
  it("without replayFrom syncs state only: no history, the snapshot, the option lists", async () => {
    const server = setup(HISTORY);
    const observer = await v2Client(server);
    server.clients.attach(server.clients.v2Handles()[0]!, SESSION);
    const client = await v2Client(server);

    const response = await client.request("session/resume", {
      sessionId: SESSION,
      cwd: process.env.HOME!,
    });
    expect(response.error).toBeUndefined();
    const result = response.result as Record<string, unknown>;
    expect(Array.isArray(result.configOptions)).toBe(true);
    expect(
      (result.availableCommands as unknown[]).every(
        (c) => (c as { type: string }).type === "command",
      ),
    ).toBe(true);
    expect(
      (result._meta as { zcode: { replayMeta: { totalMessages: number } } }).zcode.replayMeta
        .totalMessages,
    ).toBe(4);

    // The load also publishes the (empty) current plan and the option lists.
    const kinds = client
      .updateKinds(SESSION)
      .filter(
        (k) =>
          ![
            "session_info_update",
            "config_option_update",
            "usage_update",
            "plan_removed",
            "available_commands_update",
          ].includes(k),
      );
    expect(kinds).toEqual(["state_update", "state_update"]);
    expect(client.sessionUpdates(SESSION)[0]?.update).toEqual({
      sessionUpdate: "state_update",
      state: "running",
      _meta: { zcode: { loading: { stage: "resume" } } },
    });
    expect(
      client
        .sessionUpdates(SESSION)
        .filter((p) => p.update.sessionUpdate === "state_update")
        .at(-1)?.update,
    ).toMatchObject({ state: "idle" });
    // The connection now holds the conversation.
    expect(server.clients.holdersOf([SESSION])).toHaveLength(2);
    expect(observer.updateKinds(SESSION)).toEqual([]);
  });

  it("replays from the start and ends with replay_complete before the snapshot", async () => {
    const server = setup(HISTORY);
    const observer = await v2Client(server);
    server.clients.attach(server.clients.v2Handles()[0]!, SESSION);
    const client = await v2Client(server);

    const response = await client.request("session/resume", {
      sessionId: SESSION,
      cwd: process.env.HOME!,
      replayFrom: { type: "start" },
      _meta: { zcode: { limit: 0 } }, // replayFrom, not a legacy metadata limit, selects the V2 replay
    });
    expect(response.error).toBeUndefined();
    const kinds = client.updateKinds(SESSION);
    const replayed = kinds.filter((k) => k === "user_message_chunk" || k === "agent_message_chunk");
    expect(replayed).toHaveLength(4);
    const completeAt = kinds.indexOf("replay_complete");
    expect(kinds.slice(0, completeAt)).toEqual([
      // The attach's own loading snapshot, then the history.
      "state_update",
      "user_message_chunk",
      "cursor_update",
      "agent_message_chunk",
      "user_message_chunk",
      "cursor_update",
      "agent_message_chunk",
    ]);
    expect(kinds.slice(completeAt)).toEqual([
      "replay_complete",
      "plan_removed",
      "usage_update",
      "state_update",
      "available_commands_update",
    ]);
    expect(observer.updateKinds(SESSION)).toEqual([]);
    // Every replayed user row is followed by its fork cursor.
    const userAt = kinds.indexOf("user_message_chunk");
    expect(kinds[userAt + 1]).toBe("cursor_update");
    expect(client.sessionUpdates(SESSION)[userAt + 1]?.update).toMatchObject({
      cursorId: "after:m1",
    });
    const marker = client.sessionUpdates(SESSION)[completeAt]?.update;
    expect(marker?.sessionUpdate).toBe("replay_complete");
    expect(marker?._meta).toMatchObject({
      zcode: {
        replayMeta: {
          cursor: expect.any(String),
          hasMore: false,
          lastMessageId: "m4",
          replayedMessages: 4,
          replayedTurns: 2,
          totalMessages: 4,
          totalTurns: 2,
          turnActive: false,
        },
      },
    });
    expect(response.result).toMatchObject({ _meta: marker?._meta });
  });

  it("replays a turn-aligned tail through the private cursor type", async () => {
    const server = setup(HISTORY);
    const client = await v2Client(server);
    const response = await client.request("session/resume", {
      sessionId: SESSION,
      cwd: process.env.HOME!,
      replayFrom: { type: "_zcode_tail", limit: 1 },
    });
    expect(response.error).toBeUndefined();
    expect(client.updateKinds(SESSION)).toEqual([
      "state_update",
      "user_message_chunk",
      "cursor_update",
      "agent_message_chunk",
      "replay_complete",
      "plan_removed",
      "usage_update",
      "state_update",
      "available_commands_update",
    ]);
    const texts = client
      .sessionUpdates(SESSION)
      .filter(
        (p) =>
          p.update.sessionUpdate === "agent_message_chunk" ||
          p.update.sessionUpdate === "user_message_chunk",
      )
      .map((p) => JSON.stringify(p.update.content));
    expect(texts).toEqual([
      JSON.stringify({ type: "text", text: "again" }),
      JSON.stringify({ type: "text", text: "sure" }),
    ]);
  });

  it.each([{ type: "bogus" }, { type: "_zcode_tail", limit: 0 }])(
    "rejects an invalid cursor without changing the closed view: %j",
    async (replayFrom) => {
      const server = setup(HISTORY);
      const observer = await v2Client(server);
      const [holder] = server.clients.v2Handles();
      server.clients.attach(holder!, SESSION);
      const client = await v2Client(server);
      const handle = server.clients.v2Handles()[1]!;
      handle.closed.add(SESSION);
      const response = await client.request("session/resume", {
        sessionId: SESSION,
        cwd: process.env.HOME!,
        replayFrom,
      });
      expect(response.error).toMatchObject({ code: -32602 });
      expect(server.clients.holdersOf([SESSION])).toEqual([holder]);
      expect(handle.closed).toEqual(new Set([SESSION]));
      expect(client.updateKinds(SESSION)).toEqual([]);
      expect(observer.updateKinds(SESSION)).toEqual([]);
    },
  );

  it.each([false, true])(
    "restores the prior view on a failed load (already held: %s)",
    async (held) => {
      const server = setup(HISTORY);
      const client = await v2Client(server);
      const handle = server.clients.v2Handles()[0]!;
      const alias = "sibling_alias";
      server.registerSession(alias, ZSID);
      if (held) server.clients.attach(handle, SESSION);
      else handle.closed.add(SESSION);
      handle.closed.add(alias);

      const response = await client.request("session/resume", {
        sessionId: SESSION,
        cwd: process.env.HOME!,
        replayFrom: { type: "start" },
        mcpServers: [{ type: "unsupported", name: "broken" }],
      });

      expect(response.error).toMatchObject({
        code: -32602,
        message: expect.stringContaining("Unsupported MCP transport"),
      });
      expect(server.clients.holdersOf([SESSION, alias])).toEqual(held ? [handle] : []);
      expect(handle.attached).toEqual(new Set(held ? [SESSION] : []));
      expect(handle.closed).toEqual(new Set(held ? [alias] : [SESSION, alias]));
      // The attach's loading snapshot went out first. A requester that keeps
      // its view of the conversation gets the live state back — for a replay
      // behind the failure's answer, like every update the failed replay held.
      if (held) {
        await vi.waitFor(() =>
          expect(client.updateKinds(SESSION)).toEqual(["state_update", "state_update"]),
        );
      } else {
        expect(client.updateKinds(SESSION)).toEqual(["state_update"]);
      }
    },
  );

  it("clears the loading indicator on a failed state-only refresh of an existing view", async () => {
    const server = setup();
    const client = await v2Client(server);
    const handle = server.clients.v2Handles()[0]!;
    server.clients.attach(handle, SESSION);
    const response = await client.request("session/resume", {
      sessionId: SESSION,
      cwd: process.env.HOME!,
      mcpServers: [{ type: "unsupported", name: "broken" }],
    });
    expect(response.error).toMatchObject({ code: -32602 });
    expect(client.sessionUpdates(SESSION).map((p) => p.update.state)).toEqual(["running", "idle"]);
    expect(handle.attached.has(SESSION)).toBe(true);
  });

  it("rejects an overlapping resume through a second unmapped durable alias", async () => {
    const server = new ZcodeAcpServer({ serveMode: true });
    const first = "durable_resume_first";
    const second = "durable_resume_second";
    for (const sid of [first, second]) {
      await rememberLazySession(sid, process.cwd());
      await recordMaterializedSession(sid, ZSID, process.cwd());
    }
    const { backend } = makeBackend([]);
    server.backend = backend;
    const request = backend.request.bind(backend);
    let unblock!: () => void;
    const workspaceCheck = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    let checking = false;
    vi.spyOn(backend, "request").mockImplementation(async (id, method, params, timeout) => {
      if (method === "session/list") {
        checking = true;
        await workspaceCheck;
        return {
          id,
          result: { sessions: [{ sessionId: ZSID, workspace: { workspacePath: process.cwd() } }] },
        };
      }
      return request(id, method, params, timeout);
    });
    const client = await v2Client(server);
    const resume = client.request("session/resume", {
      sessionId: first,
      cwd: process.cwd(),
      replayFrom: { type: "start" },
    });
    try {
      await vi.waitFor(() => expect(checking).toBe(true));
      expect(server.resolveSid(first)).toBeUndefined();
      expect(server.resolveSid(second)).toBeUndefined();
      const overlap = await client.request("session/resume", {
        sessionId: second,
        cwd: process.cwd(),
      });
      expect(overlap.error).toMatchObject({ code: -32000 });
      // Only the first resume's own loading snapshot reached the connection.
      await vi.waitFor(() => expect(client.updateKinds()).toEqual(["state_update"]));
    } finally {
      unblock();
    }
    expect((await resume).error).toBeUndefined();
  });

  it.each(["history read", "marker write", "existing holder"])(
    "rolls back a failed replay and preserves only existing views (%s)",
    async (failure) => {
      const server = setup(HISTORY);
      const observer = await v2Client(server);
      const holder = server.clients.v2Handles()[0]!;
      server.clients.attach(holder, SESSION);
      const client = await v2Client(server);
      const requester = server.clients.v2Handles()[1]!;
      const alreadyHeld = failure === "existing holder";
      if (alreadyHeld) server.clients.attach(requester, SESSION);
      const backend = server.backend!;
      const request = backend.request.bind(backend);
      let live: Promise<void> | undefined;
      vi.spyOn(backend, "request").mockImplementation(async (id, method, params, timeout) => {
        if (method === "session/messages" && !live) {
          live = sendSessionUpdate(server.clients.broadcast(), SESSION, {
            sessionUpdate: "session_info_update",
            title: "Live title",
          });
          if (failure !== "marker write") throw new Error("history read failed");
        }
        return request(id, method, params, timeout);
      });

      if (failure === "marker write") {
        const notify = AgentContext.prototype.notify;
        vi.spyOn(AgentContext.prototype, "notify").mockImplementation(function (
          this: AgentContext,
          method,
          params,
        ) {
          if (
            method === "session/update" &&
            (params as { update?: { sessionUpdate?: string } })?.update?.sessionUpdate ===
              "replay_complete"
          ) {
            return Promise.reject(new Error("marker write failed"));
          }
          return notify.call(this, method, params);
        });
      }

      const response = await client.request("session/resume", {
        sessionId: SESSION,
        cwd: process.env.HOME!,
        replayFrom: { type: "start" },
      });
      expect(response.error).toBeDefined();
      await live;
      expect(client.updateKinds(SESSION)).not.toContain("replay_complete");
      expect(observer.updateKinds(SESSION)).toEqual(["session_info_update"]);
      if (alreadyHeld) {
        // The attach's own loading snapshot first; behind the failure's answer
        // follow the held live frame and the live state put back for a view
        // the requester keeps.
        await vi.waitFor(() =>
          expect(client.updateKinds(SESSION)).toEqual([
            "state_update",
            "session_info_update",
            "state_update",
          ]),
        );
        const liveFrame = client
          .notifications("session/update")
          .find(
            (m) =>
              (m.params as { sessionId?: string }).sessionId === SESSION &&
              (m.params as { update?: { sessionUpdate?: string } }).update?.sessionUpdate ===
                "session_info_update",
          )!;
        expect(client.received.indexOf(liveFrame)).toBeGreaterThan(
          client.received.indexOf(response),
        );
      } else {
        expect(client.updateKinds(SESSION)).not.toContain("session_info_update");
      }
      expect(requester.attached).toEqual(new Set(alreadyHeld ? [SESSION] : []));
      expect(requester.closed.size).toBe(0);
      expect(server.clients.holdersOf([SESSION])).toEqual(
        alreadyHeld ? [holder, requester] : [holder],
      );
    },
  );

  it.each([false, true])(
    "does not turn a failed history RPC into empty replay (cold: %s)",
    async (cold) => {
      const server = setup();
      if (cold) vi.spyOn(server, "isBackendSessionLive").mockReturnValue(false);
      const backend = server.backend!;
      const request = backend.request.bind(backend);
      vi.spyOn(backend, "request").mockImplementation((id, method, params, timeout) =>
        method === "session/messages"
          ? Promise.resolve({ id, error: { code: -32603, message: "history RPC failed" } })
          : request(id, method, params, timeout),
      );
      const client = await v2Client(server);
      const response = await client.request("session/resume", {
        sessionId: SESSION,
        cwd: process.env.HOME!,
        replayFrom: { type: "start" },
      });
      expect(response.error).toMatchObject({
        message: expect.stringContaining("Unable to read session history"),
      });
      // The attach's loading snapshot, then the failure: nothing is replayed.
      expect(client.updateKinds(SESSION)).toEqual(["state_update"]);
      expect(server.clients.holdersOf([SESSION])).toEqual([]);
    },
  );

  it("marks an empty history complete before sending current state", async () => {
    const server = setup();
    const client = await v2Client(server);
    const response = await client.request("session/resume", {
      sessionId: SESSION,
      cwd: process.env.HOME!,
      replayFrom: { type: "start" },
    });

    expect(response.error).toBeUndefined();
    expect(client.updateKinds(SESSION)).toEqual([
      "state_update",
      "replay_complete",
      "plan_removed",
      "usage_update",
      "state_update",
      "available_commands_update",
    ]);
    expect(client.sessionUpdates(SESSION)[1]?.update).toMatchObject({
      _meta: {
        zcode: { replayMeta: { replayedMessages: 0, totalMessages: 0, lastMessageId: null } },
      },
    });
  });

  it.each(["session/subscribe", "session/messages"])(
    "sends the marker before live updates queued during %s",
    async (during) => {
      const server = setup(HISTORY);
      const observer = await v2Client(server);
      server.clients.attach(server.clients.v2Handles()[0]!, SESSION);
      const client = await v2Client(server);
      const backend = server.backend!;
      const request = backend.request.bind(backend);
      let live: Promise<void> | undefined;
      vi.spyOn(backend, "request").mockImplementation((id, method, params, timeout) => {
        if (method === during && !live) {
          live = sendSessionUpdate(server.clients.broadcast(), SESSION, {
            sessionUpdate: "session_info_update",
            title: "Live title",
          });
        }
        return request(id, method, params, timeout);
      });

      const response = await client.request("session/resume", {
        sessionId: SESSION,
        cwd: process.env.HOME!,
        replayFrom: { type: "start" },
      });
      expect(response.error).toBeUndefined();
      await live;
      const kinds = client.updateKinds(SESSION);
      expect(kinds).toContain("replay_complete");
      expect(kinds).toContain("session_info_update");
      expect(kinds.indexOf("session_info_update")).toBeGreaterThan(
        kinds.indexOf("replay_complete"),
      );
      expect(observer.sessionUpdates(SESSION)).toEqual([
        expect.objectContaining({
          update: expect.objectContaining({
            sessionUpdate: "session_info_update",
            title: "Live title",
          }),
        }),
      ]);
    },
  );

  it("holds live updates for an attached replayer during setup without blocking other holders", async () => {
    const server = setup(HISTORY);
    const observer = await v2Client(server);
    const client = await v2Client(server);
    const alias = "sibling_view";
    server.registerSession(alias, ZSID);
    for (const handle of server.clients.v2Handles()) server.clients.attach(handle, SESSION);
    const requester = server.clients.v2Handles()[1]!;
    server.clients.attach(requester, alias);
    client.autoAnswer = () => ({ action: "decline" });
    server.notifyTurnActiveSince.set(ZSID, Date.now());
    const resolving = vi.spyOn(server, "isBackendSessionLive");
    const resume = client.request("session/resume", {
      sessionId: SESSION,
      cwd: process.env.HOME!,
      replayFrom: { type: "start" },
    });
    let ask: Promise<unknown> | undefined;
    try {
      await vi.waitFor(() => expect(resolving).toHaveBeenCalledWith(SESSION));
      await emitV2(server, SESSION, { sessionUpdate: "state_update", state: "running" });
      expect(observer.updateKinds(SESSION)).toEqual(["state_update"]);
      // The requester has the attach's loading snapshot; the broadcast running
      // snapshot is held behind the replay.
      await vi.waitFor(() => expect(client.updateKinds()).toEqual(["state_update"]));

      const overlap = await client.request("session/resume", {
        sessionId: ZSID, // raw backend ID, not registered as an ACP alias
        cwd: process.env.HOME!,
      });
      expect(overlap.error).toMatchObject({ code: -32000 });
      const page = await client.request("_zcode/session/load_earlier", {
        sessionId: alias,
        before: "page-cursor",
      });
      expect(page.error).toMatchObject({ code: -32000 });
      ask = requester.request("elicitation/create", {
        sessionId: alias,
        mode: "form",
        message: "Live question",
        requestedSchema: { type: "object", properties: {} },
      });
      await client.request("_zcode/ping", {});
      expect(client.asked).toEqual([]);
      expect(client.updateKinds()).toEqual(["state_update"]);
    } finally {
      server.notifyTurnActiveSince.delete(ZSID);
    }
    expect((await resume).error).toBeUndefined();
    const updates = client.sessionUpdates(SESSION).map((p) => p.update);
    expect(updates[7]?.sessionUpdate).toBe("replay_complete");
    expect(updates[8]).toMatchObject({ sessionUpdate: "state_update", state: "running" });
    expect(client.updateKinds(alias)).toEqual(["state_update", "plan_removed", "usage_update"]);
    const marker = client
      .notifications("session/update")
      .find(
        (m) =>
          (m.params as { update?: { sessionUpdate?: string } }).update?.sessionUpdate ===
          "replay_complete",
      );
    expect(await ask).toMatchObject({ action: "decline" });
    for (const late of [
      client.notifications("elicitation/create")[0]!,
      client
        .notifications("session/update")
        .find((m) => (m.params as { sessionId?: string }).sessionId === alias)!,
    ]) {
      expect(client.received.indexOf(late)).toBeGreaterThan(client.received.indexOf(marker!));
    }
    expect(observer.updateKinds(SESSION)).toEqual(["state_update"]);
  });

  it("does not discard a new live delta that repeats the historical suffix", async () => {
    const server = setup([
      { info: { id: "reply", role: "assistant" }, parts: [{ type: "text", text: "already seen" }] },
    ]);
    const client = await v2Client(server);
    server.notifyTurnActiveSince.set(ZSID, Date.now());
    const resolving = vi.spyOn(server, "isBackendSessionLive");
    const resume = client.request("session/resume", {
      sessionId: SESSION,
      cwd: process.env.HOME!,
      replayFrom: { type: "start" },
    });
    try {
      await vi.waitFor(() => expect(resolving).toHaveBeenCalledWith(SESSION));
      for (const text of [" seen", " from live"]) {
        await emitV2(server, SESSION, {
          sessionUpdate: "agent_message_chunk",
          messageId: "reply",
          content: { type: "text", text },
        });
      }
    } finally {
      server.notifyTurnActiveSince.delete(ZSID);
    }
    expect((await resume).error).toBeUndefined();
    const updates = client.sessionUpdates(SESSION).map((p) => p.update);
    expect(updates.slice(0, 5)).toMatchObject([
      {
        sessionUpdate: "state_update",
        state: "running",
        _meta: { zcode: { loading: { stage: "resume" } } },
      },
      { sessionUpdate: "agent_message_chunk", content: { text: "already seen" } },
      { sessionUpdate: "replay_complete" },
      { sessionUpdate: "agent_message_chunk", content: { text: " seen" } },
      { sessionUpdate: "agent_message_chunk", content: { text: " from live" } },
    ]);
  });

  it("delivers a persisted goal recovery hint as a live update after replay_complete", async () => {
    const server = setup();
    // The Vitest harness removes the whole hermetic home after this file.
    const cwd = mkdtempSync(join(process.env.HOME!, "resume-goal-"));
    server.sessionCwds.set(SESSION, cwd);
    writeGoalState(cwd, ZSID, {
      objective: "Recover the paused goal",
      status: "paused-budget",
      rounds: 1,
      tickets: [],
      handoffFresh: false,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    const client = await v2Client(server);
    const response = await client.request("session/resume", {
      sessionId: SESSION,
      cwd,
      replayFrom: { type: "start" },
    });

    expect(response.error).toBeUndefined();
    const updates = client.sessionUpdates(SESSION).map((p) => p.update);
    expect(updates[1]?.sessionUpdate).toBe("replay_complete");
    expect(updates[2]).toMatchObject({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: expect.stringContaining("/auto resume") },
    });
  });

  it("turns a replayed compaction row into a completed compaction with its summary", async () => {
    const server = setup([
      { info: { id: "m1", role: "user" }, parts: [{ type: "text", text: "hello" }] },
      {
        info: {
          id: "m2",
          role: "user",
          semantics: { kind: "compact_summary" },
          summary: { title: "Compact summary" },
        },
        parts: [{ type: "text", text: "Earlier work, summarized." }],
      },
      { info: { id: "m3", role: "assistant" }, parts: [{ type: "text", text: "after" }] },
    ]);
    const client = await v2Client(server);
    await client.request("session/resume", {
      sessionId: SESSION,
      cwd: process.env.HOME!,
      replayFrom: { type: "start" },
    });
    const compactions = client
      .sessionUpdates(SESSION)
      .filter((p) => p.update.sessionUpdate === "compaction_update");
    expect(compactions).toHaveLength(1);
    expect(compactions[0]?.update).toMatchObject({
      status: "completed",
      summary: [{ type: "text", text: "Earlier work, summarized." }],
    });
    expect(client.updateKinds(SESSION).some((k) => k === "tool_call")).toBe(false);
  });
});

describe("v2 compaction lifecycle", () => {
  it("reports in_progress, then how the backend says it ended", async () => {
    const server = setup([]);
    const client = await v2Client(server);
    server.clients.v2Handles()[0]!.attached.add(SESSION);

    beginCompaction(server, SESSION);
    await vi.waitFor(() => expect(client.updateKinds(SESSION)).toContain("compaction_update"));
    settleCompaction(server, ZSID, "session_compact_failed");
    await vi.waitFor(() =>
      expect(client.updateKinds(SESSION).filter((k) => k === "compaction_update")).toHaveLength(2),
    );
    const updates = client
      .sessionUpdates(SESSION)
      .filter((p) => p.update.sessionUpdate === "compaction_update")
      .map((p) => p.update);
    expect(updates[0]).toMatchObject({ status: "in_progress" });
    expect(updates[0]?.compactionId).toBe(updates[1]?.compactionId);
    expect(updates[1]).toMatchObject({ status: "failed" });
    // A plain string, as on V1: the V2 schema types `error` as `string | null`
    // too, and an SDK client parses anything else to undefined.
    expect(updates[1]?.error).toBe("context was not compressed");
  });

  it("each face gets the lifecycle once, under the same compactionId", async () => {
    const server = setup([]);
    const client = await v2Client(server);
    server.clients.v2Handles()[0]!.attached.add(SESSION);
    const v1 = await compactionAdvertiser(server);

    beginCompaction(server, SESSION);
    settleCompaction(server, ZSID, "session_compacted");

    await vi.waitFor(() =>
      expect(compactionUpdates(client).map((u) => u.status)).toEqual(["in_progress", "completed"]),
    );
    // Once per face: the V1 fan-out skips V2 handles, V2 rides `emitV2`.
    expect(v1.updateKinds(SESSION)).toEqual(["compaction_update", "compaction_update"]);
    expect(compactionUpdates(v1).map((u) => u.compactionId)).toEqual(
      compactionUpdates(client).map((u) => u.compactionId),
    );
  });

  it("sends one and the same failed update to both faces, error included", async () => {
    const server = setup([]);
    const client = await v2Client(server);
    server.clients.v2Handles()[0]!.attached.add(SESSION);
    const v1 = await compactionAdvertiser(server);

    beginCompaction(server, SESSION);
    settleCompaction(server, ZSID, "session_compact_failed");

    await vi.waitFor(() =>
      expect(compactionUpdates(v1).map((u) => u.status)).toEqual(["in_progress", "failed"]),
    );
    await vi.waitFor(() =>
      expect(compactionUpdates(client).map((u) => u.status)).toEqual(["in_progress", "failed"]),
    );
    // `error` is a plain string on both faces: the V2 schema types it as
    // `string | null` too, and an SDK client parses anything else to undefined.
    expect(compactionUpdates(v1)[1]).toEqual({
      sessionUpdate: "compaction_update",
      compactionId: compactionUpdates(v1)[0]?.compactionId,
      status: "failed",
      error: "context was not compressed",
    });
    expect(compactionUpdates(client)).toEqual(compactionUpdates(v1));
  });

  it("ends as failed, on both faces, a compaction the bridge itself could not start", async () => {
    const server = setup([]);
    const client = await v2Client(server);
    server.clients.v2Handles()[0]!.attached.add(SESSION);
    const v1 = await compactionAdvertiser(server);

    const id = beginCompaction(server, SESSION);
    failCompaction(server, SESSION, id, "compact failed: backend offline");

    await vi.waitFor(() => expect(compactionUpdates(v1)).toHaveLength(2));
    expect(compactionUpdates(v1)[1]).toEqual({
      sessionUpdate: "compaction_update",
      compactionId: id,
      status: "failed",
      error: "compact failed: backend offline",
    });
    await vi.waitFor(() =>
      expect(compactionUpdates(client).map((u) => u.status)).toEqual(["in_progress", "failed"]),
    );
    expect(compactionUpdates(client)).toEqual(compactionUpdates(v1));

    // Ended: a repeat report adds nothing under this id.
    failCompaction(server, SESSION, id, "compact failed: again");
    await new Promise((r) => setTimeout(r, 30));
    expect(compactionUpdates(v1)).toHaveLength(2);
    expect(compactionUpdates(client)).toHaveLength(2);
  });

  it.each([false, true])(
    "reports replayMeta.turnActive and /status running during compaction (replay: %s)",
    async (replay) => {
      const server = setup([]);
      const client = await v2Client(server);
      server.autoCompactInFlight.add(ZSID);

      const res = await client.request("session/resume", {
        sessionId: SESSION,
        cwd: "/tmp",
        ...(replay ? { replayFrom: { type: "start" } } : {}),
      });
      const replayMeta = (
        res.result as { _meta?: { zcode?: { replayMeta?: { turnActive?: boolean } } } }
      )?._meta?.zcode?.replayMeta;
      expect(replayMeta?.turnActive).toBe(true);
      if (replay) {
        expect(client.sessionUpdates(SESSION)[1]?.update).toMatchObject({
          sessionUpdate: "replay_complete",
          _meta: { zcode: { replayMeta } },
        });
      } else {
        expect(client.updateKinds(SESSION)).not.toContain("replay_complete");
      }
      expect(runningZcodeSids(server).has(ZSID)).toBe(true);
      // And the V2 state snapshot agrees.
      const state = client
        .sessionUpdates(SESSION)
        .filter((p) => p.update.sessionUpdate === "state_update")
        .at(-1)?.update;
      expect(state).toMatchObject({ state: "running" });
    },
  );

  it("reports compaction at the replay cut and the settled state in the resume response", async () => {
    const server = setup();
    const client = await v2Client(server);
    server.autoCompactInFlight.add(ZSID);
    const backend = server.backend!;
    const request = backend.request.bind(backend);
    vi.spyOn(backend, "request").mockImplementation((id, method, params, timeout) => {
      if (method === "session/read") server.autoCompactInFlight.delete(ZSID);
      return request(id, method, params, timeout);
    });

    const result = await client.request("session/resume", {
      sessionId: SESSION,
      cwd: process.env.HOME!,
      replayFrom: { type: "start" },
    });
    expect(result.error).toBeUndefined();
    expect(client.sessionUpdates(SESSION)[1]?.update).toMatchObject({
      sessionUpdate: "replay_complete",
      _meta: { zcode: { replayMeta: { turnActive: true } } },
    });
    expect(
      client
        .sessionUpdates(SESSION)
        .map(({ update }) => update)
        .find(
          (u) =>
            u.sessionUpdate === "state_update" &&
            !(u._meta as { zcode?: { loading?: unknown } } | undefined)?.zcode?.loading,
        ),
    ).toMatchObject({ state: "idle" });
    expect(result.result).toMatchObject({
      _meta: { zcode: { replayMeta: { turnActive: false } } },
    });
  });
});

describe("v2 loading progress", () => {
  it.each([false, true])(
    "scopes startup progress to the state-only requester (replay: %s)",
    async (replay) => {
      const server = setup([]);
      const observer = await v2Client(server);
      server.clients.attach(server.clients.v2Handles()[0]!, SESSION);
      const client = await v2Client(server);
      // The injected fake gets the hooks a spawned backend would.
      const backend = server.backend!;
      server.wireBackendHooks(backend);
      const request = backend.request.bind(backend);
      vi.spyOn(backend, "request").mockImplementation((id, method, params, timeout) => {
        if (method === "session/subscribe") {
          backend.onStartupProgress?.("startup/storageState", {
            phase: "migrating",
            elapsedMs: 12,
          });
          backend.onStartupProgress?.("startup/pluginsDegraded", { count: 1 });
        }
        return request(id, method, params, timeout);
      });

      const response = await client.request("session/resume", {
        sessionId: SESSION,
        cwd: process.env.HOME!,
        ...(replay ? { replayFrom: { type: "start" } } : {}),
      });
      expect(response.error).toBeUndefined();
      const updates = client.sessionUpdates(SESSION).map((p) => p.update);
      // Every attach opens with the loading snapshot. The backend's own startup
      // progress rides only a state-only attach, which has nothing else to show.
      expect(updates.filter((u) => u.state === "running")).toEqual(
        replay
          ? [expect.objectContaining({ _meta: { zcode: { loading: { stage: "resume" } } } })]
          : [
              expect.objectContaining({ _meta: { zcode: { loading: { stage: "resume" } } } }),
              expect.objectContaining({
                _meta: {
                  zcode: { loading: { stage: "storage", phase: "migrating", elapsedMs: 12 } },
                },
              }),
            ],
      );
      expect(client.updateKinds(SESSION).includes("notice")).toBe(!replay);
      expect(updates.filter((u) => u.sessionUpdate === "state_update").at(-1)).toMatchObject({
        state: "idle",
      });
      expect(observer.updateKinds(SESSION)).toEqual([]);

      const after = client.updateKinds(SESSION).length;
      await noteStartupProgress(server, "startup/storageState", { phase: "done" });
      expect(client.updateKinds(SESSION)).toHaveLength(after);
    },
  );
});
