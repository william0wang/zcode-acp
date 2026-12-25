/**
 * Tail replay kernel — slicing, cursor pagination, and the `session/load`
 * replay/`_zcode/session/load_earlier` handlers (Proposal 0001 / ADR-0003).
 *
 * session/load replays history as session/update notifications; for long
 * sessions that cost is O(full history) on every attach and reconnect. The
 * helpers here slice the fetched messages into turn-aligned batches and page
 * backwards with an opaque cursor. Batches are sent under the per-session
 * replay lock (`withReplayBatch` in io.ts) so a batch never interleaves with
 * live-turn updates for the same session; `replayMessages` is the one sender
 * that bypasses the per-message lock — it only runs inside a batch.
 */

import type * as acp from "@agentclientprotocol/sdk/unstable";

import type { ZcodeMessage, ZcodeMessagesResult } from "../backend/types.js";
// Aliased: this module's own helpers take a `messages: ZcodeMessage[]`
// parameter that would shadow the plain import name.
import { messages as i18nMessages } from "../i18n.js";
import { handleOf } from "../remote/client-handle.js";
import type { ZcodeAcpServer } from "../server.js";
import { renderToolOutput, TOOL_STATUS_MAP, validToolName } from "../translators/tool-helpers.js";
import { log, warn } from "../utils.js";
import { throwError, withReplayBatch } from "./io.js";
import { cutAtPendingRewind } from "./rewind.js";

/** Upper bound for a requested tail/page size (values above clamp to this). */
export const MAX_REPLAY_LIMIT = 500;
/** Page size for `session/load_earlier` when the request omits `limit`. */
export const DEFAULT_EARLIER_LIMIT = 50;

/** Wire metadata describing one delivered batch (additive-only over time). */
export interface ReplayMeta {
  cursor: string;
  hasMore: boolean;
  replayedMessages: number;
  replayedTurns: number;
  totalMessages: number;
  totalTurns: number;
  /**
   * Id of the newest message at or below this slice's end anchor — for a
   * tail/metadata-only attach that is history's newest message. Clients use
   * it as the "did anything happen while we were gone" reconcile key: a
   * watched-live turn moves the tail id but leaves a client's cached count
   * stale (counts only refresh on replay), so comparing counts alone forces a
   * redundant full replay on every re-entry. Null when the store is empty or
   * the tail message carries no id.
   */
  lastMessageId: string | null;
  /**
   * True when a turn for this session is still in flight on the bridge.
   * Re-attaching clients (mobile reconnect, second editor) restore their
   * "running" UI from this; they did not send the prompt, so only this flag
   * and the `$/zcode/turnState` notifications tell them a turn is active.
   */
  turnActive?: boolean;
}

export interface ReplaySlice {
  batch: ZcodeMessage[];
  meta: ReplayMeta;
}

/** `_zcode/session/load_earlier` params (top-level — our parser, not an ACP spec method). */
export interface LoadEarlierParams {
  sessionId: string;
  before?: string;
  limit?: number;
}

interface CursorPayload {
  v: 1;
  id?: string;
  index: number;
  totalTurns: number;
}

/**
 * Hidden user-role messages are tool results and harness plumbing, not user
 * speech — the replay pipeline skips them (see replayMessages), so they must
 * not count as turn starts either: a slice aligned on one anchors its cursor
 * at a message that never appears in a replay.
 */
function isHiddenUser(m: ZcodeMessage): boolean {
  return m.info?.role === "user" && m.info?.semantics?.transcriptVisibility === "hidden";
}

/**
 * Indices where a turn starts: every visible user message, plus 0 so leading
 * non-user messages (system preambles) belong to the first turn.
 */
function turnStarts(messages: ZcodeMessage[]): number[] {
  const starts: number[] = messages.length > 0 ? [0] : [];
  messages.forEach((m, i) => {
    if (m.info?.role === "user" && i > 0 && !isHiddenUser(m)) starts.push(i);
  });
  return starts;
}

/** Count of turn starts inside [start, end). */
function turnsInRange(starts: number[], start: number, end: number): number {
  return starts.filter((s) => s >= start && s < end).length;
}

