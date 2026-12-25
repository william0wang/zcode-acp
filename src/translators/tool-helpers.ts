/**
 * Tool translation helpers: kind mapping, input summary, result-content
 * shaping, diff parsing, location extraction, exit-code extraction, error
 * rendering.
 *
 * These are pure functions shared by `EventTranslator` (event-stream path) and
 * `ProjectionDiffer` (snapshot path) so both render the same titles/content for
 * the same tool.
 */

import type {
  ToolCallContent,
  ToolCallLocation,
  ToolCallStatus,
  ToolKind,
} from "@agentclientprotocol/sdk/unstable";

/** zcode toolName → ACP ToolKind. Keys are case-duplicated for safety. */
export const TOOL_KIND_MAP: Record<string, ToolKind> = {
  Bash: "execute",
  bash: "execute",
  Edit: "edit",
  Write: "edit",
  edit: "edit",
  write: "edit",
  Read: "read",
  read: "read",
  Grep: "search",
  grep: "search",
  Glob: "search",
  WebFetch: "fetch",
  WebSearch: "fetch",
  web_search: "fetch",
  // Sub-agent dispatch (zcode toolName="Agent", not Task). Deliberately NOT
  // "execute" so the editor shows a generic call card rather than a shell.
  Agent: "other",
  Task: "other",
  // Dynamic-workflow launch (3.14+): a structured multi-step run, not a shell
  // call — "other" keeps the generic card the workflow progress poller appends
  // its tool_call_update lines onto (snapshot path already defaults to other).
  CreateWorkflow: "other",
};

/**
 * Return a non-blank upstream tool name verbatim, or `undefined` when missing
 * or whitespace-only. Display-only fallbacks ("unknown", "other") live only in
 * titles, never in `ToolCallNewEvent.tool` or ACP `ToolCall.name`.
 */
export function validToolName(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  return raw;
}

/**
 * zcode store/event tool status → ACP ToolCallStatus. Shared by the snapshot
 * (ProjectionDiffer) and history-replay paths so both spell in_progress /
 * failed identically — the raw backend spellings ("running"/"error") are not
 * valid ACP statuses.
 */
export const TOOL_STATUS_MAP: Record<string, ToolCallStatus> = {
  pending: "pending",
  running: "in_progress",
  completed: "completed",
  error: "failed",
};

/** Max length for single-field title summaries (not Bash command — kept full). */
const SUMMARY_MAX = 60;
/** Max length for rendered result output. */
const OUTPUT_MAX = 2000;

/**
 * Extract a one-line summary from a tool's input object (used for the ACP
 * ToolCall `title`). Priority: command / description / query / file_path /
 * path / pattern / prompt. Bash `command` is NOT truncated (Zed's terminal
 * card needs the full command); other fields truncate to SUMMARY_MAX. Falls
 * back to compact JSON, then String(input). Returns "" for empty input.
 */
export function summarizeToolInput(_toolName: string, inp: unknown): string {
  if (inp == null) return "";
  if (typeof inp === "object" && !Array.isArray(inp)) {
    const obj = inp as Record<string, unknown>;
    for (const k of ["command", "description", "query", "file_path", "path", "pattern", "prompt"]) {
      const v = obj[k];
      if (v) {
        // Bash command: full (matches reference impl; Zed terminal card needs full command).
        if (k === "command") return String(v);
        return String(v).slice(0, SUMMARY_MAX);
      }
    }
    try {
      return JSON.stringify(obj).slice(0, SUMMARY_MAX);
    } catch {
      return String(inp).slice(0, SUMMARY_MAX);
    }
  }
  return String(inp).slice(0, SUMMARY_MAX);
}

/**
 * Render a tool result/progress output into a readable string. The zcode
 * standard result structure is `{success, content, perf:{...}}`; the `content`
 * field is the actual command output the user cares about. On `success:false`
 * with empty content, prefix the error/message. Other shapes fall back to JSON.
 */
