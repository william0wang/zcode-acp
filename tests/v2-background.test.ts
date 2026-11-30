/**
 * V2 face: background work (ADR-0039 B6) — shells as terminals, subagents
 * as child sessions, the `background` list on every snapshot, per-item
 * cancel, and the child transcript mirror fed from the v4 conversation topic.
 *
 * The real BackgroundTaskListener tracks the same `session.updated` payloads
 * it does for V1; the V2 emissions hang off it.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ZcodeBackend } from "../src/backend/client.js";
import type { ZcodeEvent } from "../src/backend/types.js";
import { ZcodeAcpServer } from "../src/server.js";
import { resetBackgroundForTests } from "../src/v2/background.js";
import { ingestV4Frame, resetV4TrackerForTests } from "../src/v2/queue.js";
import { connectV2, type TestClient } from "./v2-helpers.js";

const SESSION = "sess_v2";
const ZSID = "zs_v2";
const CHILD = "sess_subagent_agent_kid";

function fakeBackend() {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const listeners: Array<{ handleEvent: (e: ZcodeEvent) => void }> = [];
  let seq = 0;
  const ev = (type: string, payload: Record<string, unknown> = {}): ZcodeEvent =>
    ({ sessionId: ZSID, seq: ++seq, type, payload }) as ZcodeEvent;
  const push = (events: ZcodeEvent[]): void => {
    for (const e of events) for (const l of [...listeners]) l.handleEvent(e);
  };
  const backend = {
    isDead: false,
    request: async (_id: number, method: string, params: Record<string, unknown> = {}) => {
      calls.push({ method, params });
      if (method === "session/subagents")
        return { error: { code: -32601, message: "Method not found" } };
      if (method === "v4/conversation/subscribe") {
        return { result: { ack: { subscriptionId: `sub_${params.topic}`, mode: "snapshot" } } };
      }
      // What a `session/resume` of the parent reads (a late joiner, below).
      if (method === "session/messages") return { result: { messages: [] } };
      if (method === "session/read") {
        return { result: { projection: { status: "idle", contextUsed: 0 }, settings: {} } };
      }
      return { result: {} };
    },
    send: () => undefined,
    pollServerRequests: () => [],
    registerEventListener: (_sid: string, l: { handleEvent: (e: ZcodeEvent) => void }) => {
      listeners.push(l);
    },
    unregisterEventListener: (_sid: string, l: { handleEvent: (e: ZcodeEvent) => void }) => {
      const idx = listeners.indexOf(l);
      if (idx >= 0) listeners.splice(idx, 1);
    },
  } as unknown as ZcodeBackend;
  return { backend, calls, ev, push };
}

async function setup() {
  const fake = fakeBackend();
  const server = new ZcodeAcpServer();
  server.backend = fake.backend;
  server.registerSession(SESSION, ZSID);
  server.markBackendLoaded(SESSION);
  const client = await connectV2(server);
  server.clients.v2Handles()[0]!.attached.add(SESSION);
  await server.ensureBackgroundListener(ZSID);
  return { server, client, ...fake };
}

/** Let the listener's fire-and-forget handlers and the emits settle. */
const settle = () => new Promise<void>((r) => setTimeout(r, 40));

const states = (client: TestClient) =>
  client
    .sessionUpdates(SESSION)
    .filter((p) => p.update.sessionUpdate === "state_update")
    .map((p) => p.update);

beforeEach(() => vi.stubEnv("ZCODE_ACP_LANG", "en"));
afterEach(() => {
  vi.unstubAllEnvs();
  resetV4TrackerForTests();
  resetBackgroundForTests();
});

describe("v2 background shells", () => {
  it("lists a background shell as a terminal, streams its output, and retires it with an exit status", async () => {
    const { server, client, ev, push } = await setup();
    // The dispatcher tracks the launch card: the task reuses it.
    server.terminalSentData.set("call_b", "");
    push([
      ev("session.updated", {
        taskId: "exec_1",
        toolCallId: "call_b",
        taskKind: "bash",
        status: "running",
        description: "npm test",
      }),
    ]);
    await settle();
    const terminal = client
      .sessionUpdates(SESSION)
      .find((p) => p.update.sessionUpdate === "terminal_update");
    expect(terminal?.update).toMatchObject({
      terminalId: "call_b",
      output: { data: "" },
      capabilities: { cancel: {} },
    });
    expect(states(client).at(-1)).toMatchObject({
      state: "idle",
      background: [{ type: "terminal", terminalId: "call_b" }],
    });

    push([ev("session.updated", { taskId: "exec_1", status: "running", outputTail: "line 1\n" })]);
    await settle();
    const chunk = client
      .sessionUpdates(SESSION)
      .find((p) => p.update.sessionUpdate === "terminal_output_chunk");
    expect(chunk?.update).toMatchObject({ terminalId: "call_b" });
    expect(Buffer.from(String(chunk?.update.data), "base64").toString("utf8")).toBe("line 1\n");

    push([
      ev("session.updated", {
        taskId: "exec_1",
        status: "completed",
        outputTail: "line 1\nline 2\n",
      }),
    ]);
    await settle();
    const terminals = client
      .sessionUpdates(SESSION)
      .filter((p) => p.update.sessionUpdate === "terminal_update")
      .map((p) => p.update);
    expect(terminals.at(-1)).toMatchObject({ terminalId: "call_b", exitStatus: { exitCode: 0 } });
    expect(states(client).at(-1)).toMatchObject({ background: [] });
  });
});

