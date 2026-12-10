#!/usr/bin/env node
/* eslint-disable no-undef */
/**
 * Fake pi: a plain .mjs child that speaks pi 1.8.0's RPC protocol (JSONL,
 * LF-only framing) so the adapter tests run a REAL subprocess. It mirrors
 * what the adapter depends on (dist/main.js, core/agent-session.js,
 * core/session-manager.js, modes/rpc/rpc-mode.js of 1.8.0):
 *   - a session file is written only at the first user/assistant message,
 *     the whole file at once (`wx`); a fork's file is written at once;
 *   - a CUSTOM session dir (PI_CODING_AGENT_SESSION_DIR) is flat, the default
 *     root nests one `--<cwd>--` directory per cwd;
 *   - `fork` needs a USER entry, `clone` copies the branch up to the leaf;
 *   - `get_messages` is the working context (after the last compaction),
 *     `get_entries` every entry, or the ones after a `since` entry id;
 *   - with no model pi exits 1 on stderr before answering anything;
 *   - an extension command answers `handled` and may start a run.
 * Scenarios are chosen with env vars (FAKE_PI_*). Session files are written
 * for real so list/load/fork/delete are exercised end-to-end. Never executes
 * tools other than the scripted `$writeFile`.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const ENV = process.env;

const argv = process.argv.slice(2);
function argValue(name) {
  const idx = argv.indexOf(name);
  return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : undefined;
}
const sessionArg = argValue("--session");

const models = JSON.parse(
  ENV.FAKE_PI_MODELS ??
    JSON.stringify([
      { id: "glm-5.3", name: "GLM-5.3", provider: "zai", reasoning: true },
      { id: "glm-5-air", name: "GLM-5-Air", provider: "zai" },
    ]),
);
const levels = JSON.parse(ENV.FAKE_PI_LEVELS ?? JSON.stringify(["off", "low", "medium", "high"]));
const commands = JSON.parse(
  ENV.FAKE_PI_COMMANDS ??
    JSON.stringify([{ name: "review", description: "Review the diff", source: "extension" }]),
);

// pi 1.8.0 (dist/main.js): in a non-interactive mode with no model it prints
// its guidance to stderr and exits — it never answers the model probe.
if (ENV.FAKE_PI_NO_MODELS) {
  process.stderr.write(
    "No models available. To fix this issue:\n1. Run /login <provider>\n2. Or configure an API key\n",
  );
  process.exit(1);
}

// Diagnostics channel for the tests: what the adapter passed at spawn, and
// (below) every command it sent. Both are read after the fact.
if (ENV.FAKE_PI_ENV_LOG) {
  const bridge = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => key.startsWith("ZCODE_ACP_")),
  );
  writeFileSync(
    ENV.FAKE_PI_ENV_LOG,
    JSON.stringify({
      mcps: process.env.ZCODE_ACP_PI_MCPS ?? null,
      argv: process.argv.slice(2),
      bridge,
    }),
    "utf8",
  );
}

// ---------- session files (pi 1.8.0 docs/session-format.md) ----------

function expandHome(value) {
  if (value === "~") return ENV.HOME ?? value;
  if (value.startsWith("~/")) return path.join(ENV.HOME ?? "", value.slice(2));
  return value;
}
/** Where a NEW session is filed: a custom dir directly, else the default root's per-cwd directory. */
function newSessionDir() {
  const custom = ENV.PI_CODING_AGENT_SESSION_DIR;
  if (custom) return path.resolve(expandHome(custom));
  const agentDir = ENV.PI_CODING_AGENT_DIR
    ? expandHome(ENV.PI_CODING_AGENT_DIR)
    : path.join(ENV.HOME ?? "~", ".pi", "agent");
  return path.join(agentDir, "sessions", encodedCwdDir(process.cwd()));
}
function encodedCwdDir(cwd) {
  return `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}
function newId() {
  return `xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx`.replace(/[xy]/g, (ch) => {
    const rand = (Math.random() * 16) | 0;
    const value = ch === "x" ? rand : (rand & 0x3) | 0x8;
    return value.toString(16);
  });
}
function loadEntries(file) {
  if (!file || !existsSync(file)) return [];
  const entries = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      entries.push(JSON.parse(line));
    } catch {
      // skip malformed
    }
  }
  return entries;
}
function freshSession() {
  const id = ENV.FAKE_PI_SESSION_ID ?? newId();
  const timestamp = new Date().toISOString();
  return {
    file: path.join(newSessionDir(), `${timestamp.replace(/[:.]/g, "-")}_${id}.jsonl`),
    id,
    timestamp,
    entries: [],
    name: ENV.FAKE_PI_SESSION_NAME,
    parent: undefined,
    persisted: false,
  };
}

let active = null; // {file, id, timestamp, parent?, entries: [], name?, persisted}
if (sessionArg && existsSync(sessionArg)) {
  const entries = loadEntries(sessionArg);
  const header = entries.find((entry) => entry.type === "session");
  active = {
    file: sessionArg,
    id: header?.id ?? newId(),
    timestamp: header?.timestamp,
    parent: header?.parentSession,
    entries: entries.filter((entry) => entry.type !== "session"),
    name: undefined,
    persisted: true,
  };
  for (const entry of active.entries) {
    if (entry.type === "session_info" && typeof entry.name === "string") active.name = entry.name;
  }
} else if (sessionArg) {
  // `--session <file>` that does not exist yet: pi keeps the explicit path
  // and still writes nothing until the first message.
  active = { ...freshSession(), file: sessionArg, name: undefined };
} else {
  active = freshSession();
}

function headerOf(session) {
  return {
    type: "session",
    version: 3,
    id: session.id,
    timestamp: session.timestamp,
    cwd: process.cwd(),
    ...(session.parent ? { parentSession: session.parent } : {}),
  };
}
function hasConversation(session) {
  return session.entries.some(
    (entry) => entry.type === "message" && ["user", "assistant"].includes(entry.message?.role),
  );
}
function appendEntry(entry) {
  active.entries.push(entry);
  if (!active.persisted) {
    // Nothing reaches the disk before the first user/assistant message, then
    // the whole file at once (`wx`).
    if (!hasConversation(active)) return;
    mkdirSync(path.dirname(active.file), { recursive: true });
    const lines = [headerOf(active), ...active.entries].map((item) => `${JSON.stringify(item)}\n`);
    writeFileSync(active.file, lines.join(""), { encoding: "utf8", flag: "wx" });
    active.persisted = true;
    return;
  }
  appendFileSync(active.file, `${JSON.stringify(entry)}\n`, "utf8");
}
let entrySeq = 0;
function makeEntry(extra) {
  entrySeq += 1;
  return {
    id: `f${entrySeq.toString(16).padStart(8, "0")}`,
    parentId: leafId(),
    timestamp: new Date().toISOString(),
    ...extra,
  };
}
function leafId() {
  return active.entries.length > 0 ? active.entries[active.entries.length - 1].id : null;
}
/** The entries from the root to `entryId` along `parentId`; inclusive = the leaf's branch. */
function branchUpTo(entryId, inclusive) {
  const byId = new Map(active.entries.map((entry) => [entry.id, entry]));
  const branch = [];
  let cursor = entryId;
  while (cursor && byId.has(cursor)) {
    if (inclusive || cursor !== entryId) branch.push(byId.get(cursor));
    cursor = byId.get(cursor).parentId;
  }
  return branch.reverse();
}
/** A fork's file is written at once, header included, pointing at its source. */
function writeFork(carried, sourceFile) {
  const fork = { ...freshSession(), parent: sourceFile, entries: carried, persisted: true };
  mkdirSync(path.dirname(fork.file), { recursive: true });
  const lines = [headerOf(fork), ...fork.entries].map((item) => `${JSON.stringify(item)}\n`);
  writeFileSync(fork.file, lines.join(""), { encoding: "utf8", flag: "wx" });
  active = fork;
}

// ---------- JSONL transport (LF only; readline would split on U+2028/U+2029) ----------

let inputBuffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  inputBuffer += chunk;
  let idx = inputBuffer.indexOf("\n");
  while (idx >= 0) {
    const line = inputBuffer.slice(0, idx).replace(/\r$/, "");
    inputBuffer = inputBuffer.slice(idx + 1);
    if (line.trim()) void handleLine(line);
    idx = inputBuffer.indexOf("\n");
  }
});
process.stdin.on("close", () => process.exit(0));

function write(record) {
  process.stdout.write(`${JSON.stringify(record)}\n`);
}
function respond(id, command, data) {
  write({ id, type: "response", command, success: true, ...(data !== undefined ? { data } : {}) });
}
function fail(id, command, error) {
  write({ id, type: "response", command, success: false, error });
}
function emit(event) {
  write(event);
}

// ---------- command handling ----------

let requestSeq = 0;
const scripted = JSON.parse(ENV.FAKE_PI_SCRIPT ?? "[]");
const abortWaiters = [];
/** A long operation (a held compaction) ends only on the abort command. */
function waitForAbort() {
  return new Promise((resolve) => abortWaiters.push(resolve));
}
let running = false;
let state = {
  thinkingLevel: "medium",
  model: models[0],
};
/** `run`: a handled command that starts a run; `dialog`: one that waits on a dialog first. */
const HANDLED = ENV.FAKE_PI_HANDLED ?? "";

async function handleLine(line) {
  let command;
  try {
    command = JSON.parse(line);
  } catch (err) {
    fail(undefined, "parse", `Failed to parse command: ${err.message}`);
    return;
  }
  if (ENV.FAKE_PI_COMMAND_LOG) {
    appendFileSync(ENV.FAKE_PI_COMMAND_LOG, `${JSON.stringify(command)}\n`, "utf8");
  }
  const { id, type } = command;
  if (type === "get_state") {
    respond(id, type, {
      model: state.model,
      thinkingLevel: state.thinkingLevel,
      isStreaming: running,
      isCompacting: false,
      sessionFile: active.file,
      sessionId: active.id,
      ...(active.name ? { sessionName: active.name } : {}),
      autoCompactionEnabled: true,
      messageCount: active.entries.filter((entry) => entry.type === "message").length,
      pendingMessageCount: 0,
    });
    return;
  }
  if (type === "get_available_models") {
    respond(id, type, { models });
    return;
  }
  if (type === "get_available_thinking_levels") {
    respond(id, type, { levels });
    return;
  }
  if (type === "get_session_stats") {
    // pi's own context estimate; `FAKE_PI_CONTEXT_USAGE` says what it answers
    // (tokens may be null, right after a compaction) and nothing means it has none.
    const contextUsage = ENV.FAKE_PI_CONTEXT_USAGE
      ? JSON.parse(ENV.FAKE_PI_CONTEXT_USAGE)
      : undefined;
    respond(id, type, contextUsage ? { contextUsage } : {});
    return;
  }
  if (type === "get_commands") {
    respond(id, type, { commands });
    return;
  }
  if (type === "new_session") {
    active = freshSession();
    respond(id, type, { cancelled: false });
    return;
  }
  if (type === "set_session_name") {
    active.name = command.name;
    appendEntry(makeEntry({ type: "session_info", name: command.name }));
    emit({ type: "session_info_changed", name: command.name });
    respond(id, type);
    return;
  }
  if (type === "set_model") {
    const found = models.find((m) => m.provider === command.provider && m.id === command.modelId);
    if (!found) {
      fail(id, type, `Model not found: ${command.provider}/${command.modelId}`);
      return;
    }
    state.model = found;
    appendEntry(
      makeEntry({ type: "model_change", provider: command.provider, modelId: command.modelId }),
    );
    respond(id, type, found);
    return;
  }
  if (type === "set_thinking_level") {
    // pi clamps to what the model supports (agent-session.js).
    const level = levels.includes(command.level) ? command.level : levels.at(-1);
    if (level !== state.thinkingLevel) {
      state.thinkingLevel = level;
      emit({ type: "thinking_level_changed", level });
    }
    appendEntry(makeEntry({ type: "thinking_level_change", thinkingLevel: level }));
    respond(id, type);
    return;
  }
  if (type === "compact") {
    emit({ type: "compaction_start", reason: "manual" });
    if (ENV.FAKE_PI_COMPACT_FAIL) {
      emit({
        type: "compaction_end",
        reason: "manual",
        aborted: false,
        errorMessage: "Compaction failed: the model refused",
      });
      fail(id, type, "Compaction failed: the model refused");
      return;
    }
    if (ENV.FAKE_PI_COMPACT_HOLD) {
      // A long compaction: only an abort ends it, as a failure.
      void waitForAbort().then(() => {
        emit({ type: "compaction_end", reason: "manual", aborted: true });
        fail(id, type, "Compaction cancelled");
      });
      return;
    }
    const result = {
      summary: command.customInstructions
        ? `compacted: ${command.customInstructions}`
        : "compacted",
      firstKeptEntryId: leafId() ?? "none",
      tokensBefore: 1000,
      estimatedTokensAfter: 300,
    };
    appendEntry(
      makeEntry({
        type: "compaction",
        summary: result.summary,
        firstKeptEntryId: result.firstKeptEntryId,
        tokensBefore: 1000,
      }),
    );
    emit({ type: "compaction_end", reason: "manual", result, aborted: false, willRetry: false });
    respond(id, type, result);
    return;
  }
  if (type === "get_messages") {
    // The working context: what follows the last compaction.
    const lastCompaction = active.entries.map((entry) => entry.type).lastIndexOf("compaction");
    const messages = active.entries
      .slice(lastCompaction + 1)
      .filter((entry) => entry.type === "message")
      .map((entry) => entry.message);
    respond(id, type, { messages });
    return;
  }
  if (type === "get_entries") {
    // `since` is a durable cursor: the entries after it alone, or an error.
    let entries = active.entries;
    if (command.since !== undefined) {
      const sinceIndex = entries.findIndex((entry) => entry.id === command.since);
      if (sinceIndex === -1) {
        fail(id, type, `Entry not found: ${command.since}`);
        return;
      }
      entries = entries.slice(sinceIndex + 1);
    }
    respond(id, type, { entries, leafId: leafId() });
    return;
  }
  if (type === "clone") {
    const leaf = leafId();
    if (!leaf) {
      fail(id, type, "Cannot clone session: no current entry selected");
      return;
    }
    writeFork(branchUpTo(leaf, true), active.file);
    respond(id, type, { cancelled: false });
    return;
  }
  if (type === "fork") {
    // `fork` defaults to position "before": the entry must be a USER message.
    const target = active.entries.find((entry) => entry.id === command.entryId);
    if (!target || target.type !== "message" || target.message?.role !== "user") {
      fail(id, type, "Invalid entry ID for forking");
      return;
    }
    writeFork(branchUpTo(command.entryId, false), active.file);
    respond(id, type, { text: "", cancelled: false });
    return;
  }
  if (type === "clear_queue") {
    respond(id, type, { steering: [], followUp: [] });
    return;
  }
  if (type === "abort") {
    for (const resolve of abortWaiters.splice(0)) resolve();
    running = false;
    respond(id, type);
    return;
  }
  if (type === "prompt" && HANDLED && String(command.message ?? "").startsWith("/review")) {
    await handleHandledCommand(id, command);
    return;
  }
  if (type === "prompt") {
    appendEntry(
      makeEntry({
        type: "message",
        message: { role: "user", content: command.message ?? "", timestamp: Date.now() },
      }),
    );
    running = true;
    respond(id, type, { disposition: "started" });
    void runScenario(command, true);
    return;
  }
  if (type === "extension_ui_response") {
    const waiter = uiWaiters.get(command.id);
    if (waiter) {
      uiWaiters.delete(command.id);
      waiter(command);
    }
    return;
  }
  // Unhandled known commands still answer success so the adapter never hangs.
  respond(id, type, {});
}

/**
 * An extension command (agent-session.js): pi answers `handled` once the
 * handler returned, and the answer describes the prompt only — the handler
 * may have started a run, or still be waiting on a dialog.
 */
async function handleHandledCommand(id, command) {
  if (HANDLED === "dialog") {
    const uiId = `ui-${++requestSeq}`;
    await new Promise((resolve) => {
      uiWaiters.set(uiId, resolve);
      emit({
        type: "extension_ui_request",
        id: uiId,
        method: "select",
        title: "Review which changes?",
        options: ["staged", "everything"],
      });
    });
    respond(id, "prompt", { disposition: "handled" });
    return;
  }
  running = true;
  void runScenario(command);
  respond(id, "prompt", { disposition: "handled" });
}

// ---------- scripted scenarios ----------

const uiWaiters = new Map();

/**
 * pi's dialog methods as rpc-mode.js resolves them: a cancelled dialog is
 * `undefined`, any other answer is the record's `value`.
 */
function dialogValue(record) {
  return record && !record.cancelled && "value" in record ? record.value : undefined;
}

/**
 * The scripted run of one prompt. With `ownMessage` the run opens with the
 * prompt's own user message events, where pi emits them (agent-loop.js:
 * `agent_start`, `turn_start`, then each input message) — the moment an
 * adapter that keys on a user row is waiting for.
 */
async function runScenario(command, ownMessage) {
  // Tool calls streamed via message_update are folded into the next
  // assistant message_end entry, the way pi persists them.
  const seenToolCalls = [];
  try {
    if (ownMessage) {
      const message = { role: "user", content: command.message ?? "", timestamp: Date.now() };
      emit({ type: "message_start", message });
      emit({ type: "message_end", message });
    }
    for (const item of scripted) {
      if (item && typeof item === "object" && !Array.isArray(item)) {
        const dialog = [
          ["$uiSelect", "select"],
          ["$uiInput", "input"],
          ["$uiEditor", "editor"],
        ].find(([key]) => key in item);
        if (dialog) {
          const [key, method] = dialog;
          const spec = item[key] ?? {};
          const uiId = `ui-${++requestSeq}`;
          const record = await new Promise((resolve) => {
            uiWaiters.set(uiId, resolve);
            emit({
              type: "extension_ui_request",
              id: uiId,
              method,
              title: spec.title ?? `${method}?`,
              ...(method === "select" ? { options: spec.options ?? [] } : {}),
              ...(method === "input" && spec.placeholder !== undefined
                ? { placeholder: spec.placeholder }
                : {}),
              ...(method === "editor" && spec.prefill !== undefined
                ? { prefill: spec.prefill }
                : {}),
              ...(spec.timeout ? { timeout: spec.timeout } : {}),
            });
          });
          // What the extension's `await ctx.ui.<method>()` got, as the reply's text.
          emit({
            type: "message_update",
            usage: {},
            assistantMessageEvent: {
              type: "text_delta",
              contentIndex: 0,
              delta: `ui:${method}=${JSON.stringify(dialogValue(record))}`,
            },
          });
          continue;
        }
        if (item["$writeFile"]) {
          const target = item["$writeFile"];
          const filePath = path.isAbsolute(target.path)
            ? target.path
            : path.join(process.cwd(), target.path);
          mkdirSync(path.dirname(filePath), { recursive: true });
          writeFileSync(filePath, target.content ?? "", "utf8");
          continue;
        }
        if (item["$uiConfirm"]) {
          const id = `ui-${++requestSeq}`;
          const record = await new Promise((resolve) => {
            uiWaiters.set(id, resolve);
            emit({
              type: "extension_ui_request",
              id,
              method: "confirm",
              title: item["$uiConfirm"].title ?? "Allow bash?",
              message: item["$uiConfirm"].message ?? `tool call: call_script`,
            });
          });
          // A denial blocks the call: pi reports it as a failed execution.
          if (record && record.confirmed === false) {
            const callId =
              /tool call: (\S+)/.exec(item["$uiConfirm"].message ?? "")?.[1] ?? "call_script";
            emit({
              type: "tool_execution_end",
              toolCallId: callId,
              toolName: "bash",
              result: { content: [{ type: "text", text: "Denied by the user" }] },
              isError: true,
            });
          }
          continue;
        }
        if (item["$waitForAbort"]) {
          await waitForAbort();
          emit({ type: "agent_settled", aborted: true });
          running = false;
          return;
        }
        if (item["$waitForFile"]) {
          const target = path.isAbsolute(item["$waitForFile"])
            ? item["$waitForFile"]
            : path.join(process.cwd(), item["$waitForFile"]);
          while (!existsSync(target)) {
            await delay(10);
          }
          continue;
        }
        if (item["$exit"]) {
          process.exit(item["$exit"].code ?? 137);
        }
      }
      // A pi session event: emit it, and persist message ends / tool ends.
      emit(item);
      // A script may end the run itself: pi sends ONE agent_settled per run,
      // and the finally below must not add a second.
      if (item.type === "agent_settled") running = false;
      if (item.type === "message_update" && item.assistantMessageEvent?.type === "toolcall_end") {
        seenToolCalls.push(item.assistantMessageEvent.toolCall);
      }
      if (item.type === "message_end" && item.message) {
        const message = item.message;
        if (message.role === "assistant" && seenToolCalls.length > 0) {
          message.content = [...(message.content ?? []), ...seenToolCalls];
          seenToolCalls.length = 0;
        }
        // The prompt already persisted its own user entry (handleLine).
        if (message.role !== "user") appendEntry(makeEntry({ type: "message", message }));
      }
      if (item.type === "tool_execution_end") {
        appendEntry(
          makeEntry({
            type: "message",
            message: {
              role: "toolResult",
              toolCallId: item.toolCallId,
              toolName: item.toolName,
              content: item.result?.content ?? [],
              isError: item.isError === true,
              timestamp: Date.now(),
            },
          }),
        );
      }
    }
  } finally {
    if (running) {
      running = false;
      emit({ type: "agent_settled", aborted: false });
    }
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Keep the process alive on an idle stdin.
process.stdin.resume();