export function renderToolOutput(output: unknown): string {
  if (output == null) return "";
  if (typeof output === "string") return output.slice(0, OUTPUT_MAX);
  if (typeof output === "object") {
    if (!Array.isArray(output)) {
      const obj = output as Record<string, unknown>;
      const content = obj["content"];
      if (typeof content === "string" && content) return content.slice(0, OUTPUT_MAX);
      if (obj["success"] === false) {
        const err = String(obj["error"] ?? obj["message"] ?? "");
        if (err) return `[failed] ${err.slice(0, OUTPUT_MAX)}`;
      }
      try {
        return JSON.stringify(obj).slice(0, OUTPUT_MAX);
      } catch {
        return String(output).slice(0, OUTPUT_MAX);
      }
    }
    try {
      return JSON.stringify(output).slice(0, OUTPUT_MAX);
    } catch {
      return String(output).slice(0, OUTPUT_MAX);
    }
  }
  return String(output).slice(0, OUTPUT_MAX);
}

/**
 * ZCode's command outcome can fail even when the outer tool result succeeds.
 */
export function bashResultOutcome(resultPayload: unknown, isError = false) {
  const obj = (
    resultPayload && typeof resultPayload === "object" && !Array.isArray(resultPayload)
      ? resultPayload
      : {}
  ) as {
    success?: unknown;
    perf?: {
      exitCode?: unknown;
      detail?: {
        kind?: unknown;
        command?: { exitCode?: unknown; timedOut?: unknown; status?: unknown };
      };
    };
  };
  const detail = obj.perf?.detail;
  const command = detail?.kind === "command" ? detail.command : undefined;
  const nestedCode = command?.exitCode;
  const legacyCode = obj.perf?.exitCode;
  const code =
    typeof nestedCode === "number" && Number.isInteger(nestedCode)
      ? nestedCode
      : typeof legacyCode === "number" && Number.isInteger(legacyCode)
        ? legacyCode
        : undefined;
  const failed =
    isError ||
    obj.success === false ||
    command?.timedOut === true ||
    command?.status === "failed" ||
    (code !== undefined && code !== 0);
  return { exitCode: code ?? (failed ? 1 : 0), failed };
}

export function extractExitCode(resultPayload: unknown, isError = false): number {
  return bashResultOutcome(resultPayload, isError).exitCode;
}

/**
 * Build ACP `ToolCallContent[]` (type:"content") from a result, for display in
 * the editor's tool card. Error → code fence; Read → plain text; Bash →
 * `console` code block; default → plain text. Returns [] when there's no text
 * (caller skips to avoid clobbering rawOutput).
 *
 * Edit/Write are NOT handled here — their diff is dispatched separately from
 * `session/messages` metadata (more timely and reliable).
 */
export function buildResultContent(
  toolName: string,
  resultPayload: unknown,
  isError = false,
): ToolCallContent[] {
  let text = "";
  if (resultPayload && typeof resultPayload === "object" && !Array.isArray(resultPayload)) {
    const obj = resultPayload as Record<string, unknown>;
    const c = obj["content"];
    if (typeof c === "string" && c) {
      text = c;
    } else if (obj["success"] === false) {
      text = String(obj["error"] ?? obj["message"] ?? "");
    } else if (c == null) {
      try {
        text = JSON.stringify(obj);
      } catch {
        text = String(resultPayload);
      }
    }
  } else if (typeof resultPayload === "string") {
    text = resultPayload;
  } else if (resultPayload != null) {
    try {
      text = JSON.stringify(resultPayload);
    } catch {
      text = String(resultPayload);
    }
  }

  if (!text || !text.trim()) return [];
  text = text.slice(0, OUTPUT_MAX);

  if (isError) {
    return [{ type: "content", content: { type: "text", text: "```\n" + text + "\n```" } }];
  }
  if (toolName === "Read" || toolName === "read") {
    return [{ type: "content", content: { type: "text", text } }];
  }
  if (toolName === "Bash" || toolName === "bash") {
    return [
      {
        type: "content",
        content: { type: "text", text: "```console\n" + text.trimEnd() + "\n```" },
      },
    ];
  }
  return [{ type: "content", content: { type: "text", text } }];
}

interface StructuredPatchHunk {
  oldStart?: number;
  oldLines?: number;
  newStart?: number;
  newLines?: number;
  lines?: string[];
}

interface FileDiffDisplay {
  kind?: string;
  filePath?: string;
  structuredPatch?: StructuredPatchHunk[];
}

