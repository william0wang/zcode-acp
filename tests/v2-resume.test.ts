/**
 * V2 face: `session/resume` and the replay contract (ADR-0039 B4), plus the
 * compaction lifecycle and loading progress the V2 face adds (B8).
 *
 * Harness: the real router over an in-memory transport (tests/v2-helpers.ts)
 * on a fake backend whose `session/messages` answers a fixed history.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ZcodeResponse } from "../src/backend/types.js";
import { runningZcodeSids } from "../src/remote/status-endpoint.js";
import { ZcodeAcpServer } from "../src/server.js";
import { resetV4TrackerForTests } from "../src/v2/queue.js";
import {
  beginV2Compaction,
  markV2Resuming,
  settleV2Compaction,
} from "../src/v2/state.js";
import { replayKindOf } from "../src/v2/resume.js";
import { connectV2, type TestClient } from "./v2-helpers.js";

const SESSION = "sess_v2";
const ZSID = "zs_v2";

type History = Array<{ info: Record<string, unknown>; parts: Array<Record<string, unknown>> }>;

function makeBackend(history: History) {
  const calls: string[] = [];
  const backend = {
    isDead: false,
    request: async (id: number, method: string): Promise<ZcodeResponse> => {
      calls.push(method);
      if (method === "session/messages") return { id, result: { messages: history } } as ZcodeResponse;
      if (method === "session/read") {
        return { id, result: { projection: { status: "idle", contextUsed: 0 }, settings: {} } } as ZcodeResponse;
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

const HISTORY: History = [
  { info: { id: "m1", role: "user" }, parts: [{ type: "text", text: "hello" }] },
  { info: { id: "m2", role: "assistant" }, parts: [{ type: "text", text: "hi" }] },
  { info: { id: "m3", role: "user" }, parts: [{ type: "text", text: "again" }] },
  { info: { id: "m4", role: "assistant" }, parts: [{ type: "text", text: "sure" }] },
];

beforeEach(() => vi.stubEnv("ZCODE_ACP_LANG", "en"));
afterEach(() => {
  vi.unstubAllEnvs();
  resetV4TrackerForTests();
});

describe("v2 session/resume", () => {
  it("without replayFrom syncs state only: no history, the snapshot, the option lists", async () => {
    const server = setup(HISTORY);
    const client = await v2Client(server);

    const response = await client.request("session/resume", {
      sessionId: SESSION,
      cwd: process.env.HOME!,
    });
    expect(response.error).toBeUndefined();
    const result = response.result as Record<string, unknown>;
    expect(Array.isArray(result.configOptions)).toBe(true);
    expect((result.availableCommands as unknown[]).every((c) => (c as { type: string }).type === "command")).toBe(true);
    expect((result._meta as { zcode: { replayMeta: { totalMessages: number } } }).zcode.replayMeta.totalMessages).toBe(4);

    // The load also publishes the (empty) current plan and the option lists.
    const kinds = client.updateKinds(SESSION).filter(
      (k) => !["session_info_update", "config_option_update", "usage_update", "plan_removed"].includes(k),
    );
    expect(kinds).toEqual(["state_update", "state_update"]);
    expect(client.sessionUpdates(SESSION)[0]?.update).toMatchObject({
      sessionUpdate: "state_update",
      state: "_zcode_loading",
      loading: { stage: "resume" },
    });
    expect(client.sessionUpdates(SESSION).at(-1)?.update).toMatchObject({ state: "idle" });
    // The connection now holds the conversation.
    expect(server.clients.holdersOf([SESSION])).toHaveLength(1);
  });

  it("replays from the start and ends with replay_complete before the snapshot", async () => {
    const server = setup(HISTORY);
    const client = await v2Client(server);

    const response = await client.request("session/resume", {
      sessionId: SESSION,
      cwd: process.env.HOME!,
      replayFrom: { type: "start" },
    });
    expect(response.error).toBeUndefined();
    const kinds = client.updateKinds(SESSION);
    const replayed = kinds.filter((k) => k === "user_message_chunk" || k === "agent_message_chunk");
    expect(replayed).toHaveLength(4);
    const completeAt = kinds.indexOf("replay_complete");
    expect(completeAt).toBeGreaterThan(kinds.lastIndexOf("agent_message_chunk"));
    expect(kinds.indexOf("state_update", completeAt)).toBe(completeAt + 1);
    expect(client.sessionUpdates(SESSION)[completeAt]?.update).toMatchObject({ sessionUpdate: "replay_complete" });
    // Every replayed user row is followed by its fork cursor.
    const userAt = kinds.indexOf("user_message_chunk");
    expect(kinds[userAt + 1]).toBe("cursor_update");
    expect(client.sessionUpdates(SESSION)[userAt + 1]?.update).toMatchObject({ cursorId: "after:m1" });
    const replayMeta = (
      client.sessionUpdates(SESSION)[completeAt]?.update._meta as { zcode: { replayMeta: { replayedMessages: number } } }
    ).zcode.replayMeta;
    expect(replayMeta.replayedMessages).toBe(4);
  });

  it("replays a turn-aligned tail through the private cursor type", async () => {
    const server = setup(HISTORY);
    const client = await v2Client(server);
    await client.request("session/resume", {
      sessionId: SESSION,
      cwd: process.env.HOME!,
      replayFrom: { type: "_zcode_tail", limit: 1 },
    });
    const texts = client
      .sessionUpdates(SESSION)
      .filter((p) => p.update.sessionUpdate === "agent_message_chunk" || p.update.sessionUpdate === "user_message_chunk")
      .map((p) => JSON.stringify(p.update.content));
    expect(texts).toEqual([JSON.stringify({ type: "text", text: "again" }), JSON.stringify({ type: "text", text: "sure" })]);
  });

  it("rejects a cursor it does not know before replaying anything", async () => {
    const server = setup(HISTORY);
    const client = await v2Client(server);
    const response = await client.request("session/resume", {
      sessionId: SESSION,
      cwd: process.env.HOME!,
      replayFrom: { type: "bogus" },
    });
    expect(response.error).toMatchObject({ code: -32602 });
    expect(client.updateKinds(SESSION).some((k) => k === "user_message_chunk")).toBe(false);
    expect(() => replayKindOf({ type: "_zcode_tail", limit: 0 })).toThrow();
  });

  it("turns a replayed compaction row into a completed compaction with its summary", async () => {
    const server = setup([
      { info: { id: "m1", role: "user" }, parts: [{ type: "text", text: "hello" }] },
      {
        info: { id: "m2", role: "user", semantics: { kind: "compact_summary" }, summary: { title: "Compact summary" } },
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

    beginV2Compaction(server, SESSION);
    await vi.waitFor(() => expect(client.updateKinds(SESSION)).toContain("compaction_update"));
    settleV2Compaction(server, ZSID, "session_compact_failed");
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
  });

  it("reports replayMeta.turnActive and /status running while a compaction is in flight", async () => {
    const server = setup([]);
    const client = await v2Client(server);
    server.autoCompactInFlight.add(ZSID);

    const res = await client.request("session/resume", { sessionId: SESSION, cwd: "/tmp" });
    const replayMeta = (
      res.result as { _meta?: { zcode?: { replayMeta?: { turnActive?: boolean } } } }
    )?._meta?.zcode?.replayMeta;
    expect(replayMeta?.turnActive).toBe(true);
    expect(runningZcodeSids(server).has(ZSID)).toBe(true);
    // And the V2 state snapshot agrees.
    const state = client
      .sessionUpdates(SESSION)
      .filter((p) => p.update.sessionUpdate === "state_update")
      .at(-1)?.update;
    expect(state).toMatchObject({ state: "running" });
  });
});

describe("v2 loading progress", () => {
  it("forwards the backend's startup frames to a session waiting on a resume", async () => {
    const server = setup([]);
    const client = await v2Client(server);
    server.clients.v2Handles()[0]!.attached.add(SESSION);
    // The injected fake gets the hooks a spawned backend would.
    server.wireBackendHooks(server.backend!);
    markV2Resuming(ZSID, true);
    server.backend!.onStartupProgress?.("startup/storageState", { phase: "migrating", elapsedMs: 12 });
    await vi.waitFor(() =>
      expect(
        client
          .sessionUpdates(SESSION)
          .some((p) => (p.update.loading as { stage?: string } | undefined)?.stage === "storage"),
      ).toBe(true),
    );
    server.backend!.onStartupProgress?.("startup/pluginsDegraded", { count: 1 });
    await vi.waitFor(() => expect(client.updateKinds(SESSION)).toContain("notice"));
    markV2Resuming(ZSID, false);
    const after = client.updateKinds(SESSION).length;
    server.backend!.onStartupProgress?.("startup/storageState", { phase: "done" });
    await new Promise((r) => setTimeout(r, 30));
    expect(client.updateKinds(SESSION)).toHaveLength(after);
  });
});
