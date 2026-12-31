/**
 * V2 face: background work (ADR-0039 B6) — shells as terminals, subagents
 * as child sessions, the `background` list on every snapshot, per-item
 * cancel, and the child transcript mirror fed from the v4 conversation topic.
 *
 * The real BackgroundTaskListener tracks the same `session.updated` payloads
 * it does for V1; the V2 emissions hang off it.
 */

import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ZcodeBackend } from "../src/backend/client.js";
import type { ZcodeEvent } from "../src/backend/types.js";
import { ZcodeAcpServer } from "../src/server.js";
import {
  backgroundTasksOf,
  completeUtf8Prefix,
  pollOutputFiles,
  resetBackgroundForTests,
  snapshotDelta,
} from "../src/v2/background.js";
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

/** The parent's `subagent_update`s, in order. */
const subagentUpdates = (client: TestClient) =>
  client
    .sessionUpdates(SESSION)
    .filter((p) => p.update.sessionUpdate === "subagent_update")
    .map((p) => p.update);

/** The child's update kinds, from the `from`-th one. */
const childKinds = (client: TestClient, from = 0) =>
  client
    .sessionUpdates(CHILD)
    .slice(from)
    .map((p) => String(p.update.sessionUpdate));

// v4 conversation frames as the backend pushes them for the child's topic.
const TOPIC = `conversation/${CHILD}`;
const v4Snapshot = (rows: unknown[]) =>
  ingestV4Frame({
    frame: {
      topic: TOPIC,
      payload: {
        kind: "snapshot",
        snapshot: {
          sessionId: CHILD,
          logEpoch: "e",
          revision: 1,
          rows: { window: rows },
          control: { phase: "running" },
        },
      },
    },
  });
const v4Deltas = (deltas: unknown[]) =>
  ingestV4Frame({ frame: { topic: TOPIC, payload: { kind: "deltas", deltas } } });
/** An assistant row that starts streaming (`row.appended` carries no text yet). */
const streamingRow = (rowId: number, entityId: string) =>
  ({
    op: "row.appended",
    row: { rowId, kind: "assistantText", entityId, text: "", state: "streaming" },
  }) as const;

beforeEach(() => vi.stubEnv("ZCODE_ACP_LANG", "en"));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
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

  it("streams a shell's output to a client that declared no terminal-output support (no launch card reused)", async () => {
    const { client, ev, push } = await setup();
    // No `terminalSentData` entry: the dispatcher took the plain tool path, so
    // the listener mints its own card and the task never rides a launch card.
    const chunks = () =>
      client
        .sessionUpdates(SESSION)
        .filter((p) => p.update.sessionUpdate === "terminal_output_chunk")
        .map(
          (p) =>
            [
              String(p.update.terminalId),
              Buffer.from(String(p.update.data), "base64").toString("utf8"),
            ] as const,
        );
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
    const registered = client
      .sessionUpdates(SESSION)
      .find((p) => p.update.sessionUpdate === "terminal_update")?.update.terminalId as string;
    expect(registered).toMatch(/^bg_/);
    expect(chunks()).toEqual([]);

    push([ev("session.updated", { taskId: "exec_1", status: "running", stdoutTail: "line 1\n" })]);
    await settle();
    expect(chunks()).toEqual([[registered, "line 1\n"]]);

    // Upstream's tails are a bounded window: once the output outgrows it the
    // next snapshot has scrolled past the last one instead of extending it.
    // Only the part that is new may go out.
    const head = "x".repeat(4000);
    push([
      ev("session.updated", { taskId: "exec_1", status: "running", stdoutTail: `${head}line 2\n` }),
    ]);
    await settle();
    expect(chunks().at(-1)).toEqual([registered, `${head}line 2\n`]);
    push([
      ev("session.updated", {
        taskId: "exec_1",
        status: "running",
        stdoutTail: "x".repeat(3990) + "line 2\nline 3\n",
      }),
    ]);
    await settle();
    expect(chunks().at(-1)).toEqual([registered, "line 3\n"]);

    push([
      ev("session.updated", {
        taskId: "exec_1",
        status: "completed",
        stdoutTail: "x".repeat(3990) + "line 2\nline 3\ndone\n",
      }),
    ]);
    await settle();
    expect(chunks().at(-1)).toEqual([registered, "done\n"]);
    const end = client
      .sessionUpdates(SESSION)
      .filter((p) => p.update.sessionUpdate === "terminal_update")
      .at(-1)?.update;
    expect(end).toMatchObject({
      terminalId: registered,
      exitStatus: { exitCode: 0 },
      capabilities: null,
    });
    // Output precedes the exit frame, and nothing was sent twice.
    const kinds = client.sessionUpdates(SESSION).map((p) => p.update.sessionUpdate);
    expect(kinds.lastIndexOf("terminal_output_chunk")).toBeLessThan(
      kinds.lastIndexOf("terminal_update"),
    );
    expect(
      chunks()
        .map(([, text]) => text)
        .join(""),
    ).toBe("line 1\n" + "x".repeat(4000) + "line 2\nline 3\ndone\n");
  });

  it("delivers a short shell's output before its exit frame when start and end arrive back to back", async () => {
    const { client, ev, push } = await setup();
    push([
      ev("session.updated", {
        taskId: "exec_1",
        toolCallId: "call_b",
        taskKind: "bash",
        status: "running",
        description: "npm test",
      }),
      ev("session.updated", { taskId: "exec_1", status: "completed", stdoutTail: "ok\n" }),
    ]);
    await settle();
    const kinds = client.sessionUpdates(SESSION).map((p) => p.update.sessionUpdate);
    expect(kinds.lastIndexOf("terminal_output_chunk")).toBeGreaterThan(
      kinds.indexOf("terminal_update"),
    );
    expect(kinds.lastIndexOf("terminal_output_chunk")).toBeLessThan(
      kinds.lastIndexOf("terminal_update"),
    );
    const chunk = client
      .sessionUpdates(SESSION)
      .find((p) => p.update.sessionUpdate === "terminal_output_chunk");
    expect(Buffer.from(String(chunk?.update.data), "base64").toString("utf8")).toBe("ok\n");
  });
});

