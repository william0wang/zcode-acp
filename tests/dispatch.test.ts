/**
 * dispatch.ts tests — verify the ACP session/update notifications emitted for
 * each InternalEvent kind. Uses a mock AgentContext that records every notify
 * call so we can assert on the exact JSON shape.
 *
 * Focus areas: the Bash terminal 2-notification split (terminal_output +
 * terminal_exit), the non-terminal generic path, and tool_call _meta.
 */

import type * as acp from "@agentclientprotocol/sdk/unstable";
import { afterEach, describe, expect, it, vi } from "vitest";

import { dispatchEvent, resetSandboxEpermHintForTest } from "../src/handlers/dispatch.js";
import { warn } from "../src/utils.js";
import { ZcodeAcpServer } from "../src/server.js";
import { EventTranslator } from "../src/translators/event-translator.js";
import { ProjectionDiffer } from "../src/translators/projection-differ.js";
import type { InternalEvent } from "../src/translators/types.js";

vi.mock("../src/utils.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/utils.js")>();
  return { ...actual, warn: vi.fn() };
});

/** Mock AgentContext that records every notify call. */
function mockContext(): { cx: acp.AgentContext; sent: acp.SessionUpdate[] } {
  const sent: acp.SessionUpdate[] = [];
  const cx = {
    notify(method: string, params: { sessionId: string; update: acp.SessionUpdate }) {
      expect(method).toBe("session/update");
      sent.push(params.update);
      return Promise.resolve();
    },
  } as unknown as acp.AgentContext;
  return { cx, sent };
}

/** Build a server with terminal_output capability toggled. */
function makeServer(terminalOutput: boolean): ZcodeAcpServer {
  const s = new ZcodeAcpServer();
  s.clientCapabilities = { _meta: { terminal_output: terminalOutput } };
  return s;
}

const SID = "sess_test";
const CHUNK = "chunk-1";

