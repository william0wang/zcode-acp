/**
 * PiAgent lifecycle tests over the real SDK router with the fake pi child:
 * the reliability invariants (settle-only-at-agent_settled, flush-before-
 * response, honest failures, child-exit rejection, adapter-side FIFO,
 * cancel) plus the initialize outcomes, the MCP env forwarding and the
 * permission round-trip.
 */

import { readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";

import { describe, expect, it, vi } from "vitest";

import { newSession, prompt, startAdapter, waitForUpdate } from "./pi-adapter-helpers.js";

const textDelta = (delta: string): Record<string, unknown> => ({
  type: "message_update",
  usage: {},
  assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta },
});

const assistantEnd = (
  text: string,
  stopReason: string,
  errorMessage?: string,
): Record<string, unknown> => ({
  type: "message_end",
  message: {
    role: "assistant",
    content: [{ type: "text", text }],
    stopReason,
    ...(errorMessage ? { errorMessage } : {}),
    timestamp: 1,
  },
});

const STREAM_SCRIPT = [
  { type: "agent_start" },
  { type: "message_start", message: { role: "user", content: "hi", timestamp: 1 } },
  {
    type: "message_start",
    message: { role: "assistant", content: [], stopReason: "pending", timestamp: 2 },
  },
  {
    type: "message_update",
    usage: {},
    assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "pondering" },
  },
  textDelta("Hello"),
  textDelta(" world"),
  // Park BEFORE the end of the run so the test can observe an open turn.
  { $waitForFile: "stream-gate" },
  assistantEnd("Hello world", "stop"),
  { type: "agent_end", messages: [], willRetry: false },
  { type: "agent_settled", aborted: false },
];

const RETRY_SCRIPT = [
  { type: "agent_start" },
  textDelta("first try"),
  assistantEnd("first try", "error", "529 overloaded"),
  { type: "agent_end", messages: [], willRetry: true },
  // Parked exactly at agent_end: the turn must still be open here.
  { $waitForFile: "retry-gate" },
  {
    type: "auto_retry_start",
    attempt: 1,
    maxAttempts: 3,
    delayMs: 10,
    errorMessage: "529 overloaded",
  },
  textDelta("recovered"),
  assistantEnd("recovered", "stop"),
  { type: "agent_end", messages: [], willRetry: false },
  { type: "agent_settled", aborted: false },
];

const AUTH_ERROR_SCRIPT = [
  { type: "agent_start" },
  assistantEnd("", "error", "401 unauthorized: api key missing"),
  { type: "agent_end", messages: [], willRetry: false },
  {
    type: "auto_retry_end",
    success: false,
    attempt: 3,
    finalError: "401 unauthorized: api key missing",
  },
  { type: "agent_settled", aborted: false },
];

const PLAIN_ERROR_SCRIPT = [
  { type: "agent_start" },
  assistantEnd("", "error", "provider exploded mid-stream"),
  { type: "agent_end", messages: [], willRetry: false },
  {
    type: "auto_retry_end",
    success: false,
    attempt: 3,
    finalError: "provider exploded mid-stream",
  },
  { type: "agent_settled", aborted: false },
];

const EXIT_SCRIPT = [{ type: "agent_start" }, textDelta("partial"), { $exit: { code: 137 } }];

const GATED_SCRIPT = [
  { type: "agent_start" },
  textDelta("turn text"),
  { $waitForFile: "gate" },
  assistantEnd("turn text", "stop"),
  { type: "agent_end", messages: [], willRetry: false },
  { type: "agent_settled", aborted: false },
];

const ABORT_SCRIPT = [{ type: "agent_start" }, textDelta("working"), { $waitForAbort: true }];

/** A handled extension command's own run; it parks before its end. */
const HANDLED_RUN_SCRIPT = [
  { type: "agent_start" },
  textDelta("reviewing"),
  { $waitForFile: "handled-gate" },
  assistantEnd("reviewing", "stop"),
  { type: "agent_end", messages: [], willRetry: false },
  { type: "agent_settled", aborted: false },
];