function encodeCursor(messages: ZcodeMessage[], index: number, totalTurns: number): string {
  const anchor = messages[index]?.info?.id;
  const payload: CursorPayload = { v: 1, index, totalTurns };
  if (anchor) payload.id = anchor;
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function decodeCursor(before: string): CursorPayload {
  try {
    const raw = JSON.parse(Buffer.from(before, "base64url").toString("utf8")) as CursorPayload;
    if (
      raw?.v !== 1 ||
      !Number.isInteger(raw.index) ||
      raw.index < 0 ||
      !Number.isInteger(raw.totalTurns)
    ) {
      throw new Error("bad shape");
    }
    return raw;
  } catch {
    // Garbage or foreign cursors are indistinguishable from expired ones.
    return throwError(-32602, "cursor expired");
  }
}

function buildSlice(
  messages: ZcodeMessage[],
  starts: number[],
  start: number,
  end: number,
): ReplaySlice {
  const totalTurns = starts.length;
  return {
    batch: messages.slice(start, end),
    meta: {
      cursor: encodeCursor(messages, start, totalTurns),
      hasMore: start > 0,
      replayedMessages: end - start,
      replayedTurns: turnsInRange(starts, start, end),
      totalMessages: messages.length,
      totalTurns,
      lastMessageId: messages[end - 1]?.info?.id ?? null,
    },
  };
}

/** The greatest turn start at or before `pos` (0 when none — starts include 0). */
function alignToTurnStart(starts: number[], pos: number): number {
  let aligned = 0;
  for (const s of starts) {
    if (s <= pos) aligned = s;
    else break;
  }
  return aligned;
}

function clampLimit(limit: number): number {
  return Math.max(0, Math.min(Math.floor(limit), MAX_REPLAY_LIMIT));
}

/**
 * Slice the last `limit` messages, aligned back to the start of the turn
 * containing the oldest one — never a mid-turn cut. `limit: 0` attaches with
 * metadata only (cursor anchors at the end of history).
 */
export function sliceTail(messages: ZcodeMessage[], limit: number): ReplaySlice {
  const starts = turnStarts(messages);
  const clamped = clampLimit(limit);
  if (clamped === 0) {
    // Metadata-only attach: an empty batch whose cursor anchors at the end of
    // history, so load_earlier pages the whole tail.
    return buildSlice(messages, starts, messages.length, messages.length);
  }
  if (clamped >= messages.length) return buildSlice(messages, starts, 0, messages.length);
  const start = alignToTurnStart(starts, messages.length - clamped);
  return buildSlice(messages, starts, start, messages.length);
}

/** Full-history slice (no `_meta.zcode.limit` on session/load). */
export function fullSlice(messages: ZcodeMessage[]): ReplaySlice {
  return buildSlice(messages, turnStarts(messages), 0, messages.length);
}

/**
 * Slice up to `limit` messages strictly older than the `before` cursor.
 * The cursor points into a prefix of history, so turns appended after it was
 * minted keep it valid; only a history that shrank (compaction/truncation)
 * throws `cursor expired` — clients map that to a full re-`session/load`.
 */
export function sliceBefore(messages: ZcodeMessage[], before: string, limit: number): ReplaySlice {
  const starts = turnStarts(messages);
  const cur = decodeCursor(before);
  if (cur.index > messages.length || cur.totalTurns > starts.length) {
    return throwError(-32602, "cursor expired");
  }
  if (cur.id != null && cur.index < messages.length && messages[cur.index].info?.id !== cur.id) {
    return throwError(-32602, "cursor expired");
  }
  const end = cur.index;
  if (end === 0) return buildSlice(messages, starts, 0, 0);
  const clamped = clampLimit(limit);
  const start = clamped === 0 ? end : alignToTurnStart(starts, Math.max(0, end - clamped));
  return buildSlice(messages, starts, start, end);
}

/**
 * Read the tail limit from `session/load`'s `_meta.zcode.limit`. The SDK's
 * zod params schema strips unknown top-level keys, so bridge extensions ride
 * in `_meta` (ADR-0003). Returns null when absent/non-finite = full replay.
 */
export function readTailLimit(params: acp.LoadSessionRequest): number | null {
  const zcode = (params._meta as { zcode?: { limit?: unknown } } | undefined)?.zcode;
  const raw = zcode?.limit;
  if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
  return clampLimit(raw);
}

/**
 * Read the load intent from `session/load`'s `_meta.zcode.intent`:
 * "auto" marks a CLIENT-AUTOMATIC replay (a reconnect ladder re-attaching its
 * own tab after it missed the remote-close broadcast); "user" — the default
 * when the field is absent or misspelled, so old clients need no change — is
 * a human picking the session. An auto load of a remotely closed conversation
 * must not resurrect it (see loadSession's retirement gate).
 */
export function readLoadIntent(params: acp.LoadSessionRequest): "auto" | "user" {
  const zcode = (params._meta as { zcode?: { intent?: unknown } } | undefined)?.zcode;
  return zcode?.intent === "auto" ? "auto" : "user";
}

/**
 * Normalize the 3.18+ `session/messages` wire shape onto the bridge's
 * `info.id` spelling. 3.18.0 started serving history through the legacy
 * protocol mapper (upstream `message-mapper.ts`), whose message info spells
 * the id `messageId` — the Core shape the bridge was built against carries
 * `info.id`. Without this mapping every id-based consumer silently degrades
 * to its id-less fallback (differ dedup/anchor, replay pagination cursors,
 * edit-diff tool lookup), and the turn-completion replay re-dispatches
 * live-streamed text under chunkMsgId — the duplicate-message bug observed
 * live 2026-11-12. Messages that already carry `info.id` (pre-3.18 backends)
 * pass through untouched.
 */
export function normalizeWireMessages(messages: ZcodeMessage[]): ZcodeMessage[] {
  let rewired = false;
  for (const m of messages) {
    const info = m?.info as { id?: unknown; messageId?: unknown } | undefined;
    if (typeof info?.id !== "string" || !info.id) {
      if (typeof info?.messageId === "string" && info.messageId) {
        (m.info as { id?: string }).id = info.messageId;
        rewired = true;
      }
    }
  }
  if (rewired) warnOnceMessageIdWire();
  return messages;
}

let messageIdWireWarned = false;
function warnOnceMessageIdWire(): void {
  if (messageIdWireWarned) return;
  messageIdWireWarned = true;
  warn(
    "session/messages carries the 3.18+ wire shape (info.messageId, no info.id) — " +
      "normalized onto info.id for all id-based consumers",
  );
}

/**
 * Drop duplicate entries the backend can return for the same message id
 * (observed in live session/messages payloads: the same id appears at
 * multiple, non-adjacent positions with identical content). Replaying every
 * copy makes clients render the same paragraph once per copy. Each id is
 * kept at its first (original) position with its latest (most recent)
 * content; id-less entries pass through untouched.
 */
function dedupeMessages(messages: ZcodeMessage[]): ZcodeMessage[] {
  const firstIndex = new Map<string, number>();
  const latest = new Map<string, ZcodeMessage>();
  messages.forEach((m, i) => {
    const id = m.info?.id;
    if (!id) return;
    if (!firstIndex.has(id)) firstIndex.set(id, i);
    latest.set(id, m);
  });
  if (firstIndex.size === messages.length) return messages;
  return messages
    .map((m, i) => {
      const id = m.info?.id;
      if (!id) return m;
      return firstIndex.get(id) === i ? (latest.get(id) ?? m) : null;
    })
    .filter((m): m is ZcodeMessage => m !== null);
}

/** Tuning knobs for fetchMessages; unset means the hydration defaults. */
export interface FetchMessagesOptions {
  /** Per-read RPC timeout. */
  timeoutMs?: number;
  /** Retry one failed read before degrading to `[]`. */
  retry?: boolean;
  /**
   * Native forward cursor (session/messages `afterMessageId`): the backend
   * returns only the messages AFTER this id. When the id is no longer in the
   * store (a rewind discarded its branch) the backend answers with the FULL
   * list — callers that cannot tolerate that must also pass `limit`.
   */
  afterMessageId?: string | null;
  /**
   * Native tail cap (session/messages `limit`): only the last N of the
   * (post-cursor) messages. Also bounds the not-found-cursor fallback above.
   */
  limit?: number;
}

/**
 * Turn-internal reads: short timeout, no retry. fetchMessages' generous
 * default exists for slow hydration reads on huge sessions; a turn-loop
 * caller (per-tool-result diff fetch, reply fallback) inheriting it would
 * stall the live stream for up to ~90s on a hung read. These callers
 * degrade gracefully instead — a missed diff is reconciled at turn
 * completion, a missed reply falls through to other recovery paths.
 */
export const TURN_READ: FetchMessagesOptions = { timeoutMs: 8000, retry: false };

/**
 * Peek-read caps for turn-internal lookups whose target is always the
 * NEWEST message (the just-finished reply). The anchor scopes the read; the
 * cap only bounds the cursor-not-found fallback, which answers with the
 * whole store.
 */
export const REPLY_READ_LIMIT = 60;
/**
 * Tail window for the goal loop's cursor-less reads (verdict / ticket
 * parsing). A turn's reply is its newest message, so the scan that walks
 * backward from the end finds it inside this window; the cap only keeps a
 * long session's per-round reads from transferring the whole history.
 */
export const GOAL_TAIL_READ_LIMIT = 200;

// Legacy readers still receive an empty array for an exhausted RPC failure.
// Keep its provenance through the shared resume flight so a required V2
// replay does not announce a successful empty batch on a failed read.
const failedHistoryReads = new WeakSet<ZcodeMessage[]>();

export function historyReadFailed(messages: ZcodeMessage[]): boolean {
  return failedHistoryReads.has(messages);
}

/**
 * Fetch session/messages from zcode (the bridge's only history source).
 *
 * The default RPC timeout is generous (45s): huge sessions' reads are slow by
 * nature (observed 2.4–6.3s on a 7413-message session, slower on a cold
 * backend) and an 8s cap turned them into failures. A failed read is NOT an
 * empty store — it retries once and only then degrades to `[]` (callers treat
 * empty as "nothing to replay"). Turn-internal callers pass TURN_READ to keep
 * the pre-0.44.2 bounded behavior.
 *
 * `afterMessageId`/`limit` map to the backend's native pagination (schema:
 * zcode-protocol index.ts:1658-1665; the handler slices after-id then
 * tail-limits in memory, server-operations.ts:1865-1876). The backend still
 * reads the whole store — these options shrink the bridge-side payload and
 * per-message work, not the backend's sqlite scan.
 */
export async function fetchMessages(
  server: ZcodeAcpServer,
  zcodeSid: string,
  opts: FetchMessagesOptions = {},
): Promise<ZcodeMessage[]> {
  const backend = await server.ensureBackend();
  const timeoutMs = opts.timeoutMs ?? 45_000;
  const params: { sessionId: string; afterMessageId?: string; limit?: number } = {
    sessionId: zcodeSid,
  };
  if (opts.afterMessageId) params.afterMessageId = opts.afterMessageId;
  if (opts.limit !== undefined) params.limit = opts.limit;
  const read = async (): Promise<ZcodeMessagesResult | null> => {
    const resp = await backend.request(server.nextId(), "session/messages", params, timeoutMs);
    if (resp.error) {
      warn(`session/messages failed for ${zcodeSid}: ${resp.error.message ?? ""}`);
      return null;
    }
    return (resp.result ?? {}) as ZcodeMessagesResult;
  };
  let result = await read();
  if (result === null && (opts.retry ?? true)) {
    // One retry: transient timeouts on a cold/slow backend are the common
    // failure, and conflating them with an empty store blanked the replay.
    result = await read();
  }
  if (result === null) {
    const unavailable: ZcodeMessage[] = [];
    failedHistoryReads.add(unavailable);
    return unavailable;
  }
  return cutAtPendingRewind(
    server,
    zcodeSid,
    dedupeMessages(normalizeWireMessages(result.messages ?? [])),
  );
}

/**
 * Fetch only what arrived after the differ's history anchor — the residue of
 * an abandoned turn, or the messages a retry must re-baseline. A null anchor
 * (fresh differ) degrades to a full read, which is the pre-pagination shape.
 */
export async function fetchMessagesSinceAnchor(
  server: ZcodeAcpServer,
  zcodeSid: string,
  anchor: string | null,
  opts: FetchMessagesOptions = {},
): Promise<ZcodeMessage[]> {
  return fetchMessages(server, zcodeSid, { ...opts, afterMessageId: anchor });
}

/**
 * Strip harness-injected reminder plumbing from user text. The agent runtime
 * appends TodoWrite/Read usage nudges (with an optional todo-list dump) and
 * `<system-reminder>` blocks to user turns — they are not user speech, and
 * replaying them verbatim makes clients render them as user input.
 *
 * The nudges arrive in stored history WITHOUT tags (verified against live
 * session/messages payloads), so they are matched by their stable shape: a
 * fixed opening signature, a fixed closing sentence, and — when present — a
 * bracket-wrapped todo dump. Real user text before or after the block
 * survives; user messages that consist only of plumbing are dropped by the
 * caller's empty-check.
 */
function stripSystemReminders(text: string): string {
  return text
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "")
    .replace(
      /The (?:TodoWrite|Read) tool hasn't been used recently\.[\s\S]*?This is just a gentle reminder - ignore if not applicable\./g,
      "",
    )
    .replace(/Here (?:are|is)[^\n]*todo list:\s*\n\s*\n\[[\s\S]*?\](?=\n|$)/g, "")
    .trim();
}

