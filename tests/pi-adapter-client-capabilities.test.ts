/**
 * The pi adapter behind a client's own declaration (ADR-0042): what it sends
 * only to a connection that said it may — the compaction lifecycle as rows
 * (`session.compaction`), fork cursors and forking at one (`session.cursors`),
 * an extension's dialogs as elicitation forms (`elicitation.form`) — and what
 * a connection that declared nothing keeps getting.
 */

import { readFileSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import process from "node:process";

import { describe, expect, it, vi } from "vitest";

import { messages } from "../src/i18n.js";
import {
  newSession,
  prompt,
  startAdapter,
  waitForUpdate,
  type AdapterHarness,
} from "./pi-adapter-helpers.js";

const textDelta = (delta: string): Record<string, unknown> => ({
  type: "message_update",
  usage: {},
  assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta },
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

/** One plain answer; the fake ends the run itself. */
const oneTurn = (answer: string): Array<Record<string, unknown>> => [
  { type: "agent_start" },
  textDelta(answer),
  assistantEnd(answer),
  { type: "agent_end", messages: [], willRetry: false },
];

const ROWS = { session: { compaction: {} } };
const CURSORS = { session: { cursors: {} } };
const FORM = { elicitation: { form: {} } };

type Update = { sessionId: string; update: Record<string, unknown> };

/** Updates of one kind among the harness's, in arrival order. */
function ofKind(updates: Update[], kind: string): Array<Record<string, unknown>> {
  return updates.filter((entry) => entry.update.sessionUpdate === kind).map((e) => e.update);
}

/** Texts of one update kind among the harness's. */
function textsOf(updates: Update[], kind: string): Array<unknown> {
  return ofKind(updates, kind).map((update) => (update["content"] as { text: unknown }).text);
}

/**
 * The conversation's update kinds since `from`, in arrival order — the command
 * list and the first prompt's provisional title left out.
 */
function kindsSince(harness: AdapterHarness, from: number, sessionId: string): string[] {
  return harness.updates
    .slice(from)
    .filter(
      (entry) =>
        entry.sessionId === sessionId &&
        entry.update.sessionUpdate !== "available_commands_update" &&
        entry.update.sessionUpdate !== "session_info_update",
    )
    .map((entry) => String(entry.update.sessionUpdate));
}

/** The session file of a pi session by id (the harness's custom dir stays flat). */
function sessionFileOf(harness: AdapterHarness, sessionId: string): string {
  const file = readdirSync(harness.sessionDir).find((name) => name.endsWith(`_${sessionId}.jsonl`));
  expect(file, `session file of ${sessionId}`).toBeTruthy();
  return path.join(harness.sessionDir, file!);
}

/** Entry ids of a session's user messages, in the order pi appended them. */
function userEntryIds(harness: AdapterHarness, sessionId: string): string[] {
  return messageEntriesOf(harness, sessionId)
    .filter((entry) => (entry["message"] as Record<string, unknown>)["role"] === "user")
    .map((entry) => entry["id"] as string);
}

function messageEntriesOf(
  harness: AdapterHarness,
  sessionId: string,
): Array<Record<string, unknown>> {
  return readFileSync(sessionFileOf(harness, sessionId), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((entry) => entry["type"] === "message");
}

/** The commands the fake pi received, in order (FAKE_PI_COMMAND_LOG). */
function commandsSent(file: string): Array<Record<string, unknown>> {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

const cursorUpdate = (messageId: string, entryId: string): Record<string, unknown> => ({
  sessionUpdate: "cursor_update",
  cursorId: `after:${entryId}`,
  anchor: { type: "user_message", messageId, position: "after" },
  capabilities: { fork: {} },
});

describe("a compaction reported as rows (session.compaction declared)", () => {
  it("/compact is one compaction: a row that opens in progress and closes completed with pi's summary", async () => {
    const harness = await startAdapter({ clientCapabilities: ROWS });
    try {
      const sessionId = await newSession(harness);
      expect(await prompt(harness, sessionId, "/compact")).toEqual({ stopReason: "end_turn" });
      const rows = ofKind(harness.conversation(sessionId), "compaction_update");
      expect(rows).toHaveLength(2);
      expect(rows[0]).toMatchObject({ status: "in_progress" });
      // The notices the row replaces are gone.
      expect(rows[1]).toEqual({
        sessionUpdate: "compaction_update",
        compactionId: rows[0]!["compactionId"],
        status: "completed",
        summary: [{ type: "text", text: "compacted" }],
      });
      expect(harness.notifications()).toEqual([]);
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("a compaction pi runs on its own mid-turn gets the same row", async () => {
    const harness = await startAdapter({
      clientCapabilities: ROWS,
      script: [
        { type: "agent_start" },
        { type: "compaction_start", reason: "threshold" },
        {
          type: "compaction_end",
          reason: "threshold",
          result: { summary: "what was kept", tokensBefore: 900, estimatedTokensAfter: 200 },
          aborted: false,
          willRetry: false,
        },
        textDelta("still here"),
        assistantEnd("still here"),
        { type: "agent_end", messages: [], willRetry: false },
      ],
    });
    try {
      const sessionId = await newSession(harness);
      expect(await prompt(harness, sessionId, "keep going")).toEqual({ stopReason: "end_turn" });
      const kinds = harness
        .conversation(sessionId)
        .filter((e) => e.update.sessionUpdate !== "session_info_update")
        .map((e) => String(e.update.sessionUpdate));
      expect(kinds.slice(0, 3)).toEqual([
        "compaction_update",
        "compaction_update",
        "agent_message_chunk",
      ]);
      expect(ofKind(harness.conversation(sessionId), "compaction_update")[1]).toMatchObject({
        status: "completed",
        summary: [{ type: "text", text: "what was kept" }],
      });
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("a failed compaction ends its row as failed with pi's error", async () => {
    const harness = await startAdapter({
      clientCapabilities: ROWS,
      env: { FAKE_PI_COMPACT_FAIL: "1" },
    });
    try {
      const sessionId = await newSession(harness);
      const error = await prompt(harness, sessionId, "/compact").then(
        () => null,
        (err: { message?: string }) => err,
      );
      expect(error?.message).toBe("Compaction failed: the model refused");
      const rows = ofKind(harness.conversation(sessionId), "compaction_update");
      expect(rows).toHaveLength(2);
      expect(rows[1]).toEqual({
        sessionUpdate: "compaction_update",
        compactionId: rows[0]!["compactionId"],
        status: "failed",
        error: "Compaction failed: the model refused",
      });
      // The notice path's "Compaction failed" is not added: the one notice is
      // the failed prompt's own report.
      expect(harness.notifications().map((n) => n["title"])).toEqual(["pi failed"]);
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("a cancelled compaction ends its row as cancelled", async () => {
    const harness = await startAdapter({
      clientCapabilities: ROWS,
      env: { FAKE_PI_COMPACT_HOLD: "1" },
    });
    try {
      const sessionId = await newSession(harness);
      const turning = prompt(harness, sessionId, "/compact");
      await waitForUpdate(harness, sessionId, "compaction_update");
      await harness.call.notify("session/cancel", { sessionId });
      expect(await turning).toEqual({ stopReason: "cancelled" });
      const rows = ofKind(harness.conversation(sessionId), "compaction_update");
      expect(rows.map((row) => row["status"])).toEqual(["in_progress", "cancelled"]);
      expect(harness.notifications()).toEqual([]);
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("a connection that declared nothing gets no row — the notices stand", async () => {
    const harness = await startAdapter();
    try {
      const sessionId = await newSession(harness);
      await prompt(harness, sessionId, "/compact");
      expect(ofKind(harness.conversation(sessionId), "compaction_update")).toEqual([]);
      expect(harness.notifications("info").map((n) => n["title"])).toEqual([
        "Compacting context…",
        "Context compacted",
      ]);
    } finally {
      await harness.close();
    }
  }, 30_000);
});

describe("fork cursors (session.cursors declared)", () => {
  it("a load replays each user row under its entry id, a fork cursor right behind it", async () => {
    const harness = await startAdapter({
      script: oneTurn("an answer"),
      clientCapabilities: CURSORS,
    });
    try {
      const sessionId = await newSession(harness);
      await prompt(harness, sessionId, "first");
      await prompt(harness, sessionId, "second");
      const [first, second] = userEntryIds(harness, sessionId);
      const before = harness.updates.length;
      await harness.call.request("session/load", {
        sessionId,
        cwd: harness.workDir,
        mcpServers: [],
      });
      expect(kindsSince(harness, before, sessionId)).toEqual([
        "user_message_chunk",
        "cursor_update",
        "agent_message_chunk",
        "user_message_chunk",
        "cursor_update",
        "agent_message_chunk",
      ]);
      const since = harness.updates.slice(before);
      expect(since[0]!.update).toEqual({
        sessionUpdate: "user_message_chunk",
        content: { type: "text", text: "first" },
        messageId: first,
      });
      expect(since[1]!.update).toEqual(cursorUpdate(first!, first!));
      expect(since[4]!.update).toEqual(cursorUpdate(second!, second!));
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("a connection that declared nothing gets the rows under their entry ids and no cursor", async () => {
    const harness = await startAdapter({ script: oneTurn("an answer") });
    try {
      const sessionId = await newSession(harness);
      await prompt(harness, sessionId, "first");
      const [first] = userEntryIds(harness, sessionId);
      const before = harness.updates.length;
      await harness.call.request("session/load", {
        sessionId,
        cwd: harness.workDir,
        mcpServers: [],
      });
      expect(kindsSince(harness, before, sessionId)).toEqual([
        "user_message_chunk",
        "agent_message_chunk",
      ]);
      expect(harness.updates[before]!.update["messageId"]).toBe(first);
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("a prompt the client holds an id for gets its cursor once pi persisted the row — before the reply", async () => {
    const harness = await startAdapter({
      script: oneTurn("an answer"),
      clientCapabilities: CURSORS,
    });
    try {
      const sessionId = await newSession(harness);
      const before = harness.updates.length;
      await prompt(harness, sessionId, "first", { zcode: { messageId: "row-1" } });
      expect(kindsSince(harness, before, sessionId)).toEqual([
        "cursor_update",
        "agent_message_chunk",
      ]);
      const [first] = userEntryIds(harness, sessionId);
      expect(ofKind(harness.updates.slice(before), "cursor_update")).toEqual([
        cursorUpdate("row-1", first!),
      ]);
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("no cursor without a reported id, and none for a connection that declared nothing", async () => {
    const silent = await startAdapter({
      script: oneTurn("an answer"),
      clientCapabilities: CURSORS,
    });
    try {
      const sessionId = await newSession(silent);
      await prompt(silent, sessionId, "no id");
      expect(ofKind(silent.conversation(sessionId), "cursor_update")).toEqual([]);
    } finally {
      await silent.close();
    }
    const undeclared = await startAdapter({ script: oneTurn("an answer") });
    try {
      const sessionId = await newSession(undeclared);
      await prompt(undeclared, sessionId, "an id", { zcode: { messageId: "row-1" } });
      expect(ofKind(undeclared.conversation(sessionId), "cursor_update")).toEqual([]);
    } finally {
      await undeclared.close();
    }
  }, 30_000);

  it("session/fork at a cursor keeps the source through that message and its reply", async () => {
    const commandLog = path.join("/tmp", `pi-adapter-cmdlog-${process.pid}-${Date.now()}.jsonl`);
    const harness = await startAdapter({
      script: oneTurn("an answer"),
      clientCapabilities: CURSORS,
      env: { FAKE_PI_COMMAND_LOG: commandLog },
    });
    try {
      const sessionId = await newSession(harness);
      for (const text of ["one", "two", "three"]) await prompt(harness, sessionId, text);
      const [, second, third] = userEntryIds(harness, sessionId);
      const response = (await harness.call.request("session/fork", {
        sessionId,
        cwd: harness.workDir,
        cursorId: `after:${second}`,
      })) as { sessionId: string };
      expect(response.sessionId).toBeTruthy();
      // pi forks BEFORE a user entry: the cut is the next user message, so the
      // cursor's own message and its reply stay.
      const sent = commandsSent(commandLog);
      expect(sent.find((command) => command["type"] === "fork")).toMatchObject({ entryId: third });
      expect(sent.some((command) => command["type"] === "clone")).toBe(false);
      // The copy holds the first two turns, and runs on its own.
      const before = harness.updates.length;
      await harness.call.request("session/load", {
        sessionId: response.sessionId,
        cwd: harness.workDir,
        mcpServers: [],
      });
      expect(textsOf(harness.updates.slice(before), "user_message_chunk")).toEqual(["one", "two"]);
      expect(await prompt(harness, response.sessionId, "on the copy")).toEqual({
        stopReason: "end_turn",
      });
    } finally {
      await harness.close();
      rmSync(commandLog, { force: true });
    }
  }, 30_000);

  it("the last message's cursor forks the whole branch — pi's clone", async () => {
    const commandLog = path.join("/tmp", `pi-adapter-cmdlog-${process.pid}-${Date.now()}.jsonl`);
    const harness = await startAdapter({
      script: oneTurn("an answer"),
      clientCapabilities: CURSORS,
      env: { FAKE_PI_COMMAND_LOG: commandLog },
    });
    try {
      const sessionId = await newSession(harness);
      for (const text of ["one", "two"]) await prompt(harness, sessionId, text);
      const [, last] = userEntryIds(harness, sessionId);
      const response = (await harness.call.request("session/fork", {
        sessionId,
        cwd: harness.workDir,
        cursorId: `after:${last}`,
      })) as { sessionId: string };
      const sent = commandsSent(commandLog);
      expect(sent.some((command) => command["type"] === "clone")).toBe(true);
      expect(sent.some((command) => command["type"] === "fork")).toBe(false);
      const before = harness.updates.length;
      await harness.call.request("session/load", {
        sessionId: response.sessionId,
        cwd: harness.workDir,
        mcpServers: [],
      });
      expect(textsOf(harness.updates.slice(before), "user_message_chunk")).toEqual(["one", "two"]);
    } finally {
      await harness.close();
      rmSync(commandLog, { force: true });
    }
  }, 30_000);

  it("a cursor that names no user message of the branch is refused with -32602", async () => {
    const harness = await startAdapter({ script: oneTurn("an answer") });
    try {
      const sessionId = await newSession(harness);
      await prompt(harness, sessionId, "one");
      for (const cursorId of ["after:nope", "not-a-cursor"]) {
        const error = await harness.call
          .request("session/fork", { sessionId, cwd: harness.workDir, cursorId })
          .then(
            () => null,
            (err: { code?: number; message?: string }) => err,
          );
        expect(error).toMatchObject({ code: -32602, message: `unknown cursor: ${cursorId}` });
      }
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("a fork without a cursor still clones the whole branch", async () => {
    const harness = await startAdapter({ script: oneTurn("an answer") });
    try {
      const sessionId = await newSession(harness);
      await prompt(harness, sessionId, "one");
      const response = (await harness.call.request("session/fork", {
        sessionId,
        cwd: harness.workDir,
      })) as { sessionId: string };
      const before = harness.updates.length;
      await harness.call.request("session/load", {
        sessionId: response.sessionId,
        cwd: harness.workDir,
        mcpServers: [],
      });
      expect(textsOf(harness.updates.slice(before), "user_message_chunk")).toEqual(["one"]);
    } finally {
      await harness.close();
    }
  }, 30_000);
});

describe("an extension's dialogs as forms (elicitation.form declared)", () => {
  it("a select is one question whose answers are pi's own options", async () => {
    const harness = await startAdapter({
      script: [
        { $uiSelect: { title: "Review which changes?", options: ["staged", "everything"] } },
        textDelta("done"),
        assistantEnd("done"),
        agentSettled,
      ],
      clientCapabilities: FORM,
      elicitation: () => ({ q_0: "everything" }),
    });
    try {
      const sessionId = await newSession(harness);
      await prompt(harness, sessionId, "/review");
      expect(harness.elicitations).toHaveLength(1);
      expect(harness.elicitations[0]!.params).toEqual({
        mode: "form",
        sessionId,
        message: "Please answer the question.",
        requestedSchema: {
          type: "object",
          required: [],
          properties: {
            q_0: {
              type: "string",
              title: "Review which changes?",
              oneOf: [
                { const: "staged", title: "staged" },
                { const: "everything", title: "everything" },
              ],
            },
          },
        },
      });
      expect(textsOf(harness.conversation(sessionId), "agent_message_chunk")).toContain(
        'ui:select="everything"',
      );
      // No permission ask stands in for the question any more.
      expect(harness.permissionAsks).toHaveLength(0);
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("an input takes its answer from the free-text companion; the placeholder rides under the question", async () => {
    const harness = await startAdapter({
      script: [
        { $uiInput: { title: "Which file?", placeholder: "src/main.ts" } },
        textDelta("done"),
        assistantEnd("done"),
        agentSettled,
      ],
      clientCapabilities: FORM,
      elicitation: () => ({ q_0_other: "src/a.ts" }),
    });
    try {
      const sessionId = await newSession(harness);
      await prompt(harness, sessionId, "/ask");
      const properties = (
        harness.elicitations[0]!.params["requestedSchema"] as {
          properties: Record<string, unknown>;
        }
      ).properties;
      expect(properties).toEqual({
        q_0: {
          type: "string",
          title: "Which file?",
          description: "src/main.ts",
          oneOf: [{ const: "__skip__", title: messages().askSkipQuestionTitle }],
        },
        q_0_other: { type: "string", title: "↳    type your answer" },
      });
      expect(textsOf(harness.conversation(sessionId), "agent_message_chunk")).toContain(
        'ui:input="src/a.ts"',
      );
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("an editor shows its prefill read-only, in a fence its own backticks cannot close", async () => {
    const prefill = "line 1\n```js\nrun()\n```\n";
    const harness = await startAdapter({
      script: [
        { $uiEditor: { title: "Edit the message", prefill } },
        textDelta("done"),
        assistantEnd("done"),
        agentSettled,
      ],
      clientCapabilities: FORM,
      elicitation: () => ({ q_0_other: "edited" }),
    });
    try {
      const sessionId = await newSession(harness);
      await prompt(harness, sessionId, "/edit");
      const properties = (
        harness.elicitations[0]!.params["requestedSchema"] as {
          properties: Record<string, unknown>;
        }
      ).properties as Record<string, { description?: string }>;
      expect(properties["q_0"]!.description).toBe(
        `The text to edit:\n\n\`\`\`\`\n${prefill}\n\`\`\`\``,
      );
      expect(textsOf(harness.conversation(sessionId), "agent_message_chunk")).toContain(
        'ui:editor="edited"',
      );
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("a declined form, and one submitted with nothing typed, end the dialog cancelled", async () => {
    for (const answer of [() => null, () => ({})]) {
      const harness = await startAdapter({
        script: [
          { $uiSelect: { title: "Pick one", options: ["a", "b"] } },
          textDelta("done"),
          assistantEnd("done"),
          agentSettled,
        ],
        clientCapabilities: FORM,
        elicitation: answer,
      });
      try {
        const sessionId = await newSession(harness);
        await prompt(harness, sessionId, "/pick");
        expect(textsOf(harness.conversation(sessionId), "agent_message_chunk")).toContain(
          "ui:select=undefined",
        );
      } finally {
        await harness.close();
      }
    }
  }, 60_000);

  it("pi's own deadline closes the question on the client too", async () => {
    const harness = await startAdapter({
      script: [{ $uiInput: { title: "Which?", timeout: 200 } }, assistantEnd("done"), agentSettled],
      clientCapabilities: FORM,
      // A user still reading when pi stops waiting.
      elicitation: () => new Promise<Record<string, unknown>>(() => {}),
    });
    try {
      const sessionId = await newSession(harness);
      await prompt(harness, sessionId, "/ask");
      expect(textsOf(harness.conversation(sessionId), "agent_message_chunk")).toContain(
        "ui:input=undefined",
      );
      expect(harness.elicitations[0]!.cancelled).toBe(true);
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("stopping the turn closes an open question", async () => {
    const harness = await startAdapter({
      script: [
        { $uiSelect: { title: "Pick one", options: ["a", "b"] } },
        textDelta("done"),
        assistantEnd("done"),
        agentSettled,
      ],
      clientCapabilities: FORM,
      elicitation: () => new Promise<Record<string, unknown>>(() => {}),
    });
    try {
      const sessionId = await newSession(harness);
      const turning = prompt(harness, sessionId, "/pick");
      await vi.waitFor(() => expect(harness.elicitations).toHaveLength(1));
      await harness.call.notify("session/cancel", { sessionId });
      expect(await turning).toEqual({ stopReason: "cancelled" });
      expect(harness.elicitations[0]!.cancelled).toBe(true);
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("a connection that declared nothing keeps the old paths: select as a permission ask, input cancelled with a notice", async () => {
    const harness = await startAdapter({
      script: [
        { $uiSelect: { title: "Pick one", options: ["a", "b"] } },
        { $uiInput: { title: "Which?" } },
        textDelta("done"),
        assistantEnd("done"),
        agentSettled,
      ],
      permission: () => "choice-1",
    });
    try {
      const sessionId = await newSession(harness);
      await prompt(harness, sessionId, "/pick");
      expect(harness.elicitations).toEqual([]);
      expect(harness.permissionAsks).toHaveLength(1);
      expect(textsOf(harness.conversation(sessionId), "agent_message_chunk")).toEqual([
        'ui:select="b"',
        "ui:input=undefined",
        "done",
      ]);
      expect(harness.notifications("info").map((n) => n["description"])).toContain(
        "This question cannot be asked over ACP; it was cancelled.",
      );
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("a form every client refused falls back to the old paths: select as a permission ask, input cancelled with a notice", async () => {
    // A relay declares the form for its V2 holders and answers with this error
    // while only editors are attached.
    const harness = await startAdapter({
      script: [
        { $uiSelect: { title: "Pick one", options: ["a", "b"] } },
        { $uiInput: { title: "Which?" } },
        textDelta("done"),
        assistantEnd("done"),
        agentSettled,
      ],
      clientCapabilities: FORM,
      elicitation: () => Promise.reject(new Error("no attached client can answer an elicitation")),
      permission: () => "choice-1",
    });
    try {
      const sessionId = await newSession(harness);
      await prompt(harness, sessionId, "/pick");
      // Both forms were tried; the choice then went round as a permission ask.
      expect(harness.elicitations).toHaveLength(2);
      expect(harness.permissionAsks).toHaveLength(1);
      expect(harness.permissionAsks[0]!.params.options).toEqual([
        { optionId: "choice-0", name: "a", kind: "allow_once" },
        { optionId: "choice-1", name: "b", kind: "allow_once" },
      ]);
      expect(textsOf(harness.conversation(sessionId), "agent_message_chunk")).toEqual([
        'ui:select="b"',
        "ui:input=undefined",
        "done",
      ]);
      expect(harness.notifications("info").map((n) => n["description"])).toContain(
        "This question cannot be asked over ACP; it was cancelled.",
      );
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("a select with nothing to choose from is cancelled, and no form is sent", async () => {
    // A form's `oneOf` must not be empty: sent, it could only fail to leave —
    // and pi's answer is the same either way.
    const harness = await startAdapter({
      script: [
        { $uiSelect: { title: "Pick one", options: [] } },
        textDelta("done"),
        assistantEnd("done"),
        agentSettled,
      ],
      clientCapabilities: FORM,
    });
    try {
      const sessionId = await newSession(harness);
      await prompt(harness, sessionId, "/pick");
      expect(harness.elicitations).toEqual([]);
      expect(textsOf(harness.conversation(sessionId), "agent_message_chunk")).toEqual([
        "ui:select=undefined",
        "done",
      ]);
    } finally {
      await harness.close();
    }
  }, 30_000);
});