/**
 * Build ACP `ToolCallContent[]` with the "diff" variant from a tool part's
 * `metadata.display` (kind:"file_diff"). Each hunk → one
 * `{type:"diff", path, oldText, newText}` where the texts are the old/new
 * line sets (not unified-diff strings). Empty `oldText` → null (new-file
 * convention). Returns [] when display isn't a file_diff or has no patches.
 *
 * Each block also carries the hunk's `oldStart` / `newStart` (1-based; 0 on
 * the old side of a new file): the V2 face renders its `git_patch` at the
 * line the backend reported, and a hunk that only inserts lines into an
 * existing file is told apart from a new file by them.
 */
export function buildDiffContent(display: unknown): ToolCallContent[] {
  if (!display || typeof display !== "object" || Array.isArray(display)) return [];
  const d = display as FileDiffDisplay;
  if (d.kind !== "file_diff") return [];
  const filePath = d.filePath ?? "";
  const patches = d.structuredPatch ?? [];
  if (!filePath || patches.length === 0) return [];

  const content: ToolCallContent[] = [];
  for (const hunk of patches) {
    const oldLines: string[] = [];
    const newLines: string[] = [];
    for (const hl of hunk.lines ?? []) {
      if (typeof hl !== "string") continue;
      if (hl.startsWith("-")) {
        oldLines.push(hl.slice(1));
      } else if (hl.startsWith("+")) {
        newLines.push(hl.slice(1));
      } else {
        // Context line (leading " " or no prefix) → both sides.
        const ctx = hl.startsWith(" ") ? hl.slice(1) : hl;
        oldLines.push(ctx);
        newLines.push(ctx);
      }
    }
    if (oldLines.length > 0 || newLines.length > 0) {
      // A hunk that names no position keeps the new-file convention when it
      // has no old side, and starts at line 1 otherwise.
      const position = (n: unknown, noOldSide: number): number =>
        typeof n === "number" && Number.isInteger(n) && n >= 0 ? n : noOldSide;
      content.push({
        type: "diff",
        path: filePath,
        oldText: oldLines.length > 0 ? oldLines.join("\n") : null,
        newText: newLines.join("\n"),
        oldStart: position(hunk.oldStart, oldLines.length === 0 ? 0 : 1),
        newStart: position(hunk.newStart, 1),
      } as ToolCallContent);
    }
  }
  return content;
}

/**
 * Extract ACP `ToolCallLocation[]` ({path, line?}) for deep-linking. Edit/Write
 * completion prefers the diff display's `newStart` (precise change line); other
 * tools derive from input (Read → file_path+offset, Glob/Grep → search dir).
 */
export function extractLocations(
  toolName: string,
  inp: unknown,
  display?: unknown,
): ToolCallLocation[] {
  // 1. Edit/Write completion: prefer diff display's filePath + newStart.
  if (display && typeof display === "object" && !Array.isArray(display)) {
    const d = display as FileDiffDisplay;
    if (d.kind === "file_diff") {
      const fp = d.filePath ?? "";
      const patches = d.structuredPatch ?? [];
      if (fp && patches.length > 0) {
        const locs: ToolCallLocation[] = [];
        for (const hunk of patches) {
          if (typeof hunk.newStart === "number") {
            locs.push({ path: fp, line: hunk.newStart });
          }
        }
        return locs.length > 0 ? locs : fp ? [{ path: fp }] : [];
      }
    }
  }

  // 2. Derive from input by tool type.
  if (!inp || typeof inp !== "object" || Array.isArray(inp)) return [];
  const obj = inp as Record<string, unknown>;
  if (toolName === "Read" || toolName === "read") {
    const fp = String(obj["file_path"] ?? obj["path"] ?? "");
    if (fp) {
      const offset = obj["offset"];
      return [{ path: fp, line: typeof offset === "number" ? offset : 1 }];
    }
  } else if (
    toolName === "Write" ||
    toolName === "write" ||
    toolName === "Edit" ||
    toolName === "edit"
  ) {
    const fp = String(obj["file_path"] ?? obj["path"] ?? "");
    if (fp) return [{ path: fp }];
  } else if (
    toolName === "Glob" ||
    toolName === "glob" ||
    toolName === "Grep" ||
    toolName === "grep"
  ) {
    const p = String(obj["path"] ?? obj["file_path"] ?? "");
    if (p) return [{ path: p }];
  }
  return [];
}

