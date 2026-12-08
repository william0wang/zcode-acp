/**
 * pi event → ACP `session/update` mapping for one prompt (ADR-0040).
 *
 * The mapper is stateless across turns except for its tool-call index and
 * failure marker, which the adapter reads at settle time:
 *   - A turn ends ONLY at pi's `agent_settled` — events between `agent_end`
 *     and `agent_settled` (auto-retry, compaction-and-retry) keep it open,
 *     so this mapper never decides completion.
 *   - The failure marker (last assistant `stopReason: "error"`, or an
 *     `auto_retry_end` with `success: false`) is what turns a run into a
 *     rejected prompt instead of a clean `end_turn`.
 */

import { readFile } from "node:fs/promises";
import path from "node:path";

import type { PiConfigOption, PiModelInfo } from "./options.js";

/** Loose shape of one pi session event (pi 1.8.0 docs/json.md). */
export type PiEvent = Record<string, unknown>;

/** One ACP session/update payload, ready for `{sessionId, update}` wrapping. */
export type AcpUpdate = Record<string, unknown>;

interface ToolCallState {
  toolName: string;
  title: string;
  rawInput?: unknown;
  /** write/edit: the file's content before the tool ran. */
  preContent?: string;
  /** write/edit: whether the file existed before the tool ran. */
  preAbsent?: boolean;
}

export interface TurnMapperOptions {
  /** Current config options, for `config_option_update` on level changes. */
  configOptions: () => PiConfigOption[];
  /** The session cwd: relative tool paths resolve against it, not ours. */
  cwd: string;
  /** File reader for the pre/post edit snapshots (tests inject a fake). */
  readFile?: (path: string) => Promise<string>;
  /** The active model's context window in tokens (0/undefined = unknown). */
  contextWindow?: () => number | undefined;
}

/** One prompt's token usage in ACP's spelling (`PromptResponse.usage`): summed over the turn's responses. */
export interface TurnUsage {
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  /** Summed when a provider reports it, null when none did. */
  thoughtTokens: number | null;
  cachedReadTokens: number;
  cachedWriteTokens: number;
}

export class TurnMapper {
  private readonly toolCalls = new Map<string, ToolCallState>();
  private readonly configOptions: () => PiConfigOption[];
  private readonly readFile: (path: string) => Promise<string>;
  private readonly contextWindow: () => number | undefined;
  private readonly cwd: string;
  private runError: string | undefined;
  /** Context tokens of the last response that reported a valid usage. */
  private contextTokens: number | undefined;
  private usage: TurnUsage | null = null;

  constructor(options: TurnMapperOptions) {
    this.configOptions = options.configOptions;
    this.readFile = options.readFile ?? defaultReadFile;
    this.contextWindow = options.contextWindow ?? (() => undefined);
    this.cwd = options.cwd;
  }

  /** The tool name seen for a toolCallId (`tool_execution_start` fires first). */
  toolNameOf(toolCallId: string): string | undefined {
    return this.toolCalls.get(toolCallId)?.toolName;
  }

  /**
   * The run's failure text, when the last assistant message ended in an
   * error or the retries were exhausted. Cleared by a later successful
   * assistant message (a retry that recovered).
   */
  errorText(): string | undefined {
    return this.runError;
  }

  /** A prompt is leaving: its usage sums its own responses alone (a turn spans retries). */
  beginTurn(): void {
    this.usage = null;
  }

  /** The turn's usage once something reported one; absent otherwise — no synthetic zeros. */
  turnUsage(): TurnUsage | null {
    return this.usage;
  }

  /**
   * The context gauge as an ACP `usage_update` — the same two numbers the
   * ZCode engine sends — when both are known. Re-read on demand: the window
   * follows a model switch, the tokens the last response.
   */
  usageUpdate(): AcpUpdate | null {
    const size = this.contextWindow();
    if (this.contextTokens === undefined || !size || size <= 0) return null;
    return { sessionUpdate: "usage_update", used: this.contextTokens, size };
  }