describe("v2 subagents", () => {
  it("announces the child session, lists it, and stops it through its own session/cancel", async () => {
    const { client, ev, push, calls } = await setup();
    push([
      ev("session.updated", {
        taskId: "agent_kid",
        toolCallId: "call_a",
        taskKind: "subagent",
        status: "running",
        description: "research the parser",
        childSessionId: CHILD,
      }),
    ]);
    await settle();
    const sub = client
      .sessionUpdates(SESSION)
      .find((p) => p.update.sessionUpdate === "subagent_update");
    expect(sub?.update).toMatchObject({
      sessionId: CHILD,
      title: "research the parser",
      capabilities: { cancel: {} },
      state: { state: "running" },
    });
    expect(states(client).at(-1)).toMatchObject({
      background: [{ type: "subagent", sessionId: CHILD }],
    });

    // The topic subscribed for the child's transcript.
    expect(
      calls.some(
        (c) =>
          c.method === "v4/conversation/subscribe" && c.params.topic === `conversation/${CHILD}`,
      ),
    ).toBe(true);

    client.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: CHILD } });
    await vi.waitFor(() =>
      expect(calls.some((c) => c.method === "session/cancelBackgroundTask")).toBe(true),
    );
    expect(calls.find((c) => c.method === "session/cancelBackgroundTask")?.params).toMatchObject({
      sessionId: ZSID,
      taskId: "agent_kid",
    });
  });

  it("mirrors the child's v4 conversation rows as updates addressed to the child", async () => {
    const { client, ev, push } = await setup();
    push([
      ev("session.updated", {
        taskId: "agent_kid",
        toolCallId: "call_a",
        taskKind: "subagent",
        status: "running",
        childSessionId: CHILD,
      }),
    ]);
    await settle();
    const topic = `conversation/${CHILD}`;
    ingestV4Frame({
      frame: {
        topic,
        payload: {
          kind: "snapshot",
          snapshot: {
            sessionId: CHILD,
            logEpoch: "e",
            revision: 1,
            rows: {
              window: [
                { rowId: 1, kind: "userInput", entityId: "msg_u1", text: "check the file" },
                {
                  rowId: 2,
                  kind: "assistantText",
                  entityId: "msg_a1",
                  text: "",
                  state: "streaming",
                },
              ],
            },
            control: { phase: "running" },
          },
        },
      },
    });
    ingestV4Frame({
      frame: {
        topic,
        payload: {
          kind: "deltas",
          deltas: [{ op: "row.delta", rowId: 2, path: "text", append: "looking" }],
        },
      },
    });
    await settle();
    const childUpdates = client.sessionUpdates(CHILD).map((p) => p.update);
    expect(childUpdates[0]).toMatchObject({
      sessionUpdate: "user_message",
      messageId: "msg_u1",
      content: [{ type: "text", text: "check the file" }],
    });
    expect(childUpdates.map((u) => u.sessionUpdate)).toEqual([
      "user_message",
      "agent_message",
      "state_update",
      "agent_message_chunk",
    ]);
    expect(childUpdates.at(-1)).toMatchObject({
      messageId: "msg_a1",
      content: { type: "text", text: "looking" },
    });
    // The parent heard the child's state too.
    const subs = client
      .sessionUpdates(SESSION)
      .filter((p) => p.update.sessionUpdate === "subagent_update")
      .map((p) => p.update);
    expect(subs.at(-1)).toMatchObject({ sessionId: CHILD, state: { state: "running" } });
  });

  it("replays a subagent's transcript so far to the connection that resumes — and only to it", async () => {
    const { server, client: first, ev, push } = await setup();
    push([
      ev("session.updated", {
        taskId: "agent_kid",
        toolCallId: "call_a",
        taskKind: "subagent",
        status: "running",
        childSessionId: CHILD,
      }),
    ]);
    await settle();
    const topic = `conversation/${CHILD}`;
    ingestV4Frame({
      frame: {
        topic,
        payload: {
          kind: "snapshot",
          snapshot: {
            sessionId: CHILD,
            logEpoch: "e",
            revision: 1,
            rows: {
              window: [
                { rowId: 1, kind: "userInput", entityId: "msg_u1", text: "check the file" },
                {
                  rowId: 2,
                  kind: "assistantText",
                  entityId: "msg_a1",
                  text: "",
                  state: "streaming",
                },
                {
                  rowId: 3,
                  kind: "toolCall",
                  toolCallId: "ct_1",
                  toolName: "Read",
                  status: "success",
                  input: { path: "a.ts" },
                  output: "ok",
                  endedAt: 1,
                },
              ],
            },
            control: { phase: "running" },
          },
        },
      },
    });
    ingestV4Frame({
      frame: {
        topic,
        payload: {
          kind: "deltas",
          deltas: [{ op: "row.delta", rowId: 2, path: "text", append: "looking" }],
        },
      },
    });
    await settle();
    const seenByFirst = {
      child: first.sessionUpdates(CHILD).length,
      subs: first
        .sessionUpdates(SESSION)
        .filter((p) => p.update.sessionUpdate === "subagent_update").length,
    };
    expect(seenByFirst.child).toBeGreaterThan(0);

    // A second connection resumes the parent — a reconnect, or a late joiner.
    const joiner = await connectV2(server);
    const response = await joiner.request("session/resume", {
      sessionId: SESSION,
      cwd: process.env.HOME!,
    });
    expect(response.error).toBeUndefined();

    // Announcement first, then the rows as whole updates (streamed text
    // included), then the child's state.
    const announces = joiner
      .sessionUpdates(SESSION)
      .filter((p) => p.update.sessionUpdate === "subagent_update");
    expect(announces.at(-1)?.update).toMatchObject({
      sessionId: CHILD,
      capabilities: { cancel: {} },
      state: { state: "running" },
    });
    const updates = joiner.notifications("session/update");
    const announceAt = updates.findIndex(
      (m) =>
        (m.params as { update: Record<string, unknown> }).update.sessionUpdate ===
        "subagent_update",
    );
    const rowsAt = updates.findIndex(
      (m) => (m.params as { sessionId: string }).sessionId === CHILD,
    );
    expect(announceAt).toBeGreaterThanOrEqual(0);
    expect(rowsAt).toBeGreaterThan(announceAt);
    const replayed = joiner.sessionUpdates(CHILD).map((p) => p.update);
    expect(replayed.map((u) => u.sessionUpdate)).toEqual([
      "user_message",
      "agent_message",
      "tool_call_update",
      "state_update",
    ]);
    expect(replayed[0]).toMatchObject({
      messageId: "msg_u1",
      content: [{ type: "text", text: "check the file" }],
    });
    expect(replayed[1]).toMatchObject({
      messageId: "msg_a1",
      content: [{ type: "text", text: "looking" }],
    });
    expect(replayed[2]).toMatchObject({ toolCallId: "ct_1", status: "completed", rawOutput: "ok" });
    expect(replayed[3]).toMatchObject({ state: "running" });

    // The connection that was attached all along gets none of it again.
    expect(first.sessionUpdates(CHILD).length).toBe(seenByFirst.child);
    expect(
      first.sessionUpdates(SESSION).filter((p) => p.update.sessionUpdate === "subagent_update")
        .length,
    ).toBe(seenByFirst.subs);
  });

  it("refuses to resume a child session and explains why", async () => {
    const { client, ev, push } = await setup();
    push([
      ev("session.updated", {
        taskId: "agent_kid",
        toolCallId: "call_a",
        taskKind: "subagent",
        status: "running",
        childSessionId: CHILD,
      }),
    ]);
    await settle();
    const response = await client.request("session/resume", {
      sessionId: CHILD,
      cwd: process.env.HOME!,
    });
    expect(response.error).toMatchObject({ code: -32602 });
  });
});

describe("v2 per-item cancel", () => {
  it("terminal/cancel stops the task behind the terminal and answers unknown work with -32602", async () => {
    const { server, client, ev, push, calls } = await setup();
    server.terminalSentData.set("call_b", "");
    push([
      ev("session.updated", {
        taskId: "exec_1",
        toolCallId: "call_b",
        taskKind: "bash",
        status: "running",
      }),
    ]);
    await settle();
    const ok = await client.request("terminal/cancel", {
      sessionId: SESSION,
      terminalId: "call_b",
    });
    expect(ok.error).toBeUndefined();
    expect(calls.find((c) => c.method === "session/cancelBackgroundTask")?.params).toMatchObject({
      sessionId: ZSID,
      taskId: "exec_1",
    });
    const unknown = await client.request("terminal/cancel", {
      sessionId: SESSION,
      terminalId: "call_none",
    });
    expect(unknown.error).toMatchObject({ code: -32602 });
  });
});