/**
 * Structured sub-agent metadata extracted from an Agent/Task tool result's
 * content. The zcode backend appends these as plain-text markers at the end of
 * the result content (e.g. `agentId: agent_xxx (use SendMessage ...)` and
 * `<usage>subagent_tokens: 40904\ntool_uses: 1\nduration_ms: 10559</usage>`).
 * Editors can use the parsed fields to badge the tool card; the raw content is
 * left intact for the user-facing text.
 */
export interface SubagentMetadata {
  agentId?: string;
  background?: boolean;
  tokens?: number;
  toolUses?: number;
  durationMs?: number;
}

const AGENT_ID_RE = /agentId:\s*(agent_[A-Za-z0-9-]+)/;
// <usage>subagent_tokens: 40904\ntool_uses: 1\nduration_ms: 10559</usage>
const USAGE_RE =
  /<usage>\s*subagent_tokens:\s*(\d+)\s*tool_uses:\s*(\d+)\s*duration_ms:\s*(\d+)\s*<\/usage>/;
const BACKGROUND_RE = /\b(background(ed)?|async_launched|backgroundTaskId)\b/i;

/**
 * Parse sub-agent metadata markers from an Agent/Task result content string.
 * Returns null when no sub-agent markers are present (so non-Agent results
 * short-circuit cheaply). The content may be a JSON string (the backend wraps
 * the result) or plain text — both shapes are handled.
 */
export function parseSubagentMetadata(rawContent: unknown): SubagentMetadata | null {
  let text: string;
  if (typeof rawContent === "string") {
    text = rawContent;
  } else if (rawContent && typeof rawContent === "object" && !Array.isArray(rawContent)) {
    const c = (rawContent as Record<string, unknown>)["content"];
    if (typeof c !== "string") return null;
    text = c;
  } else {
    return null;
  }
  if (!text.includes("agentId:") && !text.includes("<usage>")) return null;

  const meta: SubagentMetadata = {};
  const aid = text.match(AGENT_ID_RE);
  if (aid) meta.agentId = aid[1];
  const usage = text.match(USAGE_RE);
  if (usage) {
    meta.tokens = Number(usage[1]);
    meta.toolUses = Number(usage[2]);
    meta.durationMs = Number(usage[3]);
  }
  if (BACKGROUND_RE.test(text)) meta.background = true;
  // Require at least one recognised field, else treat as non-subagent.
  if (meta.agentId === undefined && meta.tokens === undefined) return null;
  return meta;
}

/** Render a turn.failed error object into a readable single-line string. */
export function formatTurnError(error: unknown): string {
  if (!error || typeof error !== "object" || Array.isArray(error)) return "";
  const e = error as Record<string, unknown>;
  const code = String(e["code"] ?? "").trim();
  const message = String(e["message"] ?? "").trim();
  const detail = String(e["detail"] ?? "").trim();
  const etype = String(e["type"] ?? "").trim();

  const parts: string[] = [];
  if (code) parts.push(code);
  if (message) parts.push(message);
  if (parts.length === 0 && etype) parts.push(etype);
  let out = parts.join(" ");

  if (detail) {
    const firstDetail = detail.split("\n")[0]?.trim() ?? "";
    if (firstDetail && !out.includes(firstDetail)) {
      const trimmed = firstDetail.length > 160 ? firstDetail.slice(0, 160) + "..." : firstDetail;
      out = out ? `${out} (${trimmed})` : trimmed;
    }
  }
  return out;
}

/**
 * `turn.failed` error `code`/`type` values that represent a transient failure
 * the bridge can retry (provider network blip, rate limit, brief outage). The
 * real cause usually lives under `error.cause` — the top-level code is almost
 * always the generic `UNKNOWN_ERROR` wrapper ("Turn execution failed"), so
 * matching the top level alone would misclassify every failure as fatal.
 */
const TRANSIENT_CAUSE_CODES = new Set([
  "model_request_failed",
  "invalid_model_request", // provider rejected the request — often plan/quota or brief provider-side rejection
  "model_rate_limited",
  "provider_not_configured",
  "rate_limit",
  "timeout",
  "ECONNRESET",
  "ETIMEDOUT",
  "ENOTFOUND",
  "fetch_failed",
]);