  /** Map one pi event to zero or more ACP updates, in order. */
  async onEvent(event: PiEvent): Promise<AcpUpdate[]> {
    const type = String(event["type"] ?? "");
    switch (type) {
      case "message_update":
        return this.onMessageUpdate(event);
      case "tool_execution_start":
        return [await this.onToolExecutionStart(event)];
      case "tool_execution_update":
        return this.onToolExecutionUpdate(event);
      case "tool_execution_end":
        return [await this.onToolExecutionEnd(event)];
      case "message_end":
        return this.onMessageEnd(event);
      case "compaction_start":
        return [notice("info", "Compacting context…")];
      case "compaction_end": {
        return this.onCompactionEnd(event);
      }
      case "auto_retry_start":
        return [
          notice(
            "warning",
            "pi is retrying",
            `attempt ${String(event["attempt"] ?? "?")}/${String(event["maxAttempts"] ?? "?")}: ` +
              String(event["errorMessage"] ?? "unknown error"),
          ),
        ];
      case "auto_retry_end": {
        if (event["success"] === false) {
          this.runError = String(event["finalError"] ?? "pi gave up retrying");
        }
        return [];
      }
      case "session_info_changed": {
        const name = event["name"];
        // An empty name is pi's clear (session-manager.js): no title, as the
        // listing then falls back to the first message.
        return [
          {
            sessionUpdate: "session_info_update",
            title: typeof name === "string" && name ? name : null,
          },
        ];
      }
      case "thinking_level_changed":
        return [{ sessionUpdate: "config_option_update", configOptions: this.configOptions() }];
      case "extension_error": {
        // A failed extension command still answers its prompt `handled`: without
        // this the failure reads as a successful, empty turn.
        const source = String(event["extensionPath"] ?? "extension");
        return [
          notice(
            "error",
            "Extension error",
            `${source} (${String(event["event"] ?? "?")}): ${String(event["error"] ?? "unknown error")}`,
          ),
        ];
      }
      default:
        return [];
    }
  }

  // ---------- streaming assistant message ----------