/** A dialog of some other extension: no tool call id in its message. */
const NAMELESS_ASK_SCRIPT = [
  { type: "agent_start" },
  { $uiConfirm: { title: "Continue?", message: "Something unrelated to any tool" } },
  { type: "agent_settled", aborted: false },
];

const EXTENSION_ERROR_SCRIPT = [
  { type: "extension_error", extensionPath: "/x/ext.ts", event: "tool_call", error: "boom" },
  { type: "agent_settled", aborted: false },
];

/** Every command the fake pi received, in order (FAKE_PI_COMMAND_LOG). */
function commandsSent(file: string): Array<Record<string, unknown>> {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

const GATE_TOOL_SCRIPT = [
  { type: "agent_start" },
  {
    type: "tool_execution_start",
    toolCallId: "call_gate",
    toolName: "bash",
    args: { command: "echo gated" },
  },
  { $uiConfirm: { title: "Allow bash?", message: "echo gated\n\ntool call: call_gate" } },
  {
    type: "tool_execution_end",
    toolCallId: "call_gate",
    toolName: "bash",
    result: { content: [{ type: "text", text: "gated output" }] },
    isError: false,
  },
  assistantEnd("done", "stop"),
  { type: "agent_end", messages: [], willRetry: false },
  { type: "agent_settled", aborted: false },
];

describe("pi adapter lifecycle", () => {
  it("streams text and thinking deltas and resolves only after agent_settled", async () => {
    const harness = await startAdapter({ script: STREAM_SCRIPT });
    try {
      const sessionId = await newSession(harness);
      // No banner text and no probe output may reach the conversation (the
      // command list is announced apart, after the response).
      expect(harness.conversation()).toHaveLength(0);
      let settled = false;
      const turn = prompt(harness, sessionId, "hi").then((response) => {
        settled = true;
        return response;
      });
      await waitForUpdate(harness, sessionId, "agent_thought_chunk");
      await waitForUpdate(harness, sessionId, "agent_message_chunk");
      const chunks = harness.updates
        .filter((entry) => entry.update.sessionUpdate === "agent_message_chunk")
        .map((entry) => (entry.update.content as { text: string }).text);
      expect(chunks.join("")).toBe("Hello world");
      // The fake pi is parked before agent_end: the turn is still open.
      expect(settled).toBe(false);
      writeFileSync(path.join(harness.workDir, "stream-gate"), "go", "utf8");
      const response = await turn;
      expect(settled).toBe(true);
      expect(response).toEqual({ stopReason: "end_turn" });
      // The first prompt names the session provisionally, before the turn streams.
      expect(harness.conversation(sessionId).map((entry) => entry.update.sessionUpdate)).toEqual([
        "session_info_update",
        "agent_thought_chunk",
        "agent_message_chunk",
        "agent_message_chunk",
      ]);
      expect(harness.conversation(sessionId)[0]?.update).toMatchObject({ title: "hi" });
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("announces the command list through available_commands_update after the response", async () => {
    const harness = await startAdapter({
      // pi leaves an extension command's description empty.
      env: { FAKE_PI_COMMANDS: JSON.stringify([{ name: "nodesc", source: "extension" }]) },
    });
    try {
      const sessionId = await newSession(harness);
      // Three repeats, every one a complete list with a string description
      // (the SDK client silently skips an entry that lacks one).
      await vi.waitFor(() => expect(harness.commandsAnnounced(sessionId)).toHaveLength(3), {
        timeout: 5_000,
      });
      for (const entry of harness.commandsAnnounced()) {
        expect(entry.sessionId).toBe(sessionId);
        expect(entry.update.availableCommands).toEqual([
          { name: "compact", description: "Summarize the conversation to free context" },
          { name: "nodesc", description: "" },
        ]);
      }
      // The list never travels inside a turn's stream.
      expect(harness.conversation(sessionId)).toHaveLength(0);
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("keeps the turn open through agent_end + auto-retry and resolves end_turn", async () => {
    const harness = await startAdapter({ script: RETRY_SCRIPT });
    try {
      const sessionId = await newSession(harness);
      let settled = false;
      const turn = prompt(harness, sessionId, "go").then((response) => {
        settled = true;
        return response;
      });
      await waitForUpdate(harness, sessionId, "agent_message_chunk");
      // The fake pi is parked at agent_end (willRetry: true): the turn is
      // still open — ONLY agent_settled ends it.
      expect(settled).toBe(false);
      writeFileSync(path.join(harness.workDir, "retry-gate"), "go", "utf8");
      await vi.waitFor(
        () =>
          expect(
            harness
              .notifications("warning")
              .some((notice) => String(notice.title).includes("retrying")),
          ).toBe(true),
        { timeout: 10_000 },
      );
      const response = await turn;
      expect(response).toEqual({ stopReason: "end_turn" });
      const texts = harness.updates
        .filter((entry) => entry.update.sessionUpdate === "agent_message_chunk")
        .map((entry) => (entry.update.content as { text: string }).text);
      expect(texts.join("|")).toBe("first try|recovered");
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("rejects an auth-shaped failed run with a visible error notice (-32000)", async () => {
    const harness = await startAdapter({ script: AUTH_ERROR_SCRIPT });
    try {
      const sessionId = await newSession(harness);
      const error = await prompt(harness, sessionId, "go").then(
        () => null,
        (err: { code?: number; data?: unknown }) => err,
      );
      expect(error?.code).toBe(-32000);
      // The one sign-in pi has is a terminal command: the entry names it.
      expect(error?.data).toMatchObject({ authMethods: [{ id: "pi" }] });
      expect(harness.notifications("error")[0]).toMatchObject({ title: "pi failed" });
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("rejects a plain provider failure with -32603, never a clean end_turn", async () => {
    const harness = await startAdapter({ script: PLAIN_ERROR_SCRIPT });
    try {
      const sessionId = await newSession(harness);
      const error = await prompt(harness, sessionId, "go").then(
        () => null,
        (err: { code?: number; message?: string }) => err,
      );
      expect(error?.code).toBe(-32603);
      expect(error?.message).toContain("provider exploded mid-stream");
      expect(harness.notifications("error")).toHaveLength(1);
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("rejects the in-flight prompt at once when the pi child exits mid-turn", async () => {
    const harness = await startAdapter({ script: EXIT_SCRIPT });
    try {
      const sessionId = await newSession(harness);
      const error = await prompt(harness, sessionId, "go").then(
        () => null,
        (err: { code?: number; message?: string }) => err,
      );
      expect(error?.code).toBe(-32603);
      expect(error?.message).toContain("pi exited");
      // A later prompt reports the session as gone instead of hanging.
      const next = await prompt(harness, sessionId, "again").then(
        () => null,
        (err: { code?: number }) => err,
      );
      expect(next?.code).toBe(-32002);
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("queues a prompt arriving mid-turn; each settle resolves exactly one", async () => {
    const harness = await startAdapter({ script: GATED_SCRIPT });
    try {
      const sessionId = await newSession(harness);
      const order: string[] = [];
      const first = prompt(harness, sessionId, "first").then((response) => {
        order.push("first");
        return response;
      });
      await waitForUpdate(harness, sessionId, "agent_message_chunk");
      const second = prompt(harness, sessionId, "second").then((response) => {
        order.push("second");
        return response;
      });
      // While the first runs, the second must stay queued: no second stream.
      expect(
        harness.updates.filter((entry) => entry.update.sessionUpdate === "agent_message_chunk"),
      ).toHaveLength(1);
      // Release the first turn.
      writeFileSync(path.join(harness.workDir, "gate"), "go", "utf8");
      expect(await first).toEqual({ stopReason: "end_turn" });
      expect(order).toEqual(["first"]);
      expect(await second).toEqual({ stopReason: "end_turn" });
      expect(order).toEqual(["first", "second"]);
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("cancel resolves the running turn cancelled and drops the queued one", async () => {
    const harness = await startAdapter({ script: ABORT_SCRIPT });
    try {
      const sessionId = await newSession(harness);
      const running = prompt(harness, sessionId, "long");
      await waitForUpdate(harness, sessionId, "agent_message_chunk");
      const queued = prompt(harness, sessionId, "queued");
      await harness.call.notify("session/cancel", { sessionId });
      // The queued prompt resolves at once; the running one at agent_settled.
      expect(await queued).toEqual({ stopReason: "cancelled" });
      expect(await running).toEqual({ stopReason: "cancelled" });
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("routes the tool gate to session/request_permission and answers the confirm", async () => {
    const harness = await startAdapter({ script: GATE_TOOL_SCRIPT });
    try {
      const sessionId = await newSession(harness);
      const response = await prompt(harness, sessionId, "run it");
      expect(response).toEqual({ stopReason: "end_turn" });
      expect(harness.permissionAsks).toHaveLength(1);
      const ask = harness.permissionAsks[0]!;
      expect(ask.params.sessionId).toBe(sessionId);
      expect(ask.params.toolCall.toolCallId).toMatch(/^pi-ui-/);
      expect(ask.params.toolCall.kind).toBe("execute");
      expect(ask.params.toolCall.rawInput).toMatchObject({ tool: "bash" });
      expect(ask.params.options.map((option) => option.optionId)).toEqual([
        "allow",
        "allow_always",
        "reject",
      ]);
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("answers later confirms itself after 'allow for this session'", async () => {
    const harness = await startAdapter({
      script: GATE_TOOL_SCRIPT,
      permission: () => "allow_always",
    });
    try {
      const sessionId = await newSession(harness);
      await prompt(harness, sessionId, "run");
      expect(harness.permissionAsks).toHaveLength(1);
      // The second turn hits the same gate; the adapter answers it itself.
      await prompt(harness, sessionId, "run again");
      expect(harness.permissionAsks).toHaveLength(1);
    } finally {
      await harness.close();
    }
  }, 60_000);

  it("a cancelled permission ask denies the tool", async () => {
    const harness = await startAdapter({ script: GATE_TOOL_SCRIPT, permission: () => null });
    try {
      const sessionId = await newSession(harness);
      const response = await prompt(harness, sessionId, "run it");
      expect(response).toEqual({ stopReason: "end_turn" });
      expect(harness.permissionAsks).toHaveLength(1);
      // The fake pi reports the denial as a failed tool execution.
      await vi.waitFor(
        () =>
          expect(
            harness.updates.some(
              (entry) =>
                entry.update.sessionUpdate === "tool_call_update" &&
                entry.update.status === "failed",
            ),
          ).toBe(true),
        { timeout: 10_000 },
      );
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("/compact runs pi's compact command and reports the token counts once", async () => {
    // The outcome is the compaction events' notice, never a second one from
    // the command's own answer.
    const harness = await startAdapter();
    try {
      const sessionId = await newSession(harness);
      const response = await prompt(harness, sessionId, "/compact");
      expect(response).toEqual({ stopReason: "end_turn" });
      expect(harness.notifications("info")).toEqual([
        { sessionUpdate: "notice", severity: "info", title: "Compacting context…" },
        expect.objectContaining({
          sessionUpdate: "notice",
          title: "Context compacted",
          description: "tokens 1000 → ~300",
        }),
      ]);
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("/compact hands pi the rest of the line as its instruction", async () => {
    const commandLog = path.join("/tmp", `pi-adapter-cmdlog-${process.pid}-${Date.now()}.jsonl`);
    const harness = await startAdapter({ env: { FAKE_PI_COMMAND_LOG: commandLog } });
    try {
      const sessionId = await newSession(harness);
      expect(await prompt(harness, sessionId, "/compact  keep the setup steps")).toEqual({
        stopReason: "end_turn",
      });
      const sent = commandsSent(commandLog);
      expect(sent.find((command) => command["type"] === "compact")).toMatchObject({
        customInstructions: "keep the setup steps",
      });
      expect(sent.some((command) => command["type"] === "prompt")).toBe(false);
    } finally {
      await harness.close();
      rmSync(commandLog, { force: true });
    }
  }, 30_000);

  it("cancelling /compact answers cancelled — never a failed prompt the client would resend", async () => {
    const harness = await startAdapter({ env: { FAKE_PI_COMPACT_HOLD: "1" } });
    try {
      const sessionId = await newSession(harness);
      const turning = prompt(harness, sessionId, "/compact");
      await waitForUpdate(harness, sessionId, "notice");
      await harness.call.notify("session/cancel", { sessionId });
      expect(await turning).toEqual({ stopReason: "cancelled" });
      expect(harness.notifications("error")).toHaveLength(0);
      expect(harness.notifications("warning")[0]).toMatchObject({
        title: "Compaction cancelled",
      });
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("a failed /compact is one report, and it rejects the prompt", async () => {
    const harness = await startAdapter({ env: { FAKE_PI_COMPACT_FAIL: "1" } });
    try {
      const sessionId = await newSession(harness);
      const error = await prompt(harness, sessionId, "/compact").then(
        () => null,
        (err: { code?: number; message?: string }) => err,
      );
      expect(error?.code).toBe(-32603);
      expect(error?.message).toContain("the model refused");
      expect(harness.notifications("error")).toEqual([
        expect.objectContaining({
          title: "pi failed",
          description: expect.stringContaining("the model refused"),
        }),
      ]);
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("forwards the client's mcpServers through ZCODE_ACP_PI_MCPS (SSE dropped)", async () => {
    const envLog = path.join("/tmp", `pi-adapter-envlog-${process.pid}-${Date.now()}.json`);
    const harness = await startAdapter({ env: { FAKE_PI_ENV_LOG: envLog } });
    try {
      const response = await harness.call.request("session/new", {
        cwd: harness.workDir,
        mcpServers: [
          { name: "ctx", command: "ctxbin", args: ["-y"], env: [{ name: "K", value: "V" }] },
          {
            name: "docs",
            type: "http",
            url: "https://example.com/mcp",
            headers: [{ name: "A", value: "B" }],
          },
          { name: "sse", type: "sse", url: "https://example.com/sse", headers: [] },
        ],
      });
      expect(response).toMatchObject({ sessionId: expect.any(String) });
      let logged: { mcps?: unknown } | undefined;
      await vi.waitFor(
        () => {
          logged = JSON.parse(readFileSync(envLog, "utf8")) as { mcps?: unknown };
          expect(logged.mcps).toBeDefined();
        },
        { timeout: 10_000 },
      );
      const mcps = JSON.parse(String(logged?.mcps)) as Array<Record<string, unknown>>;
      expect(mcps).toHaveLength(2);
      expect(mcps[0]).toMatchObject({
        name: "ctx",
        command: "ctxbin",
        args: ["-y"],
        env: { K: "V" },
      });
      expect(mcps[1]).toMatchObject({
        name: "docs",
        url: "https://example.com/mcp",
        headers: { A: "B" },
      });
    } finally {
      await harness.close();
      rmSync(envLog, { force: true });
    }
  }, 30_000);

  it("never gives a session that declares MCP servers the warm probe child, which registered none", async () => {
    const envLog = path.join("/tmp", `pi-adapter-envlog-${process.pid}-${Date.now()}.json`);
    const commandLog = path.join("/tmp", `pi-adapter-cmdlog-${process.pid}-${Date.now()}.jsonl`);
    const harness = await startAdapter({
      env: { FAKE_PI_ENV_LOG: envLog, FAKE_PI_COMMAND_LOG: commandLog },
    });
    try {
      // The probe child is warm in this process's cwd: exactly where a session could take it.
      const declared = await harness.call.request("session/new", {
        cwd: process.cwd(),
        mcpServers: [{ name: "notes", command: "notes-mcp", args: [], env: [] }],
      });
      expect(declared).toMatchObject({ sessionId: expect.any(String) });
      await vi.waitFor(
        () => {
          expect(JSON.parse(readFileSync(envLog, "utf8")).mcps).toBeDefined();
        },
        { timeout: 10_000 },
      );
      // A fresh child, and the servers reached it.
      expect(JSON.parse(String(JSON.parse(readFileSync(envLog, "utf8")).mcps))).toMatchObject([
        { name: "notes", command: "notes-mcp" },
      ]);
      expect(commandsSent(commandLog).some((command) => command["type"] === "new_session")).toBe(
        false,
      );

      // With nothing to register, the warm child serves the session after all.
      const warm = await harness.call.request("session/new", {
        cwd: process.cwd(),
        mcpServers: [],
      });
      expect(warm).toMatchObject({ sessionId: expect.any(String) });
      await vi.waitFor(
        () =>
          expect(
            commandsSent(commandLog).some((command) => command["type"] === "new_session"),
          ).toBe(true),
        { timeout: 10_000 },
      );
    } finally {
      await harness.close();
      rmSync(envLog, { force: true });
      rmSync(commandLog, { force: true });
    }
  }, 30_000);

  it("hands pi none of the bridge's ZCODE_ACP_* plumbing — the remote token above all", async () => {
    const envLog = path.join("/tmp", `pi-adapter-envlog-${process.pid}-${Date.now()}.json`);
    const harness = await startAdapter({
      env: {
        FAKE_PI_ENV_LOG: envLog,
        ZCODE_ACP_REMOTE_TOKEN: "hub-secret",
        ZCODE_ACP_REMOTE_ORIGIN: "ws://hub",
        ZCODE_ACP_RELAY_HOSTED: "1",
        ZCODE_ACP_DEBUG: "0",
      },
    });
    try {
      await newSession(harness);
      let logged: { mcps?: unknown; bridge?: Record<string, string> } | undefined;
      await vi.waitFor(
        () => {
          logged = JSON.parse(readFileSync(envLog, "utf8"));
          expect(logged?.bridge).toBeDefined();
        },
        { timeout: 10_000 },
      );
      // Only the debug switch survives — it opens a log and secrets nothing —
      // next to the adapter's own plumbing for pi: the MCP list and the file
      // the session's pi mode travels through (a temp path).
      expect(logged?.bridge).toEqual({
        ZCODE_ACP_DEBUG: "0",
        ZCODE_ACP_PI_MODE_FILE: expect.any(String),
      });
      expect(JSON.stringify(logged)).not.toContain("hub-secret");
    } finally {
      await harness.close();
      rmSync(envLog, { force: true });
    }
  }, 30_000);

  it("a load of a live session joins its child: the turn goes on and the branch is replayed", async () => {
    const harness = await startAdapter({ script: GATED_SCRIPT });
    try {
      const sessionId = await newSession(harness);
      let settled = false;
      const turn = prompt(harness, sessionId, "first").then((response) => {
        settled = true;
        return response;
      });
      await waitForUpdate(harness, sessionId, "agent_message_chunk");
      const before = harness.updates.length;
      const loaded = await harness.call.request("session/load", {
        sessionId,
        cwd: harness.workDir,
        mcpServers: [],
      });
      expect(loaded).toMatchObject({ configOptions: expect.any(Array) });
      // What the branch holds so far: the prompt that started the turn.
      const replayed = harness.updates
        .slice(before)
        .filter((entry) => entry.update.sessionUpdate === "user_message_chunk")
        .map((entry) => (entry.update.content as { text: string }).text);
      expect(replayed).toEqual(["first"]);
      // The running turn was neither ended nor stranded by the load.
      expect(settled).toBe(false);
      writeFileSync(path.join(harness.workDir, "gate"), "go", "utf8");
      expect(await turn).toEqual({ stopReason: "end_turn" });
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("session/cancel closes a permission ask nobody answered, and nothing stays stuck behind it", async () => {
    let asks = 0;
    const harness = await startAdapter({
      script: GATE_TOOL_SCRIPT,
      // The first ask is a user who walked away; the next one answers.
      permission: () => (++asks === 1 ? new Promise<null>(() => {}) : "allow"),
    });
    try {
      const sessionId = await newSession(harness);
      const turn = prompt(harness, sessionId, "run it");
      await vi.waitFor(() => expect(harness.permissionAsks).toHaveLength(1));
      await harness.call.notify("session/cancel", { sessionId });
      expect(await turn).toEqual({ stopReason: "cancelled" });
      await vi.waitFor(() => expect(harness.permissionAsks[0]?.cancelled).toBe(true));
      // The next turn runs its gate to the end: the closed ask left no block.
      expect(await prompt(harness, sessionId, "run again")).toEqual({ stopReason: "end_turn" });
      expect(harness.permissionAsks).toHaveLength(2);
      expect(harness.permissionAsks[1]?.cancelled).toBe(false);
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("'allow for this session' on a dialog that names no tool stays a one-off", async () => {
    const harness = await startAdapter({
      script: NAMELESS_ASK_SCRIPT,
      permission: () => "allow_always",
    });
    try {
      const sessionId = await newSession(harness);
      await prompt(harness, sessionId, "one");
      await prompt(harness, sessionId, "two");
      // No tool name resolved, so there is nothing to remember: asked again.
      expect(harness.permissionAsks).toHaveLength(2);
      for (const ask of harness.permissionAsks) {
        expect(ask.params.toolCall.rawInput).toMatchObject({ tool: "other" });
      }
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("a handled extension command that started a run keeps the turn open until the run settles", async () => {
    const harness = await startAdapter({
      script: HANDLED_RUN_SCRIPT,
      env: { FAKE_PI_HANDLED: "run" },
    });
    try {
      const sessionId = await newSession(harness);
      let settled = false;
      const turn = prompt(harness, sessionId, "/review the diff").then((response) => {
        settled = true;
        return response;
      });
      await waitForUpdate(harness, sessionId, "agent_message_chunk");
      // pi answered `handled`, yet its run is still streaming: not the turn's end.
      expect(settled).toBe(false);
      writeFileSync(path.join(harness.workDir, "handled-gate"), "go", "utf8");
      expect(await turn).toEqual({ stopReason: "end_turn" });
      expect(harness.conversation(sessionId).map((entry) => entry.update.sessionUpdate)).toEqual([
        "agent_message_chunk",
      ]);
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("a handled command waiting on a dialog outlives the accept window; its answer ends the turn", async () => {
    let answerDialog: (answer: string | null) => void = () => undefined;
    const harness = await startAdapter({
      env: { FAKE_PI_HANDLED: "dialog" },
      promptAcceptTimeoutMs: 300,
      // The dialog is answered only when the test says so.
      permission: () => new Promise<string | null>((resolve) => (answerDialog = resolve)),
    });
    try {
      const sessionId = await newSession(harness);
      let settled = false;
      const turn = prompt(harness, sessionId, "/review").then((response) => {
        settled = true;
        return response;
      });
      await vi.waitFor(() => expect(harness.permissionAsks).toHaveLength(1));
      expect(harness.permissionAsks[0]?.params.toolCall.rawInput).toMatchObject({
        method: "select",
      });
      // Well past the window a plain prompt would have failed in.
      await new Promise((resolve) => setTimeout(resolve, 900));
      expect(settled).toBe(false);
      answerDialog("choice-0");
      expect(await turn).toEqual({ stopReason: "end_turn" });
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("a cancel while a handled command waits on its dialog ends the prompt cancelled", async () => {
    const harness = await startAdapter({
      env: { FAKE_PI_HANDLED: "dialog" },
      permission: () => new Promise<null>(() => {}),
    });
    try {
      const sessionId = await newSession(harness);
      const turn = prompt(harness, sessionId, "/review");
      await vi.waitFor(() => expect(harness.permissionAsks).toHaveLength(1));
      await harness.call.notify("session/cancel", { sessionId });
      expect(await turn).toEqual({ stopReason: "cancelled" });
      await vi.waitFor(() => expect(harness.permissionAsks[0]?.cancelled).toBe(true));
      expect(harness.notifications("error")).toHaveLength(0);
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("reports an extension's failure instead of a successful empty turn", async () => {
    const harness = await startAdapter({ script: EXTENSION_ERROR_SCRIPT });
    try {
      const sessionId = await newSession(harness);
      expect(await prompt(harness, sessionId, "go")).toEqual({ stopReason: "end_turn" });
      expect(harness.notifications("error")[0]).toMatchObject({
        title: "Extension error",
        description: "/x/ext.ts (tool_call): boom",
      });
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("reports the thinking level pi applied, not the one asked for", async () => {
    const harness = await startAdapter();
    try {
      const sessionId = await newSession(harness);
      const response = (await harness.call.request("session/set_config_option", {
        sessionId,
        configId: "thinking",
        value: "ultra",
      })) as { configOptions: Array<Record<string, unknown>> };
      // pi clamps to the highest level the model has.
      expect(
        response.configOptions.find((option) => option["category"] === "thought_level"),
      ).toMatchObject({ currentValue: "high" });
    } finally {
      await harness.close();
    }
  }, 30_000);
});
