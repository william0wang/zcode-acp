/**
 * `_zcode/pendingBackgroundWork` extension tests (Proposal 0003).
 *
 * Drives the handler with a fake server mirroring the session registry maps
 * and a REAL BackgroundTaskListener fed synthetic zcode events — same shape
 * as background-tasks.test.ts. Covers: unknown-session error, the never-idle
 * unknown answers (placeholder, missing listener, mid-flight attach), the
 * known answer while subagent work is outstanding, the delivery window
 * (card-terminal until the notification turn finished), and the bg-card
 * `_meta.backgroundTask` classification fields (toolName/description).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BackgroundTaskListener } from "../src/handlers/background-tasks.js";
import { pendingBackgroundWork } from "../src/handlers/pending-work.js";
import type { ZcodeAcpServer } from "../src/server.js";
import type { ZcodeEvent } from "../src/backend/types.js";

beforeEach(() => {
  vi.stubEnv("ZCODE_ACP_LANG", "en");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

/**
 * Fake server: the registry maps the handler and the listener's coverage
 * witness read, plus the notification surfaces handleEvent touches. The
 * listener under test is created against THIS object so the witness rule
 * (backgroundListeners / notifyTurnActiveSince / foreignActiveTurns) runs
 * for real.
 */
function makeServer(): {
  server: ZcodeAcpServer;
  backgroundListeners: Map<string, BackgroundTaskListener>;
  notifyTurnActiveSince: Map<string, number>;
  foreignActiveTurns: Map<string, string>;
  pendingSessions: Map<string, unknown>;
  sessionMap: Map<string, string>;
  sent: Array<Record<string, unknown>>;
} {
  const backgroundListeners = new Map<string, BackgroundTaskListener>();
  const notifyTurnActiveSince = new Map<string, number>();
  const foreignActiveTurns = new Map<string, string>();
  const pendingSessions = new Map<string, unknown>();
  const sessionMap = new Map<string, string>([["acp_test", "sess_test"]]);
  const sent: Array<Record<string, unknown>> = [];
  const server = {
    backgroundListeners,
    backgroundListenerBackend: new Map<string, unknown>(),
    notifyTurnActiveSince,
    foreignActiveTurns,
    pendingSessions,
    sessionMap,
    acpSidByZcodeSid: new Map<string, string>([["sess_test", "acp_test"]]),
    pendingTurns: new Map<number, { zcodeSid: string }>(),
    terminalSentData: new Map<string, string>(),
    sessionPlanState: new Map<string, { plan: boolean; generation: number }>(),
    dispatchedToolCalls: new Map<string, string>(),
    workflowRunNames: new Map<string, string>(),
    differs: null,
    clients: {
      size: 0,
      broadcast: () => ({ notify: async () => undefined }),
    },
    sessionAliases: (acpSid: string) => [acpSid],
    resolveSid: (acpSid: string) => sessionMap.get(acpSid),
    resolveAcpSid: (sid: string) => server.acpSidByZcodeSid.get(sid),
    notePlanState: () => undefined,
    noteBaseMode: () => undefined,
    sessionPlanMode: () => undefined,
    steerEchoExclusions: () => new Set<unknown>(),
    async notifyByZcodeSid(_zcodeSid: string, update: Record<string, unknown>): Promise<boolean> {
      sent.push(update);
      return true;
    },
  };
  return {
    server: server as unknown as ZcodeAcpServer,
    backgroundListeners,
    notifyTurnActiveSince,
    foreignActiveTurns,
    pendingSessions,
    sessionMap,
    sent,
  };
}

function zcodeEvent(
  type: string,
  payload: Record<string, unknown>,
  extra: Partial<ZcodeEvent> = {},
): ZcodeEvent {
  return {
    sessionId: "sess_test",
    seq: 0,
    type: type as ZcodeEvent["type"],
    payload,
    ...extra,
  };
}

/** Flush the listener's fire-and-forget onTaskStatus chain. */
const flushAsync = (): Promise<void> => new Promise<void>((r) => setImmediate(r));