/**
 * Harness plumbing that replays as a COLLAPSED tool_call instead of a wall of
 * pseudo-user text. tool_call is the only ACP update kind every editor
 * (Zed, JetBrains, …) renders folded by default — a plain text chunk with a
 * `_meta` hint only helps clients that opt in. The full text always rides in
 * the tool_call's content block, so nothing is lost. Three shapes today:
 *
 * - context-handoff: the "This session is being continued from a previous
 *   conversation…" summaries, one per compaction (a long session can carry
 *   dozens).
 * - compact: the same compaction product on backends that tag it with
 *   `semantics.kind: "compact_summary"` — collapsed under the store's own
 *   summary title ("Compact summary"), so a reload shows where history was
 *   compacted (auto-compact included) instead of silently dropping the
 *   bridge's live 🔄/✓ notices, which never enter backend history.
 * - tool-transcript: "Called the X tool with the following input: {…}\nResult
 *   of calling…" — tool_use/tool_result pairs the harness rewrites into
 *   plain text on resume, one message per historical tool call.
 * - task-notification: "<task-notification>…" blocks the harness injects when
 *   a background task (build, sub-agent) finishes — standalone user messages
 *   whose useful part is just the <summary> line.
 *
 * Clients that already understand `_meta.zcode.collapsed` keep working: the
 * kind rides the tool_call's `_meta` as before.
 */
