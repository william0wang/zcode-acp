/**
 * pi adapter session bookkeeping over the fake pi child: streaming tool calls
 * (bash output), edit diffs, session_info / thinking / compaction mapping,
 * the session files as pi writes them (none before the first message, a
 * custom dir flat), load replay from the whole branch, resume, clone, title,
 * list paging, delete (trash preferred), and the session store's layout rules.
 */

import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  encodedCwdDir,
  findSessionRow,
  listSessions,
  sessionLocations,
} from "../src/engines/pi/sessions.js";
import {
  newSession,
  prompt,
  startAdapter,
  waitForUpdate,
  type AdapterHarness,
} from "./pi-adapter-helpers.js";

const toolcallStart = (id: string, toolName: string): Record<string, unknown> => ({
  type: "message_update",
  usage: {},
  assistantMessageEvent: { type: "toolcall_start", contentIndex: 0, id, toolName },
});

const toolcallEnd = (
  id: string,
  toolName: string,
  args: Record<string, unknown>,
): Record<string, unknown> => ({
  type: "message_update",
  usage: {},
  assistantMessageEvent: {
    type: "toolcall_end",
    contentIndex: 0,
    toolCall: { type: "toolCall", id, name: toolName, arguments: args },
  },
});

const assistantEnd = (text: string): Record<string, unknown> => ({
  type: "message_end",
  message: {
    role: "assistant",
    content: [{ type: "text", text }],
    stopReason: "stop",
    timestamp: 1,
  },
});

const agentSettled = { type: "agent_settled", aborted: false };

const textDelta = (delta: string): Record<string, unknown> => ({
  type: "message_update",
  usage: {},
  assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta },
});

/** One plain answer; the fake ends the run itself. */
const oneTurn = (answer: string): Array<Record<string, unknown>> => [
  { type: "agent_start" },
  textDelta(answer),
  assistantEnd(answer),
  { type: "agent_end", messages: [], willRetry: false },
];

/** A turn that parks until the test lifts its gate. */
const GATED_SCRIPT = [
  { type: "agent_start" },
  textDelta("working"),
  { $waitForFile: "gate" },
  assistantEnd("done"),
  { type: "agent_end", messages: [], willRetry: false },
];

const BASH_SCRIPT = [
  { type: "agent_start" },
  toolcallStart("call_bash", "bash"),
  {
    type: "message_update",
    usage: {},
    assistantMessageEvent: { type: "toolcall_delta", contentIndex: 0, delta: '{"comm' },
  },
  toolcallEnd("call_bash", "bash", { command: "echo hi" }),
  {
    type: "tool_execution_start",
    toolCallId: "call_bash",
    toolName: "bash",
    args: { command: "echo hi" },
  },
  {
    type: "tool_execution_update",
    toolCallId: "call_bash",
    toolName: "bash",
    args: {},
    partialResult: { content: [{ type: "text", text: "hi\n" }] },
  },
  {
    type: "tool_execution_end",
    toolCallId: "call_bash",
    toolName: "bash",
    result: { content: [{ type: "text", text: "hi\n" }] },
    isError: false,
  },
  assistantEnd("ran"),
  { type: "agent_end", messages: [], willRetry: false },
  agentSettled,
];

const EDIT_SCRIPT = [
  { type: "agent_start" },
  toolcallStart("call_edit", "edit"),
  toolcallEnd("call_edit", "edit", { path: "note.txt" }),
  {
    type: "tool_execution_start",
    toolCallId: "call_edit",
    toolName: "edit",
    args: { path: "note.txt" },
  },
  // Parked after the start: the test releases only once the adapter has
  // snapshotted the OLD content (the in_progress update follows the read).
  { $waitForFile: "edit-gate" },
  { $writeFile: { path: "note.txt", content: "new content\n" } },
  {
    type: "tool_execution_end",
    toolCallId: "call_edit",
    toolName: "edit",
    result: { content: [{ type: "text", text: "Edited note.txt" }] },
    isError: false,
  },
  assistantEnd("edited"),
  { type: "agent_end", messages: [], willRetry: false },
  agentSettled,
];