/**
 * Lowercased substrings that, when found in a turn.failed error message,
 * indicate a transient network/provider issue. Acts as a fallback when the
 * structured `code` is absent or unrecognised but the message clearly points
 * at a recoverable condition.
 */
const TRANSIENT_MSG_KEYWORDS = [
  "network",
  "connection",
  "timeout",
  "timed out",
  "econnreset",
  "enotfound",
  "etimedout",
  "temporarily unavailable",
  "service unavailable",
  "rejected the model request",
  "provider rejected",
  "retry",
];

/**
 * Whether a `turn.failed` error object represents a transient failure worth
 * retrying. Inspects `error.cause` first (the structured root cause), then
 * falls back to the top-level error fields.
 */
export function isTransientTurnError(error: unknown): boolean {
  if (!error || typeof error !== "object" || Array.isArray(error)) return false;
  const e = error as Record<string, unknown>;
  const cause = e["cause"];
  // Prefer the nested cause; only fall back to the top-level wrapper when no
  // cause object is present.
  return matchesTransient(cause) || (cause === undefined && matchesTransient(e));
}

/**
 * `turn.failed` cause codes that mark a provider/gateway REQUEST failure.
 * The upstream classifier emits these for 4xx/5xx/unknown provider answers
 * and usually marks them `retryable: false` — but that verdict judges the
 * REQUEST shape ("a 400 is deterministic"), not the gateway's health. Relay
 * gateways break the assumption: a forwarding blip surfaces as a one-shot
 * 400/invalid shape on a request the same session accepts moments later
 * (observed 2026-10-28: a local OpenAI-compatible relay intermittently
 * answered 400 invalid_request_error mid-conversation; resending succeeded).
 * The bridge gives these shapes a bounded resend even when marked
 * non-retryable. Quota (`model_rate_limited` — owned by the quota-resume
 * machinery), context-window and model-not-found failures are deliberately
 * absent: retrying those is pure waste or fights a dedicated mechanism.
 */
const GATEWAY_BLIP_CAUSE_CODES = new Set([
  "model_request_failed",
  "invalid_model_request",
  "provider_not_configured",
]);

/**
 * Whether a `turn.failed` error object is a provider/gateway request failure
 * worth a bounded resend even when the upstream classifier marked it
 * non-retryable. `context.retryable === false` is deliberately ignored: the
 * classifier cannot distinguish a relay's transient fault from a genuinely
 * malformed request, and a couple of cheap resends cost far less than a
 * session hard-stopped mid-conversation.
 */
export function isGatewayBlipTurnError(error: unknown): boolean {
  if (!error || typeof error !== "object" || Array.isArray(error)) return false;
  const e = error as Record<string, unknown>;
  const cause = e["cause"];
  // Same shape contract as isTransientTurnError: the recoverable cause lives
  // under `error.cause`; the top level is only a fallback when absent.
  if (cause !== undefined) return matchesGatewayBlip(cause);
  return matchesGatewayBlip(e);
}

function matchesGatewayBlip(node: unknown): boolean {
  if (!node || typeof node !== "object" || Array.isArray(node)) return false;
  const code = String((node as Record<string, unknown>)["code"] ?? "").trim();
  return code !== "" && GATEWAY_BLIP_CAUSE_CODES.has(code);
}

/**
 * Provider business codes that mean the request was refused by the provider's
 * content-safety check (bigmodel 1301, "系统检测到输入或生成内容可能包含不安全或
 * 敏感内容"). Upstream leaves 1301 out of its business-code table, so it
 * reaches the wire as an `unknown_error` whose `code` IS the business code
 * (error-payload.ts `selectErrorCode` promotes `providerCode`); a stream the
 * provider ends on its filter carries upstream's own `reason:
 * "content_filter"` marker instead (model-errors.ts
 * `createContentFilteredModelResultError`).
 *
 * Both are a verdict about the CONTENT, not the transport: every later turn
 * of the conversation re-sends the same context, so a resend can only be
 * refused again (observed 2026-11-27: an 80-minute turn died on 1301
 * mid-flight and the next five prompts of that conversation failed the same
 * way within seconds each).
 */