const CONTEXT_HANDOFF = /^\s*This session is being continued from a previous conversation/;
const TOOL_TRANSCRIPT = /^\s*Called the (\w+) tool with the following input:\s*(\{[^\n]*\})/;
const TASK_NOTIFICATION = /^\s*<task-notification>/;

type CollapseKind = "compact" | "context-handoff" | "tool-transcript" | "task-notification";

function collapsedMeta(kind: CollapseKind): { zcode: { collapsed: true; kind: CollapseKind } } {
  return { zcode: { collapsed: true, kind } };
}

/** First string value of the tool-input JSON, capped for a one-line title. */
function transcriptTitle(tool: string, inputJson: string): string {
  try {
    const input = JSON.parse(inputJson) as Record<string, unknown>;
    const first = Object.values(input).find((v): v is string => typeof v === "string");
    if (first) {
      const value = first.length > 60 ? first.slice(0, 57) + "…" : first;
      return `${tool} · ${value}`;
    }
  } catch {
    /* non-JSON input — fall through */
  }
  return i18nMessages().replayToolFallback(tool);
}

/** <summary> line of a task-notification, entities decoded, capped at 60. */
function notificationTitle(text: string): string {
  const summary = /<summary>([^<]*)<\/summary>/.exec(text)?.[1];
  if (summary) {
    const decoded = summary
      .replace(/&quot;/g, '"')
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .trim();
    if (decoded) return decoded.length > 60 ? decoded.slice(0, 57) + "…" : decoded;
  }
  return "Background task";
}