describe("pendingBackgroundWork handler", () => {
  it("errors on an unknown session — a missing mapping must not read as idle", async () => {
    const { server } = makeServer();
    await expect(pendingBackgroundWork(server, { sessionId: "acp_nope" })).rejects.toThrow(
      /unknown session/,
    );
  });

  it("answers unknown for a registered-but-unmaterialized placeholder", async () => {
    const { server, pendingSessions } = makeServer();
    pendingSessions.set("acp_lazy", { cwd: "/tmp" });
    const result = await pendingBackgroundWork(server, { sessionId: "acp_lazy" });
    expect(result.state).toBe("unknown");
    expect(result.subagentsOutstanding).toBe(false);
    expect(result.count).toBe(0);
    expect(result.callIds).toEqual([]);
  });

  it("answers unknown for a known session with NO listener — empty cache is not idle", async () => {
    const { server } = makeServer();
    const result = await pendingBackgroundWork(server, { sessionId: "acp_test" });
    expect(result.state).toBe("unknown");
    expect(result.subagentsOutstanding).toBe(false);
    expect(result.count).toBe(0);
  });

  it("answers known + outstanding while a subagent card runs", async () => {
    const { server, backgroundListeners } = makeServer();
    // The caller passes the POSITIVE witness (ocr round 1): the backend saw
    // no event for this session before the listener attached.
    const listener = new BackgroundTaskListener(server, "sess_test", true);
    backgroundListeners.set("sess_test", listener);
    listener.handleEvent(
      zcodeEvent("session.updated", {
        taskId: "task_1",
        taskKind: "subagent",
        status: "running",
        toolName: "Agent",
        description: "research the API",
        startedAt: "2026-12-07T10:00:00Z",
      }),
    );
    await flushAsync();
    const result = await pendingBackgroundWork(server, { sessionId: "acp_test" });
    expect(result.state).toBe("known");
    expect(result.subagentsOutstanding).toBe(true);
    expect(result.count).toBe(1);
    expect(result.callIds).toHaveLength(1);
    expect(result.callIds[0]).toMatch(/^bg_/);
    expect(result.tasks[0]).toMatchObject({
      toolName: "Agent",
      title: "research the API",
      startedAt: "2026-12-07T10:00:00Z",
    });
    // callIds and tasks address the SAME card.
    expect(result.tasks[0]!.callId).toBe(result.callIds[0]);
  });

  it("outstanding spans card-terminal until the completion notification turn finished", async () => {
    const { server, backgroundListeners } = makeServer();
    const listener = new BackgroundTaskListener(server, "sess_test", true);
    backgroundListeners.set("sess_test", listener);
    listener.handleEvent(
      zcodeEvent("session.updated", {
        taskId: "task_1",
        taskKind: "subagent",
        status: "running",
        description: "research",
      }),
    );
    await flushAsync();
    // The card goes terminal — but the result still has to be delivered.
    listener.handleEvent(
      zcodeEvent("session.updated", {
        taskId: "task_1",
        taskKind: "subagent",
        status: "completed",
      }),
    );
    await flushAsync();
    // A decision-time query in the PRE-TURN gap (card terminal, completion
    // turn not scheduled yet) must already read busy.
    let gapResult = await pendingBackgroundWork(server, { sessionId: "acp_test" });
    expect(gapResult.subagentsOutstanding).toBe(true);
    expect(gapResult.count).toBe(0);
    // The backend's completion notification turn starts (no held prompt →
    // the listener's own forwarding arms).
    listener.handleEvent(
      zcodeEvent("turn.started", { inputSource: "background_task" }, { turnId: "turn_n1" }),
    );
    let result = await pendingBackgroundWork(server, { sessionId: "acp_test" });
    expect(result.state).toBe("known");
    expect(result.subagentsOutstanding).toBe(true); // decision-time query reads busy
    expect(result.count).toBe(0); // no card-level work left
    // The notification turn completes → the result was delivered.
    listener.handleEvent(zcodeEvent("turn.completed", {}, { turnId: "turn_n1" }));
    await flushAsync();
    result = await pendingBackgroundWork(server, { sessionId: "acp_test" });
    expect(result.subagentsOutstanding).toBe(false);
    expect(result.count).toBe(0);
  });

  it("bash background tasks never read as subagent work", async () => {
    const { server, backgroundListeners } = makeServer();
    const listener = new BackgroundTaskListener(server, "sess_test", true);
    backgroundListeners.set("sess_test", listener);
    listener.handleEvent(
      zcodeEvent("session.updated", {
        taskId: "task_bash",
        taskKind: "bash",
        status: "running",
        description: "long build",
      }),
    );
    await flushAsync();
    const result = await pendingBackgroundWork(server, { sessionId: "acp_test" });
    expect(result.state).toBe("known");
    expect(result.subagentsOutstanding).toBe(false);
    expect(result.count).toBe(0);
  });

  it("answers unknown when the registration witness says events routed before attach", async () => {
    const { server, backgroundListeners } = makeServer();
    // A mid-flight attach/resume: the caller computed coverageKnown=false
    // from the backend's positive event witness (events routed — and were
    // possibly dropped — before this listener attached). Absence of map
    // entries must NOT read as coverage (ocr round 1).
    const listener = new BackgroundTaskListener(server, "sess_test", false);
    backgroundListeners.set("sess_test", listener);
    const result = await pendingBackgroundWork(server, { sessionId: "acp_test" });
    expect(result.state).toBe("unknown");
  });

  it("coverage is invalidated when the bridge itself observes a dropped terminal", async () => {
    const { server, backgroundListeners } = makeServer();
    const listener = new BackgroundTaskListener(server, "sess_test", true);
    backgroundListeners.set("sess_test", listener);
    listener.handleEvent(
      zcodeEvent("session.updated", {
        taskId: "task_gap",
        taskKind: "subagent",
        status: "running",
      }),
    );
    await flushAsync();
    expect((await pendingBackgroundWork(server, { sessionId: "acp_test" })).state).toBe("known");
    // The roster backstop infers a terminal the event stream never delivered
    // — an observed event gap: coverage flips unknown permanently.
    expect(listener.markOutstandingSubagentsTerminal()).toBe(1);
    const result = await pendingBackgroundWork(server, { sessionId: "acp_test" });
    expect(result.state).toBe("unknown");
    expect(result.subagentsOutstanding).toBe(false);
  });

  it("stays busy while a fire-and-forget text forward is still queued (delivery tail)", async () => {
    const { server, backgroundListeners } = makeServer();
    const listener = new BackgroundTaskListener(server, "sess_test", true);
    backgroundListeners.set("sess_test", listener);
    // Deferred send: notifyByZcodeSid resolves only when the test releases it
    // (the shape of a send queued behind a replay batch).
    let release!: (v: boolean) => void;
    const gate = new Promise<boolean>((r) => (release = r));
    (server as unknown as { notifyByZcodeSid: unknown }).notifyByZcodeSid = async () => gate;

    listener.handleEvent(
      zcodeEvent("session.updated", {
        taskId: "task_tail",
        taskKind: "subagent",
        status: "running",
      }),
    );
    await flushAsync();
    listener.handleEvent(
      zcodeEvent("session.updated", {
        taskId: "task_tail",
        taskKind: "subagent",
        status: "completed",
      }),
    );
    await flushAsync();
    // Notification turn runs with text, then completes.
    listener.handleEvent(
      zcodeEvent("turn.started", { inputSource: "background_task" }, { turnId: "turn_t" }),
    );
    listener.handleEvent(
      zcodeEvent("model.streaming", { kind: "text_delta", delta: "result" }, { turnId: "turn_t" }),
    );
    await flushAsync(); // forwardText started; its send is parked on the gate
    listener.handleEvent(zcodeEvent("turn.completed", {}, { turnId: "turn_t" }));
    await flushAsync();
    // The terminal event cleared the counters, but the text chunk has not
    // landed on the client yet — a decision-time query must read busy.
    let result = await pendingBackgroundWork(server, { sessionId: "acp_test" });
    expect(result.subagentsOutstanding).toBe(true);
    // The send lands → idle.
    release(true);
    await flushAsync();
    result = await pendingBackgroundWork(server, { sessionId: "acp_test" });
    expect(result.subagentsOutstanding).toBe(false);
  });

  it("resolves through the caller's own session alias only (no cross-session leakage)", async () => {
    const { server, backgroundListeners } = makeServer();
    const listener = new BackgroundTaskListener(server, "sess_test");
    backgroundListeners.set("sess_test", listener);
    // A second alias resolving to a DIFFERENT backend session reads its own
    // (missing) listener — never sess_test's tasks.
    (server as unknown as { sessionMap: Map<string, string> }).sessionMap.set(
      "acp_other",
      "sess_other",
    );
    const result = await pendingBackgroundWork(server, { sessionId: "acp_other" });
    expect(result.state).toBe("unknown");
    expect(result.tasks).toEqual([]);
  });
});