describe("snapshotDelta", () => {
  it("emits what a cumulative tail adds, across a window that extends, repeats, scrolls or replaces", () => {
    expect(snapshotDelta(undefined, "abc")).toBe("abc");
    expect(snapshotDelta("abc", "abcdef")).toBe("def");
    expect(snapshotDelta("abcdef", "abcdef")).toBe("");
    expect(snapshotDelta("abcdef", "cdef")).toBe(""); // the window shrank
    // A 4-character window over a stream that grew by two characters.
    expect(snapshotDelta("abcd", "cdefgh")).toBe("efgh");
    expect(snapshotDelta("abcd", "wxyz")).toBe("wxyz"); // nothing in common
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
      _meta: { zcode: { taskId: "agent_kid" } },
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

    // Terminal subagent_update clears capabilities via null (ACP patch semantics).
    await settle();
    const terminalSub = client
      .sessionUpdates(SESSION)
      .filter((p) => p.update.sessionUpdate === "subagent_update")
      .at(-1)?.update;
    expect(terminalSub).toMatchObject({
      sessionId: CHILD,
      capabilities: null,
      state: { state: "idle", stopReason: "cancelled" },
    });
  });

  it("announces a background agent from its spawn event, which names the child session but no task kind", async () => {
    const { client, ev, push } = await setup();
    // The wire order upstream (4.0): the child is ready before the Agent call
    // returns, so `SubagentSpawned` (a generic session.updated) arrives FIRST
    // and the task event with `taskKind` only after it.
    const v2Kinds = () => client.sessionUpdates(SESSION).map((p) => p.update.sessionUpdate);
    push([
      ev("session.updated", {
        agentId: "agent_kid",
        taskId: "agent_kid",
        executionId: "ex_1",
        agentType: "Explore",
        background: true,
        childSessionId: CHILD,
        description: "count the entries",
        parentToolCallId: "call_a",
        status: "running",
      }),
    ]);
    await settle();
    const sub = client
      .sessionUpdates(SESSION)
      .find((p) => p.update.sessionUpdate === "subagent_update");
    expect(sub?.update).toMatchObject({
      sessionId: CHILD,
      title: "count the entries",
      capabilities: { cancel: {} },
      state: { state: "running" },
      _meta: { zcode: { taskId: "agent_kid" } },
    });
    expect(states(client).at(-1)).toMatchObject({
      background: [{ type: "subagent", sessionId: CHILD }],
    });
    // A subagent is one item: no stand-in terminal, no tool call beside it.
    expect(v2Kinds()).not.toContain("terminal_update");
    expect(
      client
        .sessionUpdates(SESSION)
        .some(
          (p) =>
            p.update.sessionUpdate === "tool_call_update" &&
            (p.update.capabilities as { cancel?: unknown } | undefined)?.cancel !== undefined,
        ),
    ).toBe(false);

    // The task event that follows adds nothing: one announcement, still live.
    push([
      ev("session.updated", {
        taskId: "agent_kid",
        toolCallId: "call_a",
        toolName: "Agent",
        taskKind: "subagent",
        childSessionId: CHILD,
        cancellable: true,
        description: "count the entries",
        status: "running",
        terminalId: "agent_kid",
      }),
    ]);
    await settle();
    expect(
      client.sessionUpdates(SESSION).filter((p) => p.update.sessionUpdate === "subagent_update")
        .length,
    ).toBe(1);

    push([
      ev("session.updated", {
        taskId: "agent_kid",
        toolCallId: "call_a",
        toolName: "Agent",
        taskKind: "subagent",
        childSessionId: CHILD,
        description: "count the entries",
        status: "completed",
        outputPath: "/tmp/agents/agent_kid/output.txt",
        terminalId: "agent_kid",
      }),
    ]);
    await settle();
    const subs = client
      .sessionUpdates(SESSION)
      .filter((p) => p.update.sessionUpdate === "subagent_update")
      .map((p) => p.update);
    expect(subs.at(-1)).toMatchObject({
      sessionId: CHILD,
      state: { state: "idle", stopReason: "end_turn" },
    });
    expect(states(client).at(-1)).toMatchObject({ background: [] });
    expect(v2Kinds()).not.toContain("terminal_update");
  });

  it("is announced once when the task event comes before the spawn event", async () => {
    const { client, ev, push } = await setup();
    push([
      ev("session.updated", {
        taskId: "agent_kid",
        toolCallId: "call_a",
        toolName: "Agent",
        taskKind: "subagent",
        childSessionId: CHILD,
        description: "count the entries",
        status: "running",
      }),
      ev("session.updated", {
        agentId: "agent_kid",
        taskId: "agent_kid",
        childSessionId: CHILD,
        parentToolCallId: "call_a",
        status: "running",
      }),
    ]);
    await settle();
    const subs = client
      .sessionUpdates(SESSION)
      .filter((p) => p.update.sessionUpdate === "subagent_update");
    expect(subs.length).toBe(1);
    expect(states(client).at(-1)).toMatchObject({
      background: [{ type: "subagent", sessionId: CHILD }],
    });
  });

  it.each([
    ["killed", "cancelled"],
    ["stopped", "cancelled"],
    ["lost", "error"],
    ["failed", "error"],
  ] as const)(
    "settles an agent the upstream reports as %s with stopReason %s",
    async (status, stopReason) => {
      const { client, ev, push } = await setup();
      push([
        ev("session.updated", {
          agentId: "agent_kid",
          taskId: "agent_kid",
          childSessionId: CHILD,
          status: "running",
        }),
        ev("session.updated", {
          taskId: "agent_kid",
          toolCallId: "call_a",
          taskKind: "subagent",
          childSessionId: CHILD,
          status,
        }),
      ]);
      await settle();
      const subs = client
        .sessionUpdates(SESSION)
        .filter((p) => p.update.sessionUpdate === "subagent_update")
        .map((p) => p.update);
      expect(subs.at(-1)).toMatchObject({ sessionId: CHILD, state: { state: "idle", stopReason } });
      expect(states(client).at(-1)).toMatchObject({ background: [] });
    },
  );

  it("ends the V2 item too when the dropped-terminal safety net retires an agent", async () => {
    const { server, client, ev, push } = await setup();
    push([
      ev("session.updated", {
        taskId: "agent_kid",
        childSessionId: CHILD,
        description: "count the entries",
        status: "running",
        background: true,
      }),
    ]);
    await settle();
    expect(states(client).at(-1)).toMatchObject({
      background: [{ type: "subagent", sessionId: CHILD }],
    });

    // No end event ever arrives — a stop tears the runtime down before the
    // task notification goes out — so the held prompt's roster net ends it.
    expect(server.backgroundListeners.get(ZSID)!.markOutstandingSubagentsTerminal()).toBe(1);
    await settle();
    expect(subagentUpdates(client).at(-1)).toMatchObject({
      sessionId: CHILD,
      capabilities: null,
      state: { state: "idle", stopReason: "error" },
    });
    expect(states(client).at(-1)).toMatchObject({ background: [] });

    // A connection joining afterwards is not handed the dead agent as live work.
    const joiner = await connectV2(server);
    const response = await joiner.request("session/resume", {
      sessionId: SESSION,
      cwd: process.env.HOME!,
    });
    expect(response.error).toBeUndefined();
    expect(subagentUpdates(joiner)).toEqual([]);
  });

  // A subagent's first run as the listener sees it: the task event, the
  // child's transcript, the end.
  const FIRST_RUN_ROWS = [
    { rowId: 1, kind: "userInput", entityId: "msg_u1", text: "check the file" },
    { rowId: 2, kind: "assistantText", entityId: "msg_a1", text: "first pass" },
  ];
  const firstRun = (ev: (type: string, payload?: Record<string, unknown>) => ZcodeEvent) =>
    ev("session.updated", {
      taskId: "agent_kid",
      toolCallId: "call_a",
      taskKind: "subagent",
      status: "running",
      childSessionId: CHILD,
      description: "count the entries",
    });
  const endedRun = (ev: (type: string, payload?: Record<string, unknown>) => ZcodeEvent) =>
    ev("session.updated", {
      taskId: "agent_kid",
      toolCallId: "call_a",
      taskKind: "subagent",
      childSessionId: CHILD,
      status: "completed",
      parked: false,
      terminalId: "agent_kid",
    });
  /** What upstream writes when SendMessage resumes a FINISHED background agent. */
  const resumedSpawn = (ev: (type: string, payload?: Record<string, unknown>) => ZcodeEvent) =>
    ev("session.updated", {
      agentId: "agent_kid",
      taskId: "agent_kid",
      executionId: "ex_2",
      agentType: "Explore",
      background: true,
      childSessionId: CHILD,
      description: "count the entries",
      parentToolCallId: "call_a",
      resumed: true,
      status: "running",
    });

  it("lists a finished subagent again when SendMessage resumes it, replays what its mirror kept, and ends it a second time", async () => {
    const { server, client, ev, push } = await setup();
    push([firstRun(ev)]);
    await settle();
    v4Snapshot(FIRST_RUN_ROWS);
    await settle();
    expect(childKinds(client)).toEqual(["user_message", "agent_message", "state_update"]);
    // Announced once: the mirror's own state updates carry no capabilities.
    expect(subagentUpdates(client).filter((u) => u.capabilities !== undefined)).toHaveLength(1);

    push([endedRun(ev)]);
    await settle();
    expect(subagentUpdates(client).at(-1)).toMatchObject({
      capabilities: null,
      state: { state: "idle", stopReason: "end_turn" },
    });
    expect(states(client).at(-1)).toMatchObject({ background: [] });

    // SendMessage resumes the finished agent. Upstream writes ONLY this event
    // for that run — the spawn carrying `resumed`; no task start follows it.
    const childSeen = client.sessionUpdates(CHILD).length;
    push([resumedSpawn(ev)]);
    await settle();
    expect(subagentUpdates(client).at(-1)).toMatchObject({
      sessionId: CHILD,
      capabilities: { cancel: {} },
      state: { state: "running" },
      _meta: { zcode: { taskId: "agent_kid", resumed: true } },
    });
    expect(states(client).at(-1)).toMatchObject({
      background: [{ type: "subagent", sessionId: CHILD }],
    });
    // The announcement is a client's signal to clear the child transcript:
    // the earlier run's rows, which the same mirror kept, follow it whole.
    expect(childKinds(client, childSeen)).toEqual([
      "user_message",
      "agent_message",
      "state_update",
    ]);
    expect(client.sessionUpdates(CHILD).at(-1)?.update).toMatchObject({ state: "running" });

    // The resumed run streams on the same child session.
    v4Deltas([
      streamingRow(3, "msg_a2"),
      { op: "row.delta", rowId: 3, path: "text", append: "second pass" },
    ]);
    await settle();
    expect(client.sessionUpdates(CHILD).at(-1)?.update).toMatchObject({
      sessionUpdate: "agent_message_chunk",
      messageId: "msg_a2",
      content: { type: "text", text: "second pass" },
    });

    // A connection joining during the resumed run reads both runs' rows.
    const joiner = await connectV2(server);
    const response = await joiner.request("session/resume", {
      sessionId: SESSION,
      cwd: process.env.HOME!,
    });
    expect(response.error).toBeUndefined();
    expect(subagentUpdates(joiner).at(-1)).toMatchObject({
      sessionId: CHILD,
      capabilities: { cancel: {} },
      _meta: { zcode: { taskId: "agent_kid", replayed: true } },
    });
    expect(childKinds(joiner)).toEqual([
      "user_message",
      "agent_message",
      "agent_message",
      "state_update",
    ]);

    // It ends a second time.
    push([endedRun(ev)]);
    await settle();
    for (const c of [client, joiner]) {
      expect(subagentUpdates(c).at(-1)).toMatchObject({
        capabilities: null,
        state: { state: "idle", stopReason: "end_turn" },
      });
      expect(states(c).at(-1)).toMatchObject({ background: [] });
    }
  });

  it("keeps a resumed run's mirror past the release it cancels, and takes a released mirror back", async () => {
    const { client, ev, push } = await setup();
    push([firstRun(ev)]);
    await settle();
    v4Snapshot(FIRST_RUN_ROWS);
    await settle();

    vi.useFakeTimers();
    const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);
    push([endedRun(ev)]);
    await advance(50);
    // Resumed inside the release grace (late rows): the pending release is
    // cancelled, so the mirror outlives the deadline that release had.
    push([resumedSpawn(ev)]);
    await advance(50);
    expect(subagentUpdates(client).at(-1)).toMatchObject({
      capabilities: { cancel: {} },
      _meta: { zcode: { resumed: true } },
    });
    await advance(3_500);
    const seen = client.sessionUpdates(CHILD).length;
    v4Deltas([streamingRow(3, "msg_a2")]);
    await advance(50);
    expect(childKinds(client, seen)).toEqual(["agent_message"]);

    // The second end releases the mirror again: while it is released, a
    // frame goes out to nobody.
    push([endedRun(ev)]);
    await advance(50);
    await advance(3_100);
    const released = client.sessionUpdates(CHILD).length;
    v4Deltas([streamingRow(4, "msg_a3")]);
    await advance(50);
    expect(client.sessionUpdates(CHILD).length).toBe(released);

    // Resumed after the release: the mirror is back live, with the rows it
    // kept — the one that arrived while it was released included.
    push([resumedSpawn(ev)]);
    await advance(50);
    expect(subagentUpdates(client).at(-1)).toMatchObject({
      capabilities: { cancel: {} },
      _meta: { zcode: { resumed: true } },
    });
    expect(childKinds(client, released)).toEqual([
      "user_message",
      "agent_message",
      "agent_message",
      "agent_message",
      "state_update",
    ]);
    v4Deltas([streamingRow(5, "msg_a4")]);
    await advance(50);
    expect(client.sessionUpdates(CHILD).at(-1)?.update).toMatchObject({
      sessionUpdate: "agent_message",
      messageId: "msg_a4",
    });
  });

  it("keeps the rows a resumed run writes before its spawn event is worked through, silent until the run is announced", async () => {
    const { client, ev, push } = await setup();
    push([firstRun(ev)]);
    await settle();
    v4Snapshot(FIRST_RUN_ROWS);
    await settle();

    vi.useFakeTimers();
    const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);
    push([endedRun(ev)]);
    await advance(50);
    await advance(3_100);

    // SendMessage resumes the finished agent. The child's topic carries the
    // run at once; the spawn event still has the parent's stream and the
    // listener's own handling to go through — so these frames land on a
    // RELEASED mirror: the message that resumed the agent, the reply it
    // started, and the child's phase.
    const childSeen = client.sessionUpdates(CHILD).length;
    const parentSeen = subagentUpdates(client).length;
    v4Deltas([
      { op: "state.updated", patch: { control: { phase: "running" } } },
      {
        op: "row.appended",
        row: { rowId: 3, kind: "userInput", entityId: "msg_u2", text: "and the tests?" },
      },
      streamingRow(4, "msg_a2"),
      { op: "row.delta", rowId: 4, path: "text", append: "checking" },
    ]);
    await advance(50);
    // Tracked, told to nobody — on the child's session or the parent's.
    expect(client.sessionUpdates(CHILD).length).toBe(childSeen);
    expect(subagentUpdates(client).length).toBe(parentSeen);

    push([resumedSpawn(ev)]);
    await advance(50);
    expect(subagentUpdates(client).at(-1)).toMatchObject({
      capabilities: { cancel: {} },
      _meta: { zcode: { resumed: true } },
    });
    // The announcement clears the child transcript; both runs follow whole,
    // the resumed run's opening rows included.
    expect(childKinds(client, childSeen)).toEqual([
      "user_message",
      "agent_message",
      "user_message",
      "agent_message",
      "state_update",
    ]);
    const replayed = client
      .sessionUpdates(CHILD)
      .slice(childSeen)
      .map((p) => p.update);
    expect(replayed[2]).toMatchObject({
      sessionUpdate: "user_message",
      messageId: "msg_u2",
      content: [{ type: "text", text: "and the tests?" }],
    });
    expect(replayed[3]).toMatchObject({
      sessionUpdate: "agent_message",
      messageId: "msg_a2",
      content: [{ type: "text", text: "checking" }],
    });
    expect(replayed.at(-1)).toMatchObject({ state: "running" });

    // What streams after the announcement is appended, never repeated.
    v4Deltas([{ op: "row.delta", rowId: 4, path: "text", append: " them" }]);
    await advance(50);
    expect(client.sessionUpdates(CHILD).at(-1)?.update).toMatchObject({
      sessionUpdate: "agent_message_chunk",
      messageId: "msg_a2",
      content: { type: "text", text: " them" },
    });
  });

  it("keeps a parked subagent listed and cancellable with the flag on its updates, and ends it only at its real terminal", async () => {
    const { client, calls, ev, push } = await setup();
    push([firstRun(ev)]);
    await settle();
    v4Snapshot([]);
    await settle();
    const childSeen = client.sessionUpdates(CHILD).length;
    const parkedChange = (parked: boolean) =>
      ev("session.updated", {
        taskId: "agent_kid",
        toolName: "Agent",
        taskKind: "subagent",
        childSessionId: CHILD,
        description: "count the entries",
        status: "running",
        parked,
      });

    // The agent's round ended while background work of its own still runs:
    // the task stays `running` — upstream's `parked`.
    push([parkedChange(true)]);
    await settle();
    const parked = subagentUpdates(client).at(-1);
    expect(parked).toMatchObject({
      sessionId: CHILD,
      _meta: { zcode: { taskId: "agent_kid", parked: true } },
    });
    expect(parked?.state).toBeUndefined();
    expect(parked?.capabilities).toBeUndefined();
    expect(states(client).at(-1)).toMatchObject({
      background: [{ type: "subagent", sessionId: CHILD }],
    });

    // A sighting that omits the flag is no news: the agent stays parked.
    const parkedSeen = subagentUpdates(client).length;
    push([
      ev("session.updated", {
        taskId: "agent_kid",
        toolCallId: "call_a",
        taskKind: "subagent",
        childSessionId: CHILD,
        description: "count the entries",
        status: "running",
      }),
    ]);
    await settle();
    expect(subagentUpdates(client).length).toBe(parkedSeen);

    // The child's own phase (its round ended) keeps the flag on its update.
    v4Deltas([{ op: "state.updated", patch: { control: { phase: "idle" } } }]);
    await settle();
    expect(subagentUpdates(client).at(-1)).toMatchObject({
      state: { state: "idle" },
      _meta: { zcode: { taskId: "agent_kid", parked: true } },
    });
    expect(childKinds(client, childSeen)).toEqual(["state_update"]);

    // A message starts its next round: no longer parked, and not ended.
    push([parkedChange(false)]);
    await settle();
    expect(subagentUpdates(client).at(-1)?._meta).toEqual({ zcode: { taskId: "agent_kid" } });
    expect(states(client).at(-1)).toMatchObject({
      background: [{ type: "subagent", sessionId: CHILD }],
    });

    // Parked again, it is still cancelled through its own session.
    push([parkedChange(true)]);
    await settle();
    client.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: CHILD } });
    await vi.waitFor(() =>
      expect(calls.some((c) => c.method === "session/cancelBackgroundTask")).toBe(true),
    );
    expect(calls.find((c) => c.method === "session/cancelBackgroundTask")?.params).toMatchObject({
      sessionId: ZSID,
      taskId: "agent_kid",
    });
    await settle();
    expect(subagentUpdates(client).at(-1)).toMatchObject({
      capabilities: null,
      state: { state: "idle", stopReason: "cancelled" },
    });
    expect(states(client).at(-1)).toMatchObject({ background: [] });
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
      _meta: { zcode: { taskId: "agent_kid", replayed: true } },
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