/**
 * Classify a user text part as harness plumbing, returning the collapsed
 * tool_call title + kind, or null for real user speech.
 *
 * Semantics-tagged payloads (newer backends) are authoritative: a
 * compact_summary message collapses under the store's own title regardless of
 * its text shape. The regexes below serve legacy untagged payloads.
 */
function collapseUserText(
  text: string,
  semantics?: ZcodeMessage["info"]["semantics"],
  summary?: ZcodeMessage["info"]["summary"],
): { title: string; kind: CollapseKind } | null {
  if (semantics?.kind === "compact_summary") {
    const raw =
      typeof summary?.title === "string" && summary.title
        ? summary.title
        : i18nMessages().replayCompactSummary;
    return { title: raw.length > 60 ? raw.slice(0, 57) + "…" : raw, kind: "compact" };
  }
  if (CONTEXT_HANDOFF.test(text)) {
    return { title: i18nMessages().replayContextHandoff, kind: "context-handoff" };
  }
  const tool = TOOL_TRANSCRIPT.exec(text);
  if (tool) {
    return { title: transcriptTitle(tool[1]!, tool[2]!), kind: "tool-transcript" };
  }
  if (TASK_NOTIFICATION.test(text)) {
    return { title: notificationTitle(text), kind: "task-notification" };
  }
  return null;
}