describe("bg card _meta.backgroundTask classification fields (Proposal 0003 §4)", () => {
  it("fresh bg card carries toolName + description; updates keep them", async () => {
    const { server, backgroundListeners, sent } = makeServer();
    const listener = new BackgroundTaskListener(server, "sess_test");
    backgroundListeners.set("sess_test", listener);
    listener.handleEvent(
      zcodeEvent("session.updated", {
        taskId: "task_2",
        taskKind: "subagent",
        status: "running",
        toolName: "Task",
        description: "write the report",
      }),
    );
    await flushAsync();
    const card = sent.find((u) => u["sessionUpdate"] === "tool_call");
    expect(card).toBeTruthy();
    const meta = (card!["_meta"] as { backgroundTask?: Record<string, unknown> }).backgroundTask;
    expect(meta).toMatchObject({
      taskId: "task_2",
      toolName: "Task",
      description: "write the report",
    });
    // A later STATUS CHANGE carries the classification fields too (same-status
    // updates are deduped for bg_* cards, so the transition goes terminal).
    listener.handleEvent(
      zcodeEvent("session.updated", {
        taskId: "task_2",
        taskKind: "subagent",
        status: "completed",
      }),
    );
    await flushAsync();
    const update = sent.filter((u) => u["sessionUpdate"] === "tool_call_update").pop();
    const updateMeta = (update!["_meta"] as { backgroundTask?: Record<string, unknown> })
      .backgroundTask;
    expect(updateMeta).toMatchObject({
      taskId: "task_2",
      toolName: "Task",
      description: "write the report",
    });
    // Result text is deliberately NOT mirrored onto the card.
    expect(JSON.stringify(sent)).not.toContain("resultText");
  });
});