describe("v2 workflow runs", () => {
  it("names the listener's task on the registration — live and on replay — so a client can map a run id to its tool call", async () => {
    const { server, client, ev, push } = await setup();
    push([
      ev("session.updated", {
        taskId: "run_42",
        toolCallId: "call_wf",
        taskKind: "workflow",
        status: "running",
        description: "nightly build",
      }),
    ]);
    await settle();
    // The registration is the one `tool_call_update` that carries cancel
    // capabilities; its card is whatever the listener tracks the run under
    // (the launch card, or a fresh one for a settings-launched run).
    const registration = (c: TestClient) =>
      c
        .sessionUpdates(SESSION)
        .find(
          (p) =>
            p.update.sessionUpdate === "tool_call_update" &&
            (p.update.capabilities as { cancel?: unknown } | undefined)?.cancel !== undefined,
        );
    const live = registration(client);
    expect(live?.update).toMatchObject({
      status: "in_progress",
      capabilities: { cancel: {} },
      _meta: { zcode: { taskId: "run_42", title: "nightly build" } },
    });
    expect(states(client).at(-1)).toMatchObject({
      background: [{ type: "tool_call", toolCallId: live?.update.toolCallId }],
    });

    // A late joiner's resume announces the same task under the same name.
    const joiner = await connectV2(server);
    const response = await joiner.request("session/resume", {
      sessionId: SESSION,
      cwd: process.env.HOME!,
    });
    expect(response.error).toBeUndefined();
    expect(registration(joiner)?.update).toMatchObject({
      toolCallId: live?.update.toolCallId,
      status: "in_progress",
      capabilities: { cancel: {} },
      _meta: { zcode: { taskId: "run_42", title: "nightly build", replayed: true } },
    });
  });
});