/** Replay options. */
export interface ReplayOptions {
  /**
   * Mark every update in this batch `_meta.zcode.earlierPage: true`. Set ONLY
   * by load_earlier: a remote client collecting in-flight session/updates
   * into an "older page" buffer cannot tell page replays from live-turn
   * updates client-side, so the page rides a protocol-level marker (merged
   * shallowly over any existing `_meta`); tail replays stay unmarked.
   */
  earlierPage?: boolean;
}

/**
 * The newest user row a replay of `messages` announces as text under its real
 * id — the row the rewind cursor anchors at (the latest user message alone is
 * editable). The same rule `replayMessages` renders by: a row hidden by its
 * semantics, or folded into a collapsed card, is not a message on the wire.
 */
export function lastReplayableUserMessageId(messages: ZcodeMessage[]): string | null {
  let last: string | null = null;
  for (const m of messages) {
    const info = m.info ?? {};
    const realMid = typeof info.id === "string" && info.id ? info.id : null;
    if (info.role !== "user" || realMid === null) continue;
    if (info.semantics?.transcriptVisibility === "hidden") continue;
    for (const p of m.parts ?? []) {
      if (!p || typeof p !== "object" || (p as { type?: string }).type !== "text") continue;
      const text = stripSystemReminders((p as { text?: string }).text ?? "");
      if (text && !collapseUserText(text, info.semantics, info.summary)) {
        last = realMid;
        break;
      }
    }
  }
  return last;
}

/**
 * Replay messages as session/update notifications, oldest → newest.
 *
 * MUST run inside `withReplayBatch` for the session: this is the one sender
 * that bypasses the per-message lock in sendSessionUpdate (the batch already
 * holds it), which is what makes the batch atomic against live dispatch.
 *
 * `lastUserMessageId` is the newest user row the batch announced by its real
 * id (`lastReplayableUserMessageId`) — the `session/rewind` target of a tail
 * batch. None for a `load_earlier` page: its rows are history, never the
 * latest message.
 */