describe("dispatchEvent", () => {
  it("Bash progress emits only the delta between cumulative stdout snapshots", async () => {
    // zcode sends stdoutTail as a CUMULATIVE tail snapshot on every progress
    // event. terminal_output.data is append semantics, so the bridge must diff
    // consecutive snapshots and emit only the suffix — otherwise long-running
    // commands show their output N times.
    const { cx, sent } = mockContext();
    const server = makeServer(true);
    const base: Partial<Extract<InternalEvent, { kind: "ToolCallUpdate" }>> = {
      kind: "ToolCallUpdate",
      callId: "c1",
      tool: "Bash",
      status: "in_progress",
    };
    await dispatchEvent(server, cx, SID, { ...base, rawOutput: "line1\n" }, CHUNK);
    await dispatchEvent(server, cx, SID, { ...base, rawOutput: "line1\nline2\n" }, CHUNK);
    await dispatchEvent(server, cx, SID, { ...base, rawOutput: "line1\nline2\nline3\n" }, CHUNK);
    expect(sent).toHaveLength(3);
    expect(sent[0]).toMatchObject({
      _meta: { terminal_output: { terminal_id: "c1", data: "line1\n" } },
    });
    expect(sent[1]).toMatchObject({
      _meta: { terminal_output: { terminal_id: "c1", data: "line2\n" } },
    });
    expect(sent[2]).toMatchObject({
      _meta: { terminal_output: { terminal_id: "c1", data: "line3\n" } },
    });
  });

  it("Bash completed emits 2 notifications: terminal_output delta + terminal_exit", async () => {
    const { cx, sent } = mockContext();
    const server = makeServer(true);
    const ev: InternalEvent = {
      kind: "ToolCallUpdate",
      callId: "c1",
      tool: "Bash",
      status: "completed",
      rawOutput: "done",
      output: "done",
      rawResult: { success: true, content: "done", perf: { exitCode: 0 } },
    };
    await dispatchEvent(server, cx, SID, ev, CHUNK);
    expect(sent).toHaveLength(2);
    // ① terminal_output (pure data)
    expect(sent[0]).toMatchObject({
      _meta: { terminal_output: { terminal_id: "c1", data: "done" } },
    });
    // ② terminal_exit (terminal state) — no rawOutput: the output was already
    //    streamed via terminal_output, and including rawOutput makes Zed render
    //    it a second time (the duplication bug).
    expect(sent[1]).toMatchObject({
      sessionUpdate: "tool_call_update",
      toolCallId: "c1",
      status: "completed",
      content: [{ type: "terminal", terminalId: "c1" }],
      _meta: {
        claudeCode: { toolName: "Bash" },
        terminal_exit: { terminal_id: "c1", exit_code: 0, signal: null },
      },
    });
    expect((sent[1] as { rawOutput?: string }).rawOutput).toBeUndefined();
  });

  it("Bash result after streamed progress skips terminal_output (no replay)", async () => {
    // Progress already streamed the full output; zcode's result re-sends the
    // complete tail. terminal_output must NOT fire again — only terminal_exit.
    const { cx, sent } = mockContext();
    const server = makeServer(true);
    const base: Partial<Extract<InternalEvent, { kind: "ToolCallUpdate" }>> = {
      kind: "ToolCallUpdate",
      callId: "c1",
      tool: "Bash",
    };
    await dispatchEvent(
      server,
      cx,
      SID,
      { ...base, status: "in_progress", rawOutput: "line1\nline2\nline3\n" },
      CHUNK,
    );
    await dispatchEvent(
      server,
      cx,
      SID,
      {
        ...base,
        status: "completed",
        rawOutput: "line1\nline2\nline3\n",
        output: "line1\nline2\nline3\n",
        rawResult: { success: true, content: "line1\nline2\nline3\n", perf: { exitCode: 0 } },
      },
      CHUNK,
    );
    // progress terminal_output (1) + result terminal_exit (1). No second data.
    expect(sent).toHaveLength(2);
    expect(sent[0]).toMatchObject({
      _meta: { terminal_output: { data: "line1\nline2\nline3\n" } },
    });
    expect(sent[1]).toMatchObject({ status: "completed" });
  });

  it("Bash result with no prior progress emits full output once", async () => {
    // Short command: scheduled → result, no progress event. Nothing was streamed
    // yet, so the result must emit terminal_output once so output is visible.
    const { cx, sent } = mockContext();
    const server = makeServer(true);
    const ev: InternalEvent = {
      kind: "ToolCallUpdate",
      callId: "c1",
      tool: "Bash",
      status: "completed",
      rawOutput: "quick result\n",
      output: "quick result\n",
      rawResult: { success: true, content: "quick result\n", perf: { exitCode: 0 } },
    };
    await dispatchEvent(server, cx, SID, ev, CHUNK);
    expect(sent).toHaveLength(2);
    expect(sent[0]).toMatchObject({
      _meta: { terminal_output: { data: "quick result\n" } },
    });
    expect(sent[1]).toMatchObject({ status: "completed" });
  });

  it("TextDeltas with different messageIds keep their own chunk ids", async () => {
    const { cx, sent } = mockContext();
    const server = makeServer(false);
    await dispatchEvent(server, cx, SID, { kind: "TextDelta", text: "a", messageId: "m1" }, CHUNK);
    await dispatchEvent(server, cx, SID, { kind: "TextDelta", text: "b", messageId: "m2" }, CHUNK);
    expect(sent).toHaveLength(2);
    expect(sent[0]).toMatchObject({ sessionUpdate: "agent_message_chunk", messageId: "m1" });
    expect(sent[1]).toMatchObject({ sessionUpdate: "agent_message_chunk", messageId: "m2" });
  });

  it("ConfigChanged (mode) emits config_option_update + current_mode_update", async () => {
    const { cx, sent } = mockContext();
    const server = makeServer(false);
    await dispatchEvent(
      server,
      cx,
      SID,
      {
        kind: "ConfigChanged",
        mode: "plan",
        model: { providerId: "anthropic", modelId: "GLM-5.2" },
      },
      CHUNK,
    );
    expect(sent).toHaveLength(2);
    expect(sent[0]).toMatchObject({
      sessionUpdate: "config_option_update",
      configOptions: [
        { id: "model", currentValue: "anthropic\\GLM-5.2" },
        { id: "mode", currentValue: "plan" },
        // The default thought value is config-derived (per-model
        // reasoning.variants of the enabled provider), so it legitimately
        // varies with the machine the test runs on.
        { id: "thought", currentValue: expect.any(String) },
      ],
    });
    expect(sent[1]).toEqual({
      sessionUpdate: "current_mode_update",
      currentModeId: "plan",
    });
    // Reconciliation mirror: lastMode reflects the advertised value.
    expect(server.lastMode.get(SID)).toBe("plan");
  });
});