  private onMessageUpdate(event: PiEvent): AcpUpdate[] {
    const ae = event["assistantMessageEvent"] as Record<string, unknown> | undefined;
    if (!ae) return [];
    switch (ae["type"]) {
      case "text_delta":
        return [
          {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: String(ae["delta"] ?? "") },
          },
        ];
      case "thinking_delta":
        return [
          {
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: String(ae["delta"] ?? "") },
          },
        ];
      case "toolcall_start": {
        // First sight of a call the assistant is still streaming.
        const id = String(ae["id"] ?? "");
        const toolName = String(ae["toolName"] ?? "tool");
        this.toolCalls.set(id, { toolName, title: toolName });
        return [
          {
            sessionUpdate: "tool_call",
            toolCallId: id,
            title: toolName,
            name: toolName,
            status: "pending",
          },
        ];
      }
      case "toolcall_end": {
        const toolCall = ae["toolCall"] as Record<string, unknown> | undefined;
        if (!toolCall) return [];
        const id = String(toolCall["id"] ?? ae["id"] ?? "");
        const state = this.toolCalls.get(id);
        if (!state) return [];
        state.rawInput = toolCall["arguments"] ?? {};
        this.refreshTitle(state, state.rawInput);
        return [
          {
            sessionUpdate: "tool_call_update",
            toolCallId: id,
            title: state.title,
            rawInput: state.rawInput,
          },
        ];
      }
      default:
        // text_end / thinking_end / done / start: the deltas already carried the content.
        return [];
    }
  }

  // ---------- tool execution ----------

  private async onToolExecutionStart(event: PiEvent): Promise<AcpUpdate> {
    const id = String(event["toolCallId"] ?? "");
    const toolName = String(event["toolName"] ?? "tool");
    const args = (event["args"] ?? {}) as Record<string, unknown>;
    let state = this.toolCalls.get(id);
    if (!state) {
      // pi can start executing without a streamed toolcall block.
      state = { toolName, title: toolName };
      this.toolCalls.set(id, state);
    }
    state.rawInput = args;
    this.refreshTitle(state, args);
    const kind = toolKind(toolName);
    const update: AcpUpdate = {
      sessionUpdate: "tool_call_update",
      toolCallId: id,
      kind,
      status: "in_progress",
      title: state.title,
      rawInput: args,
    };
    const filePath = this.toolPath(args["path"]);
    if (filePath && (toolName === "write" || toolName === "edit")) {
      // Snapshot BEFORE the tool runs so the end can produce a diff.
      const snapshot = await readSnapshot(filePath, this.readFile);
      state.preAbsent = snapshot.absent;
      state.preContent = snapshot.content;
      update["locations"] = [locationFor(filePath, args)];
    } else if (filePath) {
      update["locations"] = [locationFor(filePath, args)];
    }
    return update;
  }

  private onToolExecutionUpdate(event: PiEvent): AcpUpdate[] {
    const id = String(event["toolCallId"] ?? "");
    const toolName = String(event["toolName"] ?? "");
    const partial = event["partialResult"] as Record<string, unknown> | undefined;
    // Only bash streams output today; the brief scopes streamed content to it.
    if (!partial || toolName !== "bash") return [];
    const text = resultText(partial);
    if (!text) return [];
    return [
      {
        sessionUpdate: "tool_call_update",
        toolCallId: id,
        status: "in_progress",
        content: [{ type: "content", content: { type: "text", text } }],
      },
    ];
  }

  private async onToolExecutionEnd(event: PiEvent): Promise<AcpUpdate> {
    const id = String(event["toolCallId"] ?? "");
    const toolName = String(event["toolName"] ?? "tool");
    const result = event["result"] as Record<string, unknown> | undefined;
    const isError = event["isError"] === true;
    const state = this.toolCalls.get(id);
    const update: AcpUpdate = {
      sessionUpdate: "tool_call_update",
      toolCallId: id,
      status: isError ? "failed" : "completed",
      rawOutput: result ?? null,
    };
    const filePath =
      state && (toolName === "write" || toolName === "edit")
        ? this.toolPath(statePath(state, result))
        : undefined;
    if (filePath && !isError) {
      const updateWithDiff = await this.diffContent(state!, filePath);
      if (updateWithDiff) return { ...update, content: updateWithDiff };
    }
    const text =
      (isError ? String(event["errorMessage"] ?? "") : "") || (result ? resultText(result) : "");
    return {
      ...update,
      ...(text ? { content: [{ type: "content", content: { type: "text", text } }] } : {}),
    };
  }

  /** `{type:"diff"}` content for a completed write/edit, or null when no diff can be built. */
  private async diffContent(state: ToolCallState, filePath: string): Promise<AcpUpdate[] | null> {
    let newContent: string;
    try {
      newContent = await this.readFile(filePath);
    } catch {
      return null; // file vanished: fall back to the result text
    }
    const before = state.preAbsent ? null : (state.preContent ?? "");
    if (newContent === (before ?? "")) return null; // nothing changed
    return [{ type: "diff", path: filePath, oldText: before, newText: newContent }];
  }

  // ---------- messages / compaction ----------

  private onMessageEnd(event: PiEvent): AcpUpdate[] {
    const message = event["message"] as Record<string, unknown> | undefined;
    if (!message || message["role"] !== "assistant") return [];
    if (message["stopReason"] === "error") {
      this.runError = String(message["errorMessage"] ?? "pi reported an error");
    } else {
      // A retry that recovered clears the marker from the failed attempt.
      this.runError = undefined;
    }
    this.addTurnUsage(message);
    // The gauge follows the last response that describes the context.
    const context = contextTokensOf(message);
    if (context === undefined) return [];
    this.contextTokens = context;
    const update = this.usageUpdate();
    return update ? [update] : [];
  }

  private onCompactionEnd(event: PiEvent): AcpUpdate[] {
    if (event["aborted"] === true) {
      return [notice("warning", "Compaction cancelled")];
    }
    const errorMessage = event["errorMessage"];
    if (typeof errorMessage === "string" && errorMessage) {
      // A /compact's own failure is reported by its rejected prompt (agent.ts).
      return event["reason"] === "manual"
        ? []
        : [notice("error", "Compaction failed", errorMessage)];
    }
    const result = event["result"] as Record<string, unknown> | undefined;
    const description =
      result && typeof result["tokensBefore"] === "number"
        ? `tokens ${String(result["tokensBefore"])} → ~${String(result["estimatedTokensAfter"] ?? "?")}`
        : undefined;
    // The last response's usage still describes the pre-compaction context;
    // pi's own estimate of what remains is the closer number until the next
    // response reports a real one.
    const after = result?.["estimatedTokensAfter"];
    if (typeof after === "number" && after > 0) this.contextTokens = after;
    const update = this.usageUpdate();
    const compacted = notice("info", "Context compacted", description);
    return update ? [compacted, update] : [compacted];
  }

  /** Add one response's usage to the turn's sums; a response without usage adds nothing. */
  private addTurnUsage(message: Record<string, unknown>): void {
    const usage = usageOf(message);
    if (!usage || totalTokensOf(usage) <= 0) return;
    const num = (key: string): number =>
      typeof usage[key] === "number" ? (usage[key] as number) : 0;
    const thought = typeof usage["reasoning"] === "number" ? (usage["reasoning"] as number) : null;
    const soFar = this.usage;
    this.usage = {
      totalTokens: (soFar?.totalTokens ?? 0) + num("totalTokens"),
      inputTokens: (soFar?.inputTokens ?? 0) + num("input"),
      outputTokens: (soFar?.outputTokens ?? 0) + num("output"),
      thoughtTokens:
        thought === null ? (soFar?.thoughtTokens ?? null) : (soFar?.thoughtTokens ?? 0) + thought,
      cachedReadTokens: (soFar?.cachedReadTokens ?? 0) + num("cacheRead"),
      cachedWriteTokens: (soFar?.cachedWriteTokens ?? 0) + num("cacheWrite"),
    };
  }

  private refreshTitle(state: ToolCallState, input: unknown): void {
    const args = (input ?? {}) as Record<string, unknown>;
    const command = typeof args["command"] === "string" ? args["command"] : undefined;
    const filePath = this.toolPath(args["path"]);
    if (state.toolName === "bash" && command) state.title = command;
    else if (filePath) state.title = filePath;
  }

  /** pi's file tools may carry a relative path; it resolves against the session cwd. */
  private toolPath(value: unknown): string | undefined {
    if (typeof value !== "string" || !value) return undefined;
    return path.isAbsolute(value) ? value : path.resolve(this.cwd, value);
  }
}