describe("v2 background shell output file", () => {
  // Upstream puts a background shell's output on the wire only with the task's
  // end event; while the shell runs, its output is in the file every task
  // event names, which the bridge reads as the file grows.
  let dir: string;
  let file: string;
  const started = (path: string) => ({
    taskId: "exec_f",
    toolCallId: "call_f",
    taskKind: "bash",
    status: "running",
    description: "dev server",
    outputPath: path,
  });
  const chunksOf = (client: TestClient) =>
    client
      .sessionUpdates(SESSION)
      .filter((p) => p.update.sessionUpdate === "terminal_output_chunk")
      .map((p) => Buffer.from(String(p.update.data), "base64").toString("utf8"));
  const chunkSizes = (client: TestClient) =>
    client
      .sessionUpdates(SESSION)
      .filter((p) => p.update.sessionUpdate === "terminal_output_chunk")
      .map((p) => Buffer.from(String(p.update.data), "base64").length);
  /** The terminal's own frames alone, in order. */
  const terminalFrames = (client: TestClient) =>
    client
      .sessionUpdates(SESSION)
      .map((p) => p.update)
      .filter(
        (u) => u.sessionUpdate === "terminal_update" || u.sessionUpdate === "terminal_output_chunk",
      );
  const terminalKinds = (client: TestClient) => terminalFrames(client).map((u) => u.sessionUpdate);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "v2-shell-output-"));
    file = join(dir, "toolu-stdout.log");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("streams a running shell's output as its file grows, and the exit frame follows the last of it", async () => {
    const { client, ev, push } = await setup();
    push([ev("session.updated", started(file))]);
    await settle();
    expect(chunksOf(client)).toEqual([]);

    appendFileSync(file, "tick 1\n");
    await pollOutputFiles();
    await settle();
    expect(chunksOf(client)).toEqual(["tick 1\n"]);

    // Nothing new, nothing sent.
    await pollOutputFiles();
    expect(chunksOf(client)).toEqual(["tick 1\n"]);

    appendFileSync(file, "tick 2\n");
    await pollOutputFiles();
    await settle();
    expect(chunksOf(client)).toEqual(["tick 1\n", "tick 2\n"]);

    // The end event's tail is the HEAD of the same file: sent again, the
    // client would have the output twice.
    push([
      ev("session.updated", {
        taskId: "exec_f",
        status: "completed",
        outputTail: "tick 1\ntick 2\n",
      }),
    ]);
    await settle();
    expect(chunksOf(client)).toEqual(["tick 1\n", "tick 2\n"]);
    expect(terminalKinds(client)).toEqual([
      "terminal_update",
      "terminal_output_chunk",
      "terminal_output_chunk",
      "terminal_update",
    ]);
    const end = client
      .sessionUpdates(SESSION)
      .filter((p) => p.update.sessionUpdate === "terminal_update")
      .at(-1)?.update;
    expect(end).toMatchObject({ exitStatus: { exitCode: 0 }, capabilities: null });
    expect(states(client).at(-1)).toMatchObject({ background: [] });

    // Past the end, the file is no longer read.
    appendFileSync(file, "late\n");
    await pollOutputFiles();
    expect(chunksOf(client)).toEqual(["tick 1\n", "tick 2\n"]);
  });

  it("delivers a short shell's whole output once when its start and end arrive back to back", async () => {
    const { client, ev, push } = await setup();
    appendFileSync(file, "quick\n");
    push([
      ev("session.updated", started(file)),
      ev("session.updated", { taskId: "exec_f", status: "completed", outputTail: "quick\n" }),
    ]);
    await settle();
    expect(chunksOf(client)).toEqual(["quick\n"]);
    expect(terminalKinds(client)).toEqual([
      "terminal_update",
      "terminal_output_chunk",
      "terminal_update",
    ]);
  });

  it("never cuts a multi-byte character between two reads", async () => {
    const { client, ev, push } = await setup();
    push([ev("session.updated", started(file))]);
    await settle();
    // "中" is E4 B8 AD: two of its bytes now, the third with the next output.
    appendFileSync(file, Buffer.from([0x61, 0xe4, 0xb8]));
    await pollOutputFiles();
    await settle();
    expect(chunksOf(client)).toEqual(["a"]);
    appendFileSync(file, Buffer.from([0xad, 0x62, 0x0a]));
    await pollOutputFiles();
    await settle();
    expect(chunksOf(client)).toEqual(["a", "中b\n"]);
  });

  it("shows only the recent output of a shell first seen with a long log, cut to a line", async () => {
    const { client, ev, push } = await setup();
    const log = Array.from({ length: 12_000 }, (_, i) => `line ${i}\n`).join("");
    appendFileSync(file, log);
    push([ev("session.updated", started(file))]);
    await settle();
    await pollOutputFiles();
    await settle();
    const sent = chunksOf(client).join("");
    expect(Buffer.byteLength(log)).toBeGreaterThan(64 * 1024);
    expect(sent.length).toBeLessThanOrEqual(64 * 1024);
    expect(sent.length).toBeGreaterThan(64 * 1024 - 12);
    expect(sent.startsWith("line ")).toBe(true);
    expect(log.endsWith(sent)).toBe(true);
  });

  it("splits a burst so no single chunk is huge, and still delivers all of it", async () => {
    const { client, ev, push } = await setup();
    appendFileSync(file, "start\n");
    push([ev("session.updated", started(file))]);
    await settle();
    await pollOutputFiles();
    const burst = `${"x".repeat(600 * 1024)}\n`;
    appendFileSync(file, burst);
    await pollOutputFiles();
    await settle();
    expect(Math.max(...chunkSizes(client))).toBe(256 * 1024);
    expect(chunksOf(client).join("")).not.toBe(`start\n${burst}`);
    for (let tick = 0; tick < 4; tick++) await pollOutputFiles();
    await settle();
    expect(chunksOf(client).join("")).toBe(`start\n${burst}`);
  });

  it("falls back to the end event's tail when the output file cannot be read", async () => {
    const { client, ev, push } = await setup();
    push([ev("session.updated", started(join(dir, "missing.log")))]);
    await settle();
    push([ev("session.updated", { taskId: "exec_f", status: "completed", outputTail: "done\n" })]);
    await settle();
    expect(chunksOf(client)).toEqual(["done\n"]);
    expect(terminalKinds(client)).toEqual([
      "terminal_update",
      "terminal_output_chunk",
      "terminal_update",
    ]);
  });

  it("reads a file rewritten in place — shorter than what was read — as new output", async () => {
    const { client, ev, push } = await setup();
    appendFileSync(file, "first run\n");
    push([ev("session.updated", started(file))]);
    await settle();
    await pollOutputFiles();
    writeFileSync(file, "again\n");
    await pollOutputFiles();
    await settle();
    expect(chunksOf(client)).toEqual(["first run\n", "again\n"]);
  });

  it("sends what a cancelled shell wrote before its exit frame", async () => {
    const { server, client, ev, push } = await setup();
    server.terminalSentData.set("call_f", "");
    push([ev("session.updated", started(file))]);
    await settle();
    appendFileSync(file, "before stop\n");
    const ok = await client.request("terminal/cancel", {
      sessionId: SESSION,
      terminalId: "call_f",
    });
    expect(ok.error).toBeUndefined();
    await settle();
    expect(chunksOf(client)).toEqual(["before stop\n"]);
    expect(terminalKinds(client)).toEqual([
      "terminal_update",
      "terminal_output_chunk",
      "terminal_update",
    ]);
    const end = client
      .sessionUpdates(SESSION)
      .filter((p) => p.update.sessionUpdate === "terminal_update")
      .at(-1)?.update;
    expect(end).toMatchObject({
      capabilities: null,
      _meta: { zcode: { status: "cancelled" } },
    });
  });

  it.each([
    ["missing", undefined, "snapshot\n"],
    ["empty", "", "snapshot\n"],
    ["readable", "file bytes\n", "file bytes\n"],
  ] as const)(
    "keeps output before exit when cancel is acknowledged during the final read (%s file)",
    async (_kind, contents, expected) => {
      const { backend, client, ev, push } = await setup();
      const shell = started(file);
      // Only the end names the file, so the periodic poll cannot start the read.
      push([ev("session.updated", { ...shell, outputPath: undefined })]);
      await vi.waitFor(() => expect(terminalKinds(client)).toEqual(["terminal_update"]));
      const terminalId = terminalFrames(client)[0]!.terminalId;
      if (contents !== undefined) writeFileSync(file, contents);

      vi.spyOn(backend, "request").mockImplementationOnce(async (id, method) => {
        expect(method).toBe("session/cancelBackgroundTask");
        push([ev("session.updated", { ...shell, status: "cancelled", outputTail: "snapshot\n" })]);
        // Let the listener's promise chain start the read before Node handles I/O.
        await new Promise<void>((resolve) => process.nextTick(resolve));
        expect(backgroundTasksOf(ZSID)[0]?.tail?.busy).toBeDefined();
        return { id, result: { cancelled: true } };
      });
      const ack = await client.request("terminal/cancel", { sessionId: SESSION, terminalId });
      expect(ack.error).toBeUndefined();
      await vi.waitFor(() => expect(states(client).at(-1)?.background).toEqual([]));
      expect(chunksOf(client)).toEqual([expected]);
      expect(terminalFrames(client)).toMatchObject([
        { sessionUpdate: "terminal_update", terminalId, capabilities: { cancel: {} } },
        { sessionUpdate: "terminal_output_chunk", terminalId },
        {
          sessionUpdate: "terminal_update",
          terminalId,
          exitStatus: expect.any(Object),
          capabilities: null,
          _meta: { zcode: { status: "cancelled" } },
        },
      ]);
    },
  );

  it("does not let late progress overtake the file read started by cancel", async () => {
    const { backend, client, ev, push } = await setup();
    const shell = started(file);
    push([ev("session.updated", shell)]);
    await vi.waitFor(() => expect(terminalKinds(client)).toEqual(["terminal_update"]));
    const terminalId = terminalFrames(client)[0]!.terminalId;
    const task = backgroundTasksOf(ZSID)[0]!;
    let duringDrain = false;
    vi.spyOn(backend, "request").mockImplementationOnce(async (id, method) => {
      expect(method).toBe("session/cancelBackgroundTask");
      writeFileSync(file, "file bytes\n");
      // This time the acknowledgement starts the read before the event arrives.
      process.nextTick(() => {
        duringDrain = Boolean(task.done && task.tail?.busy);
        push([ev("session.updated", { ...shell, outputTail: "stale progress\n" })]);
      });
      return { id, result: { cancelled: true } };
    });
    const ack = await client.request("terminal/cancel", { sessionId: SESSION, terminalId });
    expect(ack.error).toBeUndefined();
    await vi.waitFor(() => expect(states(client).at(-1)?.background).toEqual([]));
    expect(duringDrain).toBe(true);
    expect(chunksOf(client)).toEqual(["file bytes\n"]);
    expect(terminalKinds(client)).toEqual([
      "terminal_update",
      "terminal_output_chunk",
      "terminal_update",
    ]);
  });

  it.each([
    ["cancelled", true, ["ready\n", "done\n"]],
    ["completed", true, ["ready\n", "done\n"]],
    ["cancelled", false, []],
    ["completed", false, ["ready\ndone\n"]],
  ] as const)(
    "ignores a late %s snapshot after exit (readable file: %s)",
    async (status, readable, expected) => {
      const { client, ev, push } = await setup();
      const shell = started(file);
      push([ev("session.updated", shell)]);
      await vi.waitFor(() => expect(terminalFrames(client)[0]?.terminalId).toMatch(/^bg_/));
      const terminalId = terminalFrames(client)[0]!.terminalId;
      if (readable) {
        writeFileSync(file, "ready\n");
        await pollOutputFiles();
        await vi.waitFor(() => expect(chunksOf(client)).toEqual(["ready\n"]));
        appendFileSync(file, "done\n"); // still to drain at exit
      }

      const end = { ...shell, status, outputTail: "ready\ndone\n" };
      if (status === "cancelled") {
        const ack = await client.request("terminal/cancel", { sessionId: SESSION, terminalId });
        expect(ack.error).toBeUndefined();
      } else {
        push([ev("session.updated", end)]);
      }
      await vi.waitFor(() => expect(states(client).at(-1)?.background).toEqual([]));
      const closed = terminalFrames(client);
      expect(closed.at(-1)).toMatchObject({
        terminalId,
        exitStatus: expect.any(Object),
        capabilities: null,
        _meta: { zcode: { status } },
      });
      expect(chunksOf(client)).toEqual(expected);

      // Wait for the next shell's bytes on the same listener, so the late
      // event has gone through the V2 queue before we check for silence.
      push([
        ev("session.updated", readable ? end : { ...end, outputTail: end.outputTail + "late\n" }),
        ev("session.updated", {
          taskId: "exec_other",
          taskKind: "bash",
          status: "running",
          outputTail: "live\n",
        }),
      ]);
      await vi.waitFor(() => expect(chunksOf(client)).toContain("live\n"));
      expect(terminalFrames(client).filter((u) => u.terminalId === terminalId)).toEqual(closed);
      expect(chunksOf(client)).toEqual([...expected, "live\n"]);
      expect(states(client).at(-1)?.background).toEqual([
        { type: "terminal", terminalId: terminalFrames(client).at(-1)?.terminalId },
      ]);
    },
  );

  it("keeps the replayed tail current while no V2 connection holds the session", async () => {
    const { server, client, ev, push } = await setup();
    server.terminalSentData.set("call_f", "");
    server.clients.v2Handles()[0]!.attached.delete(SESSION);
    push([ev("session.updated", started(file))]);
    await settle();
    appendFileSync(file, "written while unattended\n");
    await pollOutputFiles();
    await settle();
    // Nobody holds the session: nothing went out, and nothing was lost either.
    expect(chunksOf(client)).toEqual([]);

    const joiner = await connectV2(server);
    const response = await joiner.request("session/resume", {
      sessionId: SESSION,
      cwd: process.env.HOME!,
    });
    expect(response.error).toBeUndefined();
    const replayed = joiner
      .sessionUpdates(SESSION)
      .find((p) => p.update.sessionUpdate === "terminal_update")?.update;
    expect(replayed).toMatchObject({
      terminalId: "call_f",
      output: { data: "written while unattended\n" },
      capabilities: { cancel: {} },
      _meta: { zcode: { replayed: true } },
    });
  });
});

describe("completeUtf8Prefix", () => {
  it("keeps an unfinished sequence back and passes complete ones through", () => {
    const bytes = (...list: number[]) => Buffer.from(list);
    expect(completeUtf8Prefix(bytes(0x61, 0x62))).toBe(2);
    expect(completeUtf8Prefix(bytes(0xe4, 0xb8, 0xad))).toBe(3); // 中
    expect(completeUtf8Prefix(bytes(0xf0, 0x9f, 0x98, 0x80))).toBe(4); // 😀
    expect(completeUtf8Prefix(bytes(0x61, 0xe4))).toBe(1);
    expect(completeUtf8Prefix(bytes(0x61, 0xe4, 0xb8))).toBe(1);
    expect(completeUtf8Prefix(bytes(0x61, 0xf0, 0x9f, 0x98))).toBe(1);
    // Continuation bytes with no lead in sight are not a sequence to wait for.
    expect(completeUtf8Prefix(bytes(0x80, 0x80))).toBe(2);
    expect(completeUtf8Prefix(Buffer.alloc(0))).toBe(0);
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