export async function replayMessages(
  cx: acp.AgentContext,
  acpSid: string,
  messages: ZcodeMessage[],
  opts: ReplayOptions = {},
): Promise<{ replayed: number; lastUserMessageId: string | null }> {
  // load_earlier pages are marked so clients can route them apart from
  // live-turn updates (see ReplayOptions.earlierPage).
  const markEarlierPage = (update: acp.SessionUpdate): acp.SessionUpdate => {
    if (opts.earlierPage !== true) return update;
    const meta = (update._meta ?? {}) as { zcode?: Record<string, unknown> };
    return {
      ...update,
      _meta: { ...meta, zcode: { ...(meta.zcode ?? {}), earlierPage: true } },
    };
  };
  let replayed = 0;
  for (const [mi, m] of messages.entries()) {
    const info = m.info ?? {};
    const role = info.role;
    // Fallback ids must be derived from stable inputs (the message index),
    // never minted randomly: mid keys client-side text folding and the
    // histfold_/thought_ card derivatives below, so a re-replay with fresh
    // random ids could never match — and re-attach what the client already
    // holds, duplicating it instead of replacing.
    const mid = info.id ?? `hist_${mi}`;
    // Rewind addressing (session/edit_user_message · session/retry_turn):
    // `_meta.zcode.mid` is a stable handle equal to the store row's entityId
    // (source-verified: the v4 row projection derives entityId from the
    // message id). Attached only when the row carries a REAL id — the
    // `hist_<index>` fallback is positional and could never address a rewind
    // target. Live echoes (`uprompt_`/`chunk_` ids) never carry it: only
    // replayed store rows are rewind targets.
    const realMid = typeof info.id === "string" && info.id ? info.id : null;
    const markMid = (update: acp.SessionUpdate): acp.SessionUpdate => {
      if (realMid === null) return update;
      const meta = (update._meta ?? {}) as { zcode?: Record<string, unknown> };
      return {
        ...update,
        _meta: { ...meta, zcode: { ...(meta.zcode ?? {}), mid: realMid } },
      };
    };
    const decorate = (update: acp.SessionUpdate): acp.SessionUpdate =>
      markEarlierPage(markMid(update));
    // Only a message that also emits a text chunk under `mid` should key its
    // tool cards to that id (see the tool branch below).
    const carriesText = (m.parts ?? []).some(
      (p) => p?.type === "text" && Boolean((p as { text?: string }).text),
    );
    for (const [pi, p] of (m.parts ?? []).entries()) {
      if (!p || typeof p !== "object") continue;
      const ptype = (p as { type?: string }).type;
      if (ptype === "text") {
        let text = (p as { text?: string }).text ?? "";
        if (!text) continue;
        if (role === "user") {
          text = stripSystemReminders(text);
          if (!text) continue;
        }
        const collapse =
          role === "user" ? collapseUserText(text, info.semantics, info.summary) : null;
        if (collapse) {
          await cx.notify("session/update", {
            sessionId: acpSid,
            update: decorate({
              sessionUpdate: "tool_call",
              toolCallId: `histfold_${mid}`,
              title: collapse.title,
              kind: "other",
              status: "completed",
              content: [{ type: "content", content: { type: "text", text } }],
              _meta: collapsedMeta(collapse.kind),
            }),
          });
        } else if (role === "user" && info.semantics?.transcriptVisibility === "hidden") {
          // Hidden harness plumbing that fits no collapse shape (plan-file
          // references and similar synthetic reminders). The backend itself
          // keeps these out of the transcript; replaying them as user text
          // leaks pages of plumbing into the conversation view.
          continue;
        } else {
          await cx.notify("session/update", {
            sessionId: acpSid,
            update: decorate({
              sessionUpdate: role === "user" ? "user_message_chunk" : "agent_message_chunk",
              content: { type: "text", text },
              messageId: mid,
            }),
          });
        }
      } else if (ptype === "reasoning") {
        const rp = p as { text?: string; content?: string };
        const text = rp.text ?? rp.content ?? "";
        if (text) {
          await cx.notify("session/update", {
            sessionId: acpSid,
            update: decorate({
              sessionUpdate: "agent_thought_chunk",
              content: { type: "text", text },
              messageId: `thought_${mid}`,
            }),
          });
        }
      } else if (ptype === "tool") {
        const tp = p as {
          callID?: string;
          callId?: string;
          id?: string;
          tool?: string;
          state?: {
            title?: string;
            status?: string;
            input?: unknown;
            output?: unknown;
            error?: unknown;
          };
        };
        const st = tp.state ?? {};
        const toolName = validToolName(tp.tool);
        // History tool parts carry their payload under `state` — the
        // invocation input and the full (backend-truncated) result text.
        // Attach both as content blocks so expanding a replayed call shows
        // what was read/edited/ran; without content the row expands empty.
        // Failed parts carry `error` with no `output` (the store writes no
        // output on failure) — read both, output first, same precedence the
        // projection differ uses.
        const content: Array<{ type: "content"; content: { type: "text"; text: string } }> = [];
        if (st.input !== undefined && st.input !== null) {
          const inputText =
            typeof st.input === "string" ? st.input : JSON.stringify(st.input, null, 2);
          if (inputText) {
            content.push({ type: "content", content: { type: "text", text: inputText } });
          }
        }
        const outputText = renderToolOutput(st.output ?? st.error);
        if (outputText) {
          content.push({ type: "content", content: { type: "text", text: outputText } });
        }
        await cx.notify("session/update", {
          sessionId: acpSid,
          update: decorate({
            sessionUpdate: "tool_call",
            // The store's call id is the ONLY identity later live
            // tool_call_update events address a card by. A card replayed
            // under anything else (random ids did this for a long time) can
            // never be patched afterwards: a turn still running through a
            // client reconnect replays its cards mid-flight, then every real
            // update misses and the card stays frozen at replay-time state.
            // callID/callId mirror the projection differ's dual spelling.
            // The index-derived fallback keeps the id deterministic so
            // repeated replays of the same history replace, not duplicate.
            toolCallId: tp.callID ?? tp.callId ?? tp.id ?? `histtool_${mid}_${pi}`,
            ...(toolName ? { name: toolName } : {}),
            title: st.title ?? toolName ?? i18nMessages().replayToolCallFallback,
            kind: "other",
            status: TOOL_STATUS_MAP[st.status ?? ""] ?? "completed",
            ...(content.length > 0 ? { content } : {}),
            ...(toolName ? { _meta: { claudeCode: { toolName } } } : {}),
            // Key the card to its history message ONLY when that message also
            // carries text: clients then group the card with the text they
            // build under the same id. A prose-less tool-only step message
            // (the common shape — the backend stores one tool part per
            // message) must stay id-less: stamping `mid` makes clients mint one
            // bare card message per backend message, un-merging a run of
            // adjacent calls into one-by-one cards, while the same calls live
            // (no messageId on live tool_calls) coalesce into one run card.
            // Id-less replayed cards ride that live fallback — appended to a
            // trailing run of cards — so replay matches the live rendering.
            // The SDK's ToolCall type predates the field (upstream ACP added
            // messageId to tool_call); the spread keeps the literal checked.
            ...(carriesText ? ({ messageId: mid } as { messageId: string }) : {}),
          }),
        });
      }
      // patch / step-start / other: skipped (history replay focuses on text + tool summary)
    }
    replayed += 1;
  }
  return {
    replayed,
    lastUserMessageId: opts.earlierPage === true ? null : lastReplayableUserMessageId(messages),
  };
}