/** Mock AgentContext recording the sessionId of every notify call. */
function recordingContext(): {
  cx: acp.AgentContext;
  calls: Array<{ sessionId: string; update: acp.SessionUpdate }>;
} {
  const calls: Array<{ sessionId: string; update: acp.SessionUpdate }> = [];
  const cx = {
    notify(_method: string, params: { sessionId: string; update: acp.SessionUpdate }) {
      calls.push(params);
      return Promise.resolve();
    },
  } as unknown as acp.AgentContext;
  return { cx, calls };
}

/**
 * Cross-alias fan-out (server.sessionAliases): one conversation attached
 * under several ACP ids (a local session/new placeholder AND a remote
 * session/list id) must emit one update PER alias — clients route
 * session/update by payload sessionId, so a single emission under the
 * prompting client's id silently starves every other attached client.
 */
describe("cross-alias fan-out", () => {
  it("dispatchEvent emits once per attached alias", async () => {
    const { cx, calls } = recordingContext();
    const server = makeServer(false);
    server.registerSession("acp_a", "zc_1");
    server.registerSession("acp_b", "zc_1");
    await dispatchEvent(
      server,
      cx,
      "acp_a",
      { kind: "TextDelta", text: "hi" } as InternalEvent,
      CHUNK,
    );
    expect(calls.map((c) => c.sessionId).sort()).toEqual(["acp_a", "acp_b"]);
    for (const c of calls) {
      expect(c.update).toMatchObject({ sessionUpdate: "agent_message_chunk", messageId: CHUNK });
    }
  });
});

/**
 * A mode event publishes both controls for all session aliases whenever the
 * base mode is confirmable. Model and thought changes can arrive while the
 * base mode is unknown.
 */
describe("ConfigChanged mode recovery", () => {
  /** Server whose session/read answers the given settings (empty when omitted). */
  function serverWithRead(settings: Record<string, unknown>): ZcodeAcpServer {
    const s = new ZcodeAcpServer();
    s.registerSession("acp_a", "zc_1");
    s.registerSession("acp_b", "zc_1");
    s.backend = {
      isDead: false,
      request: async (_id: number, method: string) =>
        method === "session/read" ? { result: { settings } } : { result: {} },
    } as unknown as NonNullable<ZcodeAcpServer["backend"]>;
    return s;
  }

  it("a base-only event with unknown Plan state advertises the base to every alias", async () => {
    // The state after every cold recovery: no v3 read carries the Plan flag,
    // so a base-only settings patch must not withhold the display (the 0.95.0
    // regression removed the mode from every loaded session).
    const { cx, calls } = recordingContext();
    const server = serverWithRead({});
    await dispatchEvent(server, cx, "acp_a", { kind: "ConfigChanged", mode: "build" }, CHUNK);
    const modeUpdates = calls.filter((c) => c.update.sessionUpdate === "current_mode_update");
    expect(modeUpdates.map((c) => c.sessionId).sort()).toEqual(["acp_a", "acp_b"]);
    for (const c of modeUpdates) {
      expect(c.update).toEqual({ sessionUpdate: "current_mode_update", currentModeId: "build" });
    }
    // The dropdown agrees with the indicator.
    for (const c of calls.filter((c) => c.update.sessionUpdate === "config_option_update")) {
      const { configOptions } = c.update as {
        configOptions: Array<{ id: string; currentValue?: string }>;
      };
      expect(configOptions.find((o) => o.id === "mode")?.currentValue).toBe("build");
    }
    expect(server.lastMode.get("acp_a")).toBe("build");
    // The Plan switch itself stays unconfirmed — only "plan" needs a confirmation.
    expect(server.planStateOf("zc_1")).toBeUndefined();
  });

  it("a later trusted event (mode + planEnabled) refines the display for every alias consistently", async () => {
    const { cx, calls } = recordingContext();
    const server = serverWithRead({});
    // First: a base-only sync (Plan unknown) already shows build.
    await dispatchEvent(server, cx, "acp_a", { kind: "ConfigChanged", mode: "build" }, CHUNK);
    calls.length = 0;
    // Then: the runtime confirms base build + Plan off (SessionModeChanged).
    await dispatchEvent(
      server,
      cx,
      "acp_a",
      { kind: "ConfigChanged", mode: "build", planEnabled: false },
      CHUNK,
    );
    const modeUpdates = calls.filter((c) => c.update.sessionUpdate === "current_mode_update");
    expect(modeUpdates.map((c) => c.sessionId).sort()).toEqual(["acp_a", "acp_b"]);
    for (const c of modeUpdates) {
      expect(c.update).toEqual({ sessionUpdate: "current_mode_update", currentModeId: "build" });
    }
    expect(server.lastMode.get("acp_a")).toBe("build");
    expect(server.planStateOf("zc_1")).toBe(false);
  });

  it("a confirmed Plan ON over base build displays plan to every alias", async () => {
    const { cx, calls } = recordingContext();
    const server = serverWithRead({});
    await dispatchEvent(
      server,
      cx,
      "acp_a",
      { kind: "ConfigChanged", mode: "build", planEnabled: true },
      CHUNK,
    );
    for (const c of calls.filter((c) => c.update.sessionUpdate === "current_mode_update")) {
      expect(c.update).toEqual({ sessionUpdate: "current_mode_update", currentModeId: "plan" });
    }
    expect(server.lastMode.get("acp_a")).toBe("plan");
  });

  it("model/thought overlays keep their own values while the mode stays withheld", async () => {
    const { cx, sent } = mockContext();
    const server = serverWithRead({});
    await dispatchEvent(
      server,
      cx,
      "acp_a",
      {
        kind: "ConfigChanged",
        model: { providerId: "anthropic", modelId: "GLM-5.2" },
        thought: "high",
      },
      CHUNK,
    );
    const configUpdate = sent.find((u) => u.sessionUpdate === "config_option_update");
    expect(configUpdate).toBeDefined();
    const options = (
      configUpdate as { configOptions: Array<{ id: string; currentValue?: string }> }
    ).configOptions;
    expect(options.find((o) => o.id === "model")?.currentValue).toBe("anthropic\\GLM-5.2");
    expect(options.find((o) => o.id === "thought")?.currentValue).toBe("high");
    expect(options.some((o) => o.id === "mode")).toBe(false);
  });
});