// ---------- helpers ----------

/** Model listing shared by the agent's session setup (loose pi Model shape). */
export function modelsOf(payload: unknown): PiModelInfo[] {
  const models = (payload as { models?: unknown })?.models;
  if (!Array.isArray(models)) return [];
  return models.flatMap((model) => {
    const record = (model ?? {}) as Record<string, unknown>;
    if (typeof record["id"] !== "string" || typeof record["provider"] !== "string") return [];
    return [
      {
        id: record["id"],
        provider: record["provider"],
        ...(typeof record["name"] === "string" ? { name: record["name"] } : {}),
        ...(positiveNumber(record["contextWindow"])
          ? { contextWindow: record["contextWindow"] }
          : {}),
      },
    ];
  });
}

/** A pi assistant message's usage, when it carries one (pi-ai `Usage`). */
function usageOf(message: Record<string, unknown>): Record<string, unknown> | undefined {
  const usage = message["usage"];
  return usage && typeof usage === "object" ? (usage as Record<string, unknown>) : undefined;
}

/** pi's `calculateContextTokens`: the provider's total, else its four buckets summed. */
function totalTokensOf(usage: Record<string, unknown>): number {
  const num = (key: string): number =>
    typeof usage[key] === "number" ? (usage[key] as number) : 0;
  return num("totalTokens") || num("input") + num("output") + num("cacheRead") + num("cacheWrite");
}

function positiveNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/**
 * The context an assistant response found itself in — the number pi's own
 * footer shows. An aborted, an error or an all-zero response says nothing
 * about the context (pi's `getAssistantUsage` rule) and reports none.
 */
export function contextTokensOf(message: Record<string, unknown>): number | undefined {
  if (message["stopReason"] === "error" || message["stopReason"] === "aborted") return undefined;
  const usage = usageOf(message);
  if (!usage) return undefined;
  const tokens = totalTokensOf(usage);
  return tokens > 0 ? tokens : undefined;
}

/** Tool kind per ACP: read→read, write/edit→edit, bash→execute, else other. */
export function toolKind(toolName: string): "read" | "edit" | "execute" | "other" {
  if (toolName === "read") return "read";
  if (toolName === "write" || toolName === "edit") return "edit";
  if (toolName === "bash") return "execute";
  return "other";
}

function notice(severity: string, title: string, description?: string): AcpUpdate {
  return {
    sessionUpdate: "notice",
    severity,
    title,
    ...(description ? { description } : {}),
  };
}

function locationFor(filePath: string, args: Record<string, unknown>): Record<string, unknown> {
  return {
    path: filePath,
    ...(typeof args["line"] === "number" ? { line: args["line"] } : {}),
  };
}

function statePath(
  state: ToolCallState,
  result: Record<string, unknown> | undefined,
): string | undefined {
  const input = (state.rawInput ?? {}) as Record<string, unknown>;
  if (typeof input["path"] === "string") return input["path"];
  const details = (result?.["details"] ?? {}) as Record<string, unknown>;
  return typeof details["path"] === "string" ? details["path"] : undefined;
}

/** Concatenated text of a pi result/partial result's text blocks. */
export function resultText(result: Record<string, unknown> | undefined): string {
  if (!result) return "";
  const content = result["content"];
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((block) => {
      const record = (block ?? {}) as Record<string, unknown>;
      return record["type"] === "text" && typeof record["text"] === "string"
        ? [record["text"]]
        : [];
    })
    .join("\n");
}

/**
 * Map a session's messages (the active branch of a `get_entries` reply — see
 * {@link branchMessages}) to replay updates (ACP `session/load`): user /
 * assistant text, one thought chunk per thinking block, and tool calls WITH
 * their arguments followed by the result (pi-acp #185 lost the arguments).
 */