/**
 * `_zcode/session/load_earlier` (V2) — deliver one page of history strictly older than
 * the `before` cursor, oldest → newest (clients prepend). Requires the
 * session to already be attached in this bridge; pagination never triggers
 * an implicit backend resume.
 */
export async function loadEarlier(
  server: ZcodeAcpServer,
  params: LoadEarlierParams,
  cx: acp.AgentContext,
): Promise<{ replayMeta: ReplayMeta }> {
  const acpSid = params.sessionId;
  const zcodeSid = server.resolveSid(acpSid);
  if (!zcodeSid) {
    return throwError(-32602, "session not registered — attach via session/load first");
  }
  if (!params.before) return throwError(-32602, "before (cursor) required");

  const handle = handleOf(cx);
  const finish = handle ? server.clients.beginV2ReplayPage(handle, acpSid) : undefined;
  if (finish === null) return throwError(-32000, "session replay already pending");
  try {
    const messages = await fetchMessages(server, zcodeSid);
    const slice = sliceBefore(messages, params.before, params.limit ?? DEFAULT_EARLIER_LIMIT);
    await withReplayBatch(acpSid, () =>
      replayMessages(cx, acpSid, slice.batch, { earlierPage: true }),
    );
    log(`_zcode/session/load_earlier: ${slice.meta.replayedMessages} messages before cursor`);
    return { replayMeta: slice.meta };
  } finally {
    finish?.();
  }
}