const INFO_SCRIPT = [
  { type: "session_info_changed", name: "My new title" },
  // pi lets an empty name clear the title.
  { type: "session_info_changed", name: "" },
  { type: "thinking_level_changed", level: "high" },
  { type: "compaction_start", reason: "threshold" },
  {
    type: "compaction_end",
    reason: "threshold",
    result: { summary: "s", tokensBefore: 900, estimatedTokensAfter: 200 },
    aborted: false,
    willRetry: false,
  },
  {
    type: "auto_retry_start",
    attempt: 2,
    maxAttempts: 3,
    delayMs: 10,
    errorMessage: "529 overloaded",
  },
  agentSettled,
];

/** The session file of a pi session by id (the harness uses a CUSTOM dir, which pi keeps flat). */
async function sessionFileOf(harness: AdapterHarness, sessionId: string): Promise<string> {
  let file: string | undefined;
  await vi.waitFor(
    () => {
      file = readdirSync(harness.sessionDir).find((name) => name.endsWith(`_${sessionId}.jsonl`));
      expect(file).toBeTruthy();
    },
    { timeout: 10_000 },
  );
  return path.join(harness.sessionDir, file!);
}

/** The commands the fake pi received, in order (FAKE_PI_COMMAND_LOG). */
function commandsSent(file: string): Array<Record<string, unknown>> {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

/** Texts of one update kind among the harness's updates. */
function textsOf(
  updates: Array<{ update: Record<string, unknown> }>,
  kind: string,
): Array<unknown> {
  return updates
    .filter((entry) => entry.update.sessionUpdate === kind)
    .map((entry) => (entry.update.content as { text: unknown }).text);
}

describe("pi adapter sessions and tool mapping", () => {
  it("streams a bash tool call: pending → in_progress with output → completed", async () => {
    const harness = await startAdapter({ script: BASH_SCRIPT });
    try {
      const sessionId = await newSession(harness);
      const response = await prompt(harness, sessionId, "run bash");
      expect(response).toEqual({ stopReason: "end_turn" });
      const calls = harness.updates.filter((entry) => entry.update.sessionUpdate === "tool_call");
      expect(calls[0]?.update).toMatchObject({
        toolCallId: "call_bash",
        title: "bash",
        name: "bash",
        status: "pending",
      });
      const updates = harness.updates.filter(
        (entry) => entry.update.sessionUpdate === "tool_call_update",
      );
      // First the streamed-args refresh (rawInput once complete), then the
      // execution lifecycle.
      expect(updates[0]?.update).toMatchObject({
        toolCallId: "call_bash",
        title: "echo hi",
        rawInput: { command: "echo hi" },
      });
      expect(updates[1]?.update).toMatchObject({
        toolCallId: "call_bash",
        kind: "execute",
        status: "in_progress",
        title: "echo hi",
        rawInput: { command: "echo hi" },
      });
      expect(updates[2]?.update).toMatchObject({
        status: "in_progress",
        content: [{ type: "content", content: { type: "text", text: "hi\n" } }],
      });
      expect(updates[3]?.update).toMatchObject({
        status: "completed",
        rawOutput: { content: [{ type: "text", text: "hi\n" }] },
      });
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("builds a real diff for an edit from the pre-edit snapshot", async () => {
    const harness = await startAdapter({ script: EDIT_SCRIPT });
    try {
      // The file exists with OLD content before the tool runs.
      writeFileSync(path.join(harness.workDir, "note.txt"), "old content\n", "utf8");
      const sessionId = await newSession(harness);
      const turn = prompt(harness, sessionId, "edit it");
      await vi.waitFor(() => expect(harness.updateKinds(sessionId)).toContain("tool_call_update"), {
        timeout: 10_000,
      });
      const updates = () =>
        harness.updates.filter((entry) => entry.update.sessionUpdate === "tool_call_update");
      // The streamed-args refresh carries the final title + rawInput (the
      // title is the resolved absolute path, as ACP locations want).
      expect(updates()[0]?.update).toMatchObject({
        title: path.join(harness.workDir, "note.txt"),
        rawInput: { path: "note.txt" },
      });
      const start = updates().find((entry) => entry.update.status === "in_progress");
      expect(start?.update).toMatchObject({
        kind: "edit",
        status: "in_progress",
        locations: [{ path: path.join(harness.workDir, "note.txt") }],
      });
      // The snapshot read is done (the in_progress update follows it): let the tool write.
      writeFileSync(path.join(harness.workDir, "edit-gate"), "go", "utf8");
      expect(await turn).toEqual({ stopReason: "end_turn" });
      const end = updates().find((entry) => entry.update.status === "completed");
      expect(end?.update).toMatchObject({ status: "completed" });
      const diff = (end?.update.content as Array<Record<string, unknown>>)[0];
      expect(diff).toEqual({
        type: "diff",
        path: path.join(harness.workDir, "note.txt"),
        oldText: "old content\n",
        newText: "new content\n",
      });
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("maps session_info / thinking level / compaction / retry events", async () => {
    const harness = await startAdapter({ script: INFO_SCRIPT });
    try {
      const sessionId = await newSession(harness);
      await prompt(harness, sessionId, "meta");
      // The prompt's provisional title came first, then pi's own rename; a
      // cleared name is forwarded as no title.
      const titles = harness.updates
        .filter((entry) => entry.update.sessionUpdate === "session_info_update")
        .map((entry) => entry.update.title);
      expect(titles).toEqual(["meta", "My new title", null]);
      const options = harness.updates.find(
        (entry) => entry.update.sessionUpdate === "config_option_update",
      );
      const thinking = (options?.update.configOptions as Array<Record<string, unknown>>).find(
        (option) => option.id === "thinking",
      );
      expect(thinking).toMatchObject({ currentValue: "high" });
      expect(harness.notifications("info").some((n) => n.title === "Compacting context…")).toBe(
        true,
      );
      expect(harness.notifications("info").some((n) => n.title === "Context compacted")).toBe(true);
      expect(
        harness.notifications("warning").some((n) => String(n.title).includes("retrying")),
      ).toBe(true);
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("session/load replays user, assistant, and tool calls WITH their arguments", async () => {
    const harness = await startAdapter({ script: BASH_SCRIPT });
    try {
      const sessionId = await newSession(harness);
      await prompt(harness, sessionId, "run bash");
      const before = harness.updates.length;
      const response = await harness.call.request("session/load", {
        sessionId,
        cwd: harness.workDir,
        mcpServers: [],
      });
      expect(response).toMatchObject({ configOptions: expect.any(Array) });
      const replay = harness.updates.slice(before);
      const kinds = replay.map((entry) => entry.update.sessionUpdate);
      expect(kinds).toContain("user_message_chunk");
      expect(kinds).toContain("agent_message_chunk");
      const call = replay.find((entry) => entry.update.sessionUpdate === "tool_call");
      expect(call?.update).toMatchObject({
        toolCallId: "call_bash",
        name: "bash",
        status: "completed",
        rawInput: { command: "echo hi" }, // pi-acp #185 lost the arguments
      });
      const result = replay.filter((entry) => entry.update.sessionUpdate === "tool_call_update")[0];
      expect(result?.update).toMatchObject({ status: "completed" });
      expect(result?.update.content).toEqual([
        { type: "content", content: { type: "text", text: "hi\n" } },
      ]);
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("session/load replays the whole branch — what pi's working context dropped at a compaction too", async () => {
    const harness = await startAdapter({ script: oneTurn("an answer") });
    try {
      const sessionId = await newSession(harness);
      await prompt(harness, sessionId, "before the compaction");
      await prompt(harness, sessionId, "/compact");
      await prompt(harness, sessionId, "after the compaction");
      const before = harness.updates.length;
      await harness.call.request("session/load", {
        sessionId,
        cwd: harness.workDir,
        mcpServers: [],
      });
      // `get_messages` holds only what follows the last compaction; the
      // branch from `get_entries` holds the conversation.
      expect(textsOf(harness.updates.slice(before), "user_message_chunk")).toEqual([
        "before the compaction",
        "after the compaction",
      ]);
      expect(textsOf(harness.updates.slice(before), "agent_message_chunk")).toEqual([
        "an answer",
        "an answer",
      ]);
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("a new session has no file until its first message: pi writes none, and the adapter creates none", async () => {
    const harness = await startAdapter({ script: oneTurn("an answer") });
    try {
      const sessionId = await newSession(harness);
      // pi opens its file with "wx" at the first message: one made here would break it.
      expect(readdirSync(harness.sessionDir)).toEqual([]);
      const empty = (await harness.call.request("session/list", {
        cwd: harness.workDir,
      })) as { sessions: unknown[] };
      expect(empty.sessions).toEqual([]);

      // The live child is the truth meanwhile: a resume joins it without a file.
      const resumed = await harness.call.request("session/resume", {
        sessionId,
        cwd: harness.workDir,
        mcpServers: [],
      });
      expect(resumed).toMatchObject({ configOptions: expect.any(Array) });

      await prompt(harness, sessionId, "the first message");
      expect(readFileSync(await sessionFileOf(harness, sessionId), "utf8")).toContain(
        "the first message",
      );
      const listed = (await harness.call.request("session/list", {
        cwd: harness.workDir,
      })) as { sessions: Array<{ sessionId: string }> };
      expect(listed.sessions.map((row) => row.sessionId)).toEqual([sessionId]);
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("session/resume spawns without replay and announces the command list again", async () => {
    const harness = await startAdapter({ script: BASH_SCRIPT });
    try {
      const sessionId = await newSession(harness);
      await prompt(harness, sessionId, "run bash");
      const before = harness.updates.length;
      const response = await harness.call.request("session/resume", {
        sessionId,
        cwd: harness.workDir,
        mcpServers: [],
      });
      expect(response).toMatchObject({ configOptions: expect.any(Array) });
      // No history: the only thing that follows the response is the list.
      const later = harness.updates.slice(before);
      expect(
        later.filter((entry) => entry.update.sessionUpdate !== "available_commands_update"),
      ).toHaveLength(0);
      const announced = harness.commandsAnnounced(sessionId).length;
      await vi.waitFor(
        () => expect(harness.commandsAnnounced(sessionId)).toHaveLength(announced + 3),
        { timeout: 5_000 },
      );
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("session/load answers -32602 for an unknown id", async () => {
    const harness = await startAdapter({});
    try {
      const error = await harness.call
        .request("session/load", { sessionId: "nope", cwd: harness.workDir, mcpServers: [] })
        .then(
          () => null,
          (err: { code?: number; message?: string }) => err,
        );
      expect(error?.code).toBe(-32602);
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("session/fork clones the branch to the leaf — pi's `fork` would refuse a finished turn", async () => {
    const commandLog = path.join("/tmp", `pi-adapter-cmdlog-${process.pid}-${Date.now()}.jsonl`);
    const harness = await startAdapter({
      script: BASH_SCRIPT,
      env: { FAKE_PI_COMMAND_LOG: commandLog },
    });
    try {
      const sessionId = await newSession(harness);
      await prompt(harness, sessionId, "run bash");
      // The leaf is an assistant message: `fork` needs a USER entry and fails here.
      const response = (await harness.call.request("session/fork", {
        sessionId,
        cwd: harness.workDir,
      })) as { sessionId: string };
      expect(response.sessionId).toBeTruthy();
      expect(response.sessionId).not.toBe(sessionId);
      const sent = commandsSent(commandLog).map((command) => command["type"]);
      expect(sent).toContain("clone");
      expect(sent).not.toContain("fork");
      // The copy holds the whole branch, and is this ACP session now.
      const before = harness.updates.length;
      await harness.call.request("session/load", {
        sessionId: response.sessionId,
        cwd: harness.workDir,
        mcpServers: [],
      });
      expect(textsOf(harness.updates.slice(before), "user_message_chunk")).toEqual(["run bash"]);
      expect(textsOf(harness.updates.slice(before), "agent_message_chunk")).toEqual(["ran"]);
      expect(await prompt(harness, response.sessionId, "on the copy")).toEqual({
        stopReason: "end_turn",
      });
    } finally {
      await harness.close();
      rmSync(commandLog, { force: true });
    }
  }, 30_000);

  it("session/fork of a session that ran no message says so, and names no unknown id", async () => {
    const harness = await startAdapter({});
    try {
      const sessionId = await newSession(harness);
      const error = await harness.call
        .request("session/fork", { sessionId, cwd: harness.workDir })
        .then(
          () => null,
          (err: { code?: number; message?: string }) => err,
        );
      expect(error?.code).toBe(-32602);
      expect(error?.message).toBe("session has nothing to fork yet");
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("session/set_title renames through set_session_name", async () => {
    const harness = await startAdapter({ script: INFO_SCRIPT });
    try {
      const sessionId = await newSession(harness);
      const response = await harness.call.request("session/set_title", {
        sessionId,
        title: "  Renamed\ntitle ",
      });
      expect(response).toEqual({ title: "Renamed title" });
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("session/list pages newest-first with an opaque cursor", async () => {
    const harness = await startAdapter({});
    try {
      // The harness's custom session dir: pi files its sessions right in it.
      const dir = harness.sessionDir;
      for (let i = 0; i < 51; i++) {
        const id = `list-${String(i).padStart(3, "0")}`;
        const file = path.join(dir, `2026-01-01T00-00-00.000Z_${id}.jsonl`);
        writeFileSync(
          file,
          `${JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-01-01T00:00:00.000Z", cwd: harness.workDir })}\n` +
            `${JSON.stringify({ type: "session_info", id: "t" + i, parentId: null, timestamp: "2026-01-01T00:00:00.000Z", name: i === 50 ? "Newest title" : undefined })}\n`,
          "utf8",
        );
        // Distinct mtimes, oldest first.
        utimesSync(file, new Date(2026, 0, 1, 12, 0, i), new Date(2026, 0, 1, 12, 0, i));
      }
      const page1 = (await harness.call.request("session/list", {
        cwd: harness.workDir,
      })) as { sessions: Array<{ sessionId: string; title?: string }>; nextCursor?: string };
      expect(page1.sessions).toHaveLength(50);
      expect(page1.sessions[0]).toMatchObject({ sessionId: "list-050", title: "Newest title" });
      expect(page1.nextCursor).toBeTruthy();
      const page2 = (await harness.call.request("session/list", {
        cwd: harness.workDir,
        cursor: page1.nextCursor,
      })) as { sessions: string[]; nextCursor?: string };
      expect(page2.sessions).toHaveLength(1);
      expect(page2.nextCursor).toBeUndefined();
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("session/delete prefers the trash CLI and stops the live child under a running turn", async () => {
    const bin = realpathSync(mkdtempSync(path.join(tmpdir(), "pi-adapter-trash-")));
    const harness = await startAdapter({
      script: GATED_SCRIPT,
      fakeTrashInto: bin,
    });
    try {
      const sessionId = await newSession(harness);
      const turn = prompt(harness, sessionId, "run");
      await waitForUpdate(harness, sessionId, "agent_message_chunk");
      const file = await sessionFileOf(harness, sessionId);
      const response = await harness.call.request("session/delete", { sessionId });
      expect(response).toEqual({});
      // The file was TRASHED (moved into the bin), not rm'd.
      expect(() => readFileSync(file, "utf8")).toThrow();
      await vi.waitFor(() =>
        expect(readdirSync(bin).some((name) => name.endsWith(".jsonl"))).toBe(true),
      );
      // The turn under way ends cancelled — it is neither stranded nor failed.
      expect(await turn).toEqual({ stopReason: "cancelled" });
      // The live child was stopped: prompting answers -32002.
      const error = await prompt(harness, sessionId, "again").then(
        () => null,
        (err: { code?: number }) => err,
      );
      expect(error?.code).toBe(-32002);
      // Idempotent: deleting again answers {}.
      expect(await harness.call.request("session/delete", { sessionId })).toEqual({});
    } finally {
      await harness.close();
      rmSync(bin, { recursive: true, force: true });
    }
  }, 30_000);

  it("session/delete falls back to rm when no trash CLI is on PATH", async () => {
    const harness = await startAdapter({ isolatedPath: true, script: oneTurn("an answer") });
    try {
      // Nothing is on disk before the first message: deleting is a no-op that answers {}.
      const quiet = await newSession(harness);
      expect(await harness.call.request("session/delete", { sessionId: quiet })).toEqual({});

      const sessionId = await newSession(harness);
      await prompt(harness, sessionId, "hi");
      const file = await sessionFileOf(harness, sessionId);
      await harness.call.request("session/delete", { sessionId });
      expect(() => readFileSync(file, "utf8")).toThrow();
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("set_config_option switches the model and refreshes the options", async () => {
    const harness = await startAdapter({});
    try {
      const sessionId = await newSession(harness);
      const response = (await harness.call.request("session/set_config_option", {
        sessionId,
        configId: "model",
        value: "zai/glm-5-air",
      })) as { configOptions: Array<Record<string, unknown>> };
      const model = response.configOptions.find((option) => option.id === "model");
      expect(model).toMatchObject({ currentValue: "zai/glm-5-air" });
      const thinking = (await harness.call.request("session/set_config_option", {
        sessionId,
        configId: "thinking",
        value: "high",
      })) as { configOptions: Array<Record<string, unknown>> };
      expect(thinking.configOptions.find((option) => option.id === "thinking")).toMatchObject({
        currentValue: "high",
      });
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("session/set_mode switches the pi mode; a thinking level stays with set_config_option", async () => {
    const harness = await startAdapter({});
    try {
      const sessionId = await newSession(harness);
      await harness.call.request("session/set_mode", { sessionId, modeId: "guarded" });
      const response = (await harness.call.request("session/set_config_option", {
        sessionId,
        configId: "thinking",
        value: "high",
      })) as { configOptions: Array<Record<string, unknown>> };
      expect(response.configOptions.find((option) => option.id === "thinking")).toMatchObject({
        currentValue: "high",
      });
      expect(response.configOptions.find((option) => option.id === "mode")).toMatchObject({
        currentValue: "guarded",
      });
    } finally {
      await harness.close();
    }
  }, 30_000);
});

// ---------- src/engines/pi/sessions.ts: where pi files its sessions ----------

const scratches: string[] = [];

/** A private agent dir per test, so the real ~/.pi/agent is never read. */
function scratch(): { root: string; agentDir: string; env: NodeJS.ProcessEnv } {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "pi-session-store-")));
  scratches.push(root);
  return {
    root,
    agentDir: path.join(root, "agent"),
    env: { HOME: root, PI_CODING_AGENT_DIR: path.join(root, "agent") },
  };
}

afterEach(() => {
  for (const dir of scratches.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A pi session file as the store reads it: the header line. */
function writeSession(file: string, id: string, cwd: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(
    file,
    `${JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-01-01T00:00:00.000Z", cwd })}\n`,
    "utf8",
  );
}

const idsOf = (rows: { sessionId: string }[]): string[] => rows.map((row) => row.sessionId);

describe("the pi session store", () => {
  it("under the default root, nests one directory per cwd", () => {
    const { root, agentDir, env } = scratch();
    const projectA = path.join(root, "a");
    const projectB = path.join(root, "b");
    const sessions = path.join(agentDir, "sessions");
    writeSession(path.join(sessions, encodedCwdDir(projectA), "t_a.jsonl"), "sess-a", projectA);
    writeSession(path.join(sessions, encodedCwdDir(projectB), "t_b.jsonl"), "sess-b", projectB);

    expect(sessionLocations(projectA, env)).toEqual([
      { dir: path.join(sessions, encodedCwdDir(projectA)), nested: true },
    ]);
    expect(idsOf(listSessions({ cwd: projectA, env }))).toEqual(["sess-a"]);
    expect(idsOf(listSessions({ env })).sort()).toEqual(["sess-a", "sess-b"]);
    // By id with a cwd: a session first run elsewhere is still found.
    expect(findSessionRow("sess-b", env, projectA)?.sessionId).toBe("sess-b");
  });

  it("a custom dir is flat: every cwd's sessions sit in it directly (pi 1.8.0)", () => {
    const { root, env } = scratch();
    const projectA = path.join(root, "a");
    const projectB = path.join(root, "b");
    const custom = path.join(root, "elsewhere");
    writeSession(path.join(custom, "t_1.jsonl"), "flat-1", projectA);
    writeSession(path.join(custom, "t_2.jsonl"), "flat-2", projectB);

    const withOverride = { ...env, PI_CODING_AGENT_SESSION_DIR: custom };
    expect(sessionLocations(projectA, withOverride)).toEqual([{ dir: custom, nested: false }]);
    expect(idsOf(listSessions({ cwd: projectA, env: withOverride })).sort()).toEqual([
      "flat-1",
      "flat-2",
    ]);
    expect(idsOf(listSessions({ env: withOverride })).sort()).toEqual(["flat-1", "flat-2"]);
  });

  it("follows the sessionDir setting: a relative one from the cwd, and a project's ahead of the agent's", () => {
    const { root, agentDir, env } = scratch();
    const projectA = path.join(root, "a");
    const projectB = path.join(root, "b");
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(
      path.join(agentDir, "settings.json"),
      JSON.stringify({ sessionDir: "pi-sessions" }),
      "utf8",
    );
    // Relative paths resolve from the working directory, as in pi.
    expect(sessionLocations(projectA, env)).toEqual([
      { dir: path.join(projectA, "pi-sessions"), nested: false },
    ]);

    // Project settings override the agent's — but pi reads them only for a
    // project it trusts, so the rung below stays listed behind them.
    mkdirSync(path.join(projectA, ".pi"), { recursive: true });
    const projectDir = path.join(root, "project-sessions");
    writeFileSync(
      path.join(projectA, ".pi", "settings.json"),
      JSON.stringify({ sessionDir: projectDir }),
      "utf8",
    );
    expect(sessionLocations(projectA, env)).toEqual([
      { dir: projectDir, nested: false },
      { dir: path.join(projectA, "pi-sessions"), nested: false },
    ]);
    // Another project keeps the agent dir's setting alone.
    expect(sessionLocations(projectB, env)).toEqual([
      { dir: path.join(projectB, "pi-sessions"), nested: false },
    ]);

    // A project setting with no agent one keeps the default root behind it.
    writeFileSync(path.join(agentDir, "settings.json"), "{}", "utf8");
    writeSession(
      path.join(agentDir, "sessions", encodedCwdDir(projectA), "t.jsonl"),
      "d-1",
      projectA,
    );
    expect(sessionLocations(projectA, env)).toEqual([
      { dir: projectDir, nested: false },
      { dir: path.join(agentDir, "sessions", encodedCwdDir(projectA)), nested: true },
    ]);
    expect(idsOf(listSessions({ cwd: projectA, env }))).toEqual(["d-1"]);
  });

  it("a setting that names the cwd's own default directory is the default", () => {
    const { root, agentDir, env } = scratch();
    const project = path.join(root, "a");
    const defaultDir = path.join(agentDir, "sessions", encodedCwdDir(project));
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(
      path.join(agentDir, "settings.json"),
      JSON.stringify({ sessionDir: defaultDir }),
      "utf8",
    );
    expect(sessionLocations(project, env)).toEqual([{ dir: defaultDir, nested: true }]);
  });

  it("a symlinked cwd names the same place as its target", () => {
    const { root, agentDir, env } = scratch();
    const project = path.join(root, "real");
    const link = path.join(root, "link");
    mkdirSync(project, { recursive: true });
    symlinkSync(project, link);
    writeSession(
      path.join(agentDir, "sessions", encodedCwdDir(project), "t.jsonl"),
      "s-1",
      project,
    );
    // pi encodes its own process.cwd(), symlinks followed.
    expect(encodedCwdDir(link)).toBe(encodedCwdDir(project));
    expect(idsOf(listSessions({ cwd: link, env }))).toEqual(["s-1"]);
  });
});