export function replayMessages(messages: unknown): AcpUpdate[] {
  const updates: AcpUpdate[] = [];
  if (!Array.isArray(messages)) return updates;
  /** toolCallId → the pending replayed call awaiting its result. */
  const pending = new Map<string, { toolName: string; kind: string; title: string }>();
  for (const message of messages) {
    const record = (message ?? {}) as Record<string, unknown>;
    const role = record["role"];
    if (role === "user") {
      const text = replayUserText(record);
      if (text) updates.push(chunkUpdate("user_message_chunk", text));
      continue;
    }
    if (role === "assistant") {
      for (const block of Array.isArray(record["content"]) ? record["content"] : []) {
        const item = (block ?? {}) as Record<string, unknown>;
        if (item["type"] === "text" && typeof item["text"] === "string" && item["text"]) {
          updates.push(chunkUpdate("agent_message_chunk", item["text"]));
        } else if (item["type"] === "thinking") {
          const text = typeof item["thinking"] === "string" ? item["thinking"] : "";
          if (text) updates.push(chunkUpdate("agent_thought_chunk", text));
        } else if (item["type"] === "toolCall") {
          const id = String(item["id"] ?? "");
          const toolName = String(item["name"] ?? "tool");
          const args = item["arguments"] ?? {};
          const state: ToolCallState = { toolName, title: toolName };
          refreshTitleOf(state, args);
          pending.set(id, { toolName, kind: toolKind(toolName), title: state.title });
          updates.push({
            sessionUpdate: "tool_call",
            toolCallId: id,
            title: state.title,
            name: toolName,
            kind: toolKind(toolName),
            status: "completed",
            rawInput: args,
          });
        }
      }
      continue;
    }
    if (role === "toolResult") {
      const id = String(record["toolCallId"] ?? "");
      const text = resultText(record);
      updates.push({
        sessionUpdate: "tool_call_update",
        toolCallId: id,
        status: record["isError"] === true ? "failed" : "completed",
        ...(text ? { content: [{ type: "content", content: { type: "text", text } }] } : {}),
        rawOutput: record,
        ...(pending.has(id) ? { title: pending.get(id)!.title, kind: pending.get(id)!.kind } : {}),
      });
      pending.delete(id);
      continue;
    }
  }
  return updates;
}

/**
 * The messages of a `get_entries` reply's ACTIVE branch: every `message`
 * entry from the root to `leafId` along `parentId`. `get_entries` holds the
 * whole append-only tree — pre-compaction history and abandoned branches
 * included — where `get_messages` is only pi's working context (pi 1.8.0
 * truncates it at the last compaction).
 */
export function branchMessages(entriesReply: unknown): unknown[] {
  const reply = (entriesReply ?? {}) as { entries?: unknown; leafId?: unknown };
  const entries = Array.isArray(reply["entries"]) ? reply["entries"] : [];
  const byId = new Map<string, Record<string, unknown>>();
  for (const entry of entries) {
    const record = (entry ?? {}) as Record<string, unknown>;
    if (typeof record["id"] === "string") byId.set(record["id"], record);
  }
  const branch: Array<Record<string, unknown>> = [];
  const seen = new Set<string>();
  let cursor = typeof reply["leafId"] === "string" ? reply["leafId"] : null;
  while (cursor && !seen.has(cursor)) {
    const entry = byId.get(cursor);
    if (!entry) break;
    seen.add(cursor);
    branch.push(entry);
    cursor = typeof entry["parentId"] === "string" ? entry["parentId"] : null;
  }
  return branch
    .reverse()
    .filter((entry) => entry["type"] === "message")
    .map((entry) => entry["message"]);
}

function refreshTitleOf(state: ToolCallState, input: unknown): void {
  const args = (input ?? {}) as Record<string, unknown>;
  if (state.toolName === "bash" && typeof args["command"] === "string")
    state.title = args["command"];
  else if (typeof args["path"] === "string") state.title = args["path"];
}

function replayUserText(record: Record<string, unknown>): string {
  const content = record["content"];
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((block) => {
      const item = (block ?? {}) as Record<string, unknown>;
      return item["type"] === "text" && typeof item["text"] === "string" ? [item["text"]] : [];
    })
    .join("\n");
}

function chunkUpdate(
  kind: "user_message_chunk" | "agent_message_chunk" | "agent_thought_chunk",
  text: string,
): AcpUpdate {
  return { sessionUpdate: kind, content: { type: "text", text } };
}

async function defaultReadFile(filePath: string): Promise<string> {
  return readFile(filePath, "utf8");
}

/** Read the pre-edit snapshot: absent file = empty content. */
async function readSnapshot(
  filePath: string,
  readFile: (path: string) => Promise<string>,
): Promise<{ absent: boolean; content: string }> {
  try {
    return { absent: false, content: await readFile(filePath) };
  } catch {
    return { absent: true, content: "" };
  }
}