describe("sandbox EPERM observability hint (#127)", () => {
  afterEach(() => {
    resetSandboxEpermHintForTest();
    vi.mocked(warn).mockClear();
  });

  it("warns once for EPERM-class tool output while the backend is sandboxed", async () => {
    const { cx } = mockContext();
    const server = makeServer(false);
    server.backendSandboxed = true;
    const ev: InternalEvent = {
      kind: "ToolCallUpdate",
      callId: "c1",
      tool: "Bash",
      status: "failed",
      output: "script: openpty: Operation not permitted",
    };
    await dispatchEvent(server, cx, SID, ev, CHUNK);
    expect(vi.mocked(warn)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(warn).mock.calls[0]![0]).toContain("sandbox");
    // One-shot: a second EPERM output must not re-warn.
    await dispatchEvent(server, cx, SID, { ...ev, callId: "c2" }, CHUNK);
    expect(vi.mocked(warn)).toHaveBeenCalledTimes(1);
  });
});

describe("ToolCall.name on tool_call updates", () => {
  it("omits a whitespace-only name preserved by the backend until tool failure", async () => {
    const { cx, sent } = mockContext();
    const server = makeServer(false);
    const translator = new EventTranslator();
    translator.translate({
      type: "model.streaming",
      payload: { kind: "tool_call", toolCallId: "blank", toolName: " \t ", input: {} },
    });
    const events = translator.translate({
      type: "tool.updated",
      payload: {
        kind: "error",
        toolCallId: "blank",
        error: { message: "Model returned an invalid tool call: tool name is empty." },
      },
    });
    for (const event of events) await dispatchEvent(server, cx, SID, event, CHUNK);

    expect(sent[0]).toMatchObject({ sessionUpdate: "tool_call", toolCallId: "blank" });
    expect(sent[0]).not.toHaveProperty("name");
    expect(sent[0]).not.toHaveProperty("_meta");
    expect(sent.at(-1)).toMatchObject({ status: "failed" });
    expect(sent.at(-1)).not.toHaveProperty("_meta");
  });

  it("keeps the cached Bash card on the terminal path when follow-up toolName is whitespace", async () => {
    const { cx, sent } = mockContext();
    const server = makeServer(true);
    const translator = new EventTranslator();
    for (const payload of [
      { kind: "scheduled", toolName: "Bash", input: { command: "echo hi" } },
      { kind: "progress", toolName: " \t ", stdoutTail: "hi\n" },
      { kind: "result", toolName: "  ", result: { content: "hi\n", exitCode: 0 }, duration: 5 },
    ]) {
      const events = translator.translate({
        type: "tool.updated",
        payload: { ...payload, toolCallId: "c_ws_bash" },
      });
      for (const event of events) await dispatchEvent(server, cx, SID, event, CHUNK);
    }

    expect(sent[0]).toMatchObject({
      sessionUpdate: "tool_call",
      toolCallId: "c_ws_bash",
      name: "Bash",
      _meta: { claudeCode: { toolName: "Bash" } },
    });
    for (const u of sent) {
      const claudeCode = (u._meta as { claudeCode?: { toolName?: string } } | undefined)
        ?.claudeCode;
      if (claudeCode) expect(claudeCode.toolName).toBe("Bash");
    }
    expect(
      sent.some((u) => Boolean((u._meta as Record<string, unknown> | undefined)?.terminal_exit)),
    ).toBe(true);
    expect(sent.at(-1)).toMatchObject({ toolCallId: "c_ws_bash", status: "completed" });

    // dispatch itself must not echo a blank tool into the legacy meta.
    sent.length = 0;
    await dispatchEvent(
      server,
      cx,
      SID,
      { kind: "ToolCallUpdate", callId: "c_ws_direct", tool: " \t ", status: "completed" },
      CHUNK,
    );
    expect(sent).toHaveLength(1);
    expect(sent[0]).not.toHaveProperty("_meta");
    expect(sent[0]).not.toHaveProperty("name");
  });

  it.each([false, true])(
    "sets a late Bash name once (terminal output: %s)",
    async (terminalOutput) => {
      const { cx, sent } = mockContext();
      const server = makeServer(terminalOutput);
      const translator = new EventTranslator();
      for (const payload of [
        { kind: "started", startedAt: 1 },
        { kind: "progress", toolName: "bash", stdoutTail: "output" },
        { kind: "progress", toolName: "Bash", stdoutTail: "output\nmore" },
        { kind: "result", result: { content: "output\nmore" }, duration: 10 },
      ]) {
        const events = translator.translate({
          type: "tool.updated",
          payload: { ...payload, toolCallId: "c_late" },
        });
        for (const event of events) await dispatchEvent(server, cx, SID, event, CHUNK);
      }

      expect(sent[0]).toMatchObject({ sessionUpdate: "tool_call", toolCallId: "c_late" });
      const named = sent.filter((update) => "name" in update);
      expect(named).toEqual([
        { sessionUpdate: "tool_call_update", toolCallId: "c_late", name: "bash" },
      ]);
      expect(sent.at(-1)).toMatchObject({ toolCallId: "c_late", status: "completed" });
    },
  );

  it("sets standard name for genuine upstream tool names and preserves _meta.claudeCode.toolName", async () => {
    const { cx, sent } = mockContext();
    const server = makeServer(false);
    await dispatchEvent(
      server,
      cx,
      SID,
      {
        kind: "ToolCallNew",
        callId: "c_read",
        tool: "Read",
        acpKind: "read",
        status: "pending",
        title: "Read: /tmp/a.ts",
        input: { file_path: "/tmp/a.ts" },
      },
      CHUNK,
    );
    expect(sent[0]).toMatchObject({
      sessionUpdate: "tool_call",
      toolCallId: "c_read",
      name: "Read",
      _meta: { claudeCode: { toolName: "Read" } },
    });
  });

  it("omits name when ProjectionDiffer sees a snapshot tool part without a string tool name", async () => {
    const { cx, sent } = mockContext();
    const server = makeServer(false);
    const differ = new ProjectionDiffer();
    const events = differ.diff({
      messages: [
        {
          info: { id: "m_snap", role: "assistant" },
          parts: [
            {
              type: "tool",
              callId: "c_snap_noname",
              state: { status: "completed" },
            } as unknown as Record<string, unknown>,
          ],
        },
      ],
    });
    for (const event of events) await dispatchEvent(server, cx, SID, event, CHUNK);

    const cards = sent.filter((u) => u.sessionUpdate === "tool_call");
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({
      sessionUpdate: "tool_call",
      toolCallId: "c_snap_noname",
      title: "other",
      kind: "other",
    });
    expect("name" in cards[0]!).toBe(false);
    expect("_meta" in cards[0]!).toBe(false);
  });
});