const CONTENT_BLOCKED_PROVIDER_CODES = new Set(["1301"]);
const CONTENT_FILTER_REASON = "content_filter";
/** Explicit `[<business code>]` bracket the provider text carries itself. */
const CONTENT_BLOCKED_CODE_BRACKET = /^\s*\[1301\]/;

/**
 * Whether a `turn.failed` error object is a provider content-safety refusal.
 * Read by shape across the flat wire form and the nested `cause`/`context`
 * spellings other failure paths use — never by class identity.
 */
export function isContentBlockedTurnError(error: unknown): boolean {
  if (!error || typeof error !== "object" || Array.isArray(error)) return false;
  const nodes: Record<string, unknown>[] = [];
  const visit = (value: unknown, depth: number): void => {
    if (!value || typeof value !== "object" || Array.isArray(value) || depth > 3) return;
    const node = value as Record<string, unknown>;
    nodes.push(node);
    visit(node["cause"], depth + 1);
    visit(node["context"], depth + 1);
    visit(node["attribution"], depth + 1);
    visit(node["data"], depth + 1);
  };
  visit(error, 0);
  for (const node of nodes) {
    for (const key of ["code", "providerCode", "providerErrorCode"]) {
      const value = node[key];
      if (typeof value === "string" && CONTENT_BLOCKED_PROVIDER_CODES.has(value.trim()))
        return true;
    }
    if (node["reason"] === CONTENT_FILTER_REASON) return true;
    const message = node["message"];
    if (typeof message === "string" && CONTENT_BLOCKED_CODE_BRACKET.test(message)) return true;
  }
  return false;
}

function matchesTransient(node: unknown): boolean {
  if (!node || typeof node !== "object" || Array.isArray(node)) return false;
  const n = node as Record<string, unknown>;
  const context = n["context"];
  if (
    context &&
    typeof context === "object" &&
    !Array.isArray(context) &&
    (context as Record<string, unknown>)["retryable"] === false
  ) {
    return false;
  }
  const code = String(n["code"] ?? n["type"] ?? "").trim();
  if (code && TRANSIENT_CAUSE_CODES.has(code)) return true;
  const message = String(n["message"] ?? n["detail"] ?? "").toLowerCase();
  if (message && TRANSIENT_MSG_KEYWORDS.some((kw) => message.includes(kw))) return true;
  return false;
}

/**
 * `turn.failed` codes / message fragments that mean the backend PROCESS is
 * gone or unusable (its storage closed, its reader dead) while the session
 * file itself is intact — observed 2026-09-11: a prompt accepted during the
 * agent's shutdown died with `cause: {code: "ERR_INVALID_STATE", message:
 * "database is not open"}` inside an UNKNOWN_ERROR wrapper, hard-stopping an
 * auto-mode loop. These recover by killing/respawning the backend and
 * reloading the session, not by a plain resend.
 */
const BACKEND_LOST_CODES = new Set(["ERR_INVALID_STATE", "ERR_BACKEND_LOST"]);
const BACKEND_LOST_MSG_KEYWORDS = [
  "database is not open",
  "session is not active",
  "broken pipe",
  "reader dead",
  "stdout closed",
];

/**
 * Whether a `turn.failed` error object means the backend process was lost.
 * Checks the nested cause chain first (real payloads wrap the root cause two
 * levels deep), then the top-level fields.
 */
export function isBackendLostError(error: unknown): boolean {
  if (!error || typeof error !== "object" || Array.isArray(error)) return false;
  const e = error as Record<string, unknown>;
  const cause = e["cause"];
  if (matchesBackendLost(cause)) return true;
  if (cause !== undefined) {
    const inner = (cause as Record<string, unknown>)["cause"];
    if (matchesBackendLost(inner)) return true;
  }
  return cause === undefined && matchesBackendLost(e);
}

function matchesBackendLost(node: unknown): boolean {
  if (!node || typeof node !== "object" || Array.isArray(node)) return false;
  const n = node as Record<string, unknown>;
  const code = String(n["code"] ?? "").trim();
  if (code && BACKEND_LOST_CODES.has(code)) return true;
  const message = String(n["message"] ?? n["detail"] ?? "").toLowerCase();
  if (message && BACKEND_LOST_MSG_KEYWORDS.some((kw) => message.includes(kw))) return true;
  return false;
}
