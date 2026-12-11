/**
 * ProjectionDiffer: diff two `{projection, messages, todos}` snapshots into
 * internal events.
 *
 * Used in three places:
 *   1. Turn completion — emit the final PlanUpdate / usage (text/tools are
 *      already deduped by seenMessageIds).
 *   2. Stall reconciliation — recover missed events from an authoritative
 *      `session/messages` snapshot.
 *   3. session/load — replay an initial plan.
 *
 * Only NEW messages (by message id dedup) are processed, so multi-turn/resume
 * history isn't re-emitted. The PlanUpdate fires whenever the todos signature
 * changes (including clearing to empty — the initial `_lastPlanSig = "__none__"`
 * makes the first empty list also emit).
 */

import type { ToolCallStatus, ToolKind } from "@agentclientprotocol/sdk/unstable";

import type {
  ZcodeMessage,
  ZcodeMessagePart,
  ZcodeProjection,
  ZcodeSnapshot,
} from "../backend/types.js";
import {
  buildDiffContent,
  buildResultContent,
  extractLocations,
  renderToolOutput,
  summarizeToolInput,
  TOOL_KIND_MAP,
  TOOL_STATUS_MAP,
  validToolName,
} from "./tool-helpers.js";
import type { InternalEvent } from "./types.js";
import { makePlanEntry } from "./types.js";

export class ProjectionDiffer {
  private readonly seenToolIds = new Set<string>();
  private readonly lastToolStatus = new Map<string, string>();
  /**
   * Tool ids whose COMPLETED transition is withheld from markToolSeen (see
   * deferToolPayload): the live result event dispatched status + text output
   * without the structured diff/locations, and the turn-completion snapshot
   * diff is the one place that still delivers the rich payload. The completed
   * transition kept "unseen" here makes diffToolPart take the new-tool branch
   * and attach the payload (ADR-0035).
   */
  private readonly deferredToolIds = new Set<string>();
  private lastUsage: number | null = null;
  private readonly seenMessageIds = new Set<string>();
  private lastPlanSig = "__none__";
  private readonly seenPatchHashes = new Set<string>();
  /**
   * Id of the newest message this differ has baselined. Turn-internal reads
   * scope themselves with `session/messages`' native `afterMessageId` cursor
   * instead of re-transferring the whole store — everything before the anchor
   * is either already seen or frozen history the differ never re-emits.
   *
   * markSeen takes the last id of the list it is given, so callers pass
   * either the full history (turn entry) or a post-anchor window (every
   * re-baseline) — both end at the newest stored message. A read that failed
   * and degraded to [] leaves the anchor untouched.
   */
  historyAnchor: string | null = null;
  /**
   * Messages may sit after the anchor that no completion diff baselined. The
   * turn loop raises it when a turn's messages start arriving and lowers it
   * when that turn's completion diff baselines them, so every exit that skips
   * the diff — a user stop, a failure, a stall recovery — leaves it standing.
   * The next turn must baseline the residue before ITS completion diff reads
   * the window. The prompt pipeline always baselines the history first; a
   * backend-owned turn enters at its own `turn.started` and reads the residue
   * only when this is set (src/v2/orphan.ts).
   */
  residue = false;
  /** Whether any TextDelta fired this turn (used by fallback detection). */
  emittedTextThisTurn = false;
  /**
   * Live-delivered assistant TEXT since the last resetLiveDelivery: the raw
   * concatenation of every text delta dispatched to clients, plus the backend
   * message ids those deltas carried. The turn-completion replay uses this as
   * the content-level belt under the deliveredMessageIds bridge: when the live
   * stream and the journal read disagree on ids (a backend wire drift like
   * 3.18.0's messageId spelling, or a provider streaming without
   * assistantMessageId), id-based dedup alone would re-dispatch the whole
   * reply a second time under chunkMsgId. Text and reasoning accumulate
   * separately — per-kind, same contract as the translator's delivered sets.
   * The window spans turn boundaries (resetTurn does not touch it): a turn's
   * own rows are suppressed by seen ids, but a PREVIOUS cancelled turn's
   * late-persisted row is not, and only this record can identify it.
   */
  liveTextDelivered = "";
  liveReasoningDelivered = "";
  /** Backend message ids of TEXT live-delivered through paths OTHER than this
   * turn's translator (background notification forwarding, fetchLastReply) —
   * unioned into the completion replay's id check so their journal rows are
   * not replayed over the already-forwarded text. */
  readonly liveTextMessageIds = new Set<string>();

  /** Record a live-dispatched delta so the completion replay can suppress a
   * journal copy of content the client already received. Per content kind. */
  noteLiveTextDelta(kind: "text" | "reasoning", text: string, messageId?: string): void {
    if (!text) return;
    if (kind === "text") {
      this.liveTextDelivered += text;
      if (messageId) this.liveTextMessageIds.add(messageId);
    } else {
      this.liveReasoningDelivered += text;
    }
  }

  /** Mark all given messages as seen (baseline so we don't re-emit history). */
  markSeen(messages: ZcodeMessage[]): void {
    for (const m of messages) {
      const key = this.messageDedupKey(m);
      if (key) this.seenMessageIds.add(key);
    }
    // The list arrives in store order (session/messages is ordered by
    // sequence/time_created), so its last id is the newest message covered.
    const last = messages[messages.length - 1]?.info?.id;
    if (last) this.historyAnchor = last;
  }

  /** Whether a message's dedup key has already been processed. */
  hasSeenMessage(m: ZcodeMessage): boolean {
    const key = this.messageDedupKey(m);
    return key !== null && this.seenMessageIds.has(key);
  }

  /**
   * Mark a tool call id as seen + completed. Used to sync state from the
   * EventTranslator so the next `diff()` won't re-emit a tool the event path
   * already dispatched (which would clear Bash terminal output via a
   * content-less ToolCallNew through the terminal path).
   */
  markToolSeen(callId: string): void {
    this.seenToolIds.add(callId);
    this.lastToolStatus.set(callId, "completed");
    this.deferredToolIds.delete(callId);
  }

  /**
   * Withhold a live-dispatched tool's COMPLETED transition (markToolSeen still
   * records the id as seen): the turn loop calls this instead for tools whose
   * result event carried no structured diff (Edit/Write/ApplyPatch), so the
   * turn-completion diffToolPart takes the new-tool branch and delivers the
   * rich payload from the snapshot. Only the status map is held back — the id
   * stays seen, so a failed read still suppresses re-emission as usual.
   */
  deferToolPayload(callId: string): void {
    if (!this.seenToolIds.has(callId)) return;
    this.lastToolStatus.set(callId, "in_progress");
    this.deferredToolIds.add(callId);
  }

  /** Reset per-turn flags (does NOT reset seenMessageIds, and does NOT clear
   * the live-delivery window — see resetLiveDelivery). */
  resetTurn(): void {
    this.emittedTextThisTurn = false;
  }

  /**
   * Clear the live-delivery window. Only safe once the store has CONFIRMED
   * coverage of everything the window delivered — the turn-completion diff's
   * markSeen — because a window's rows can be persisted LATE: a cancelled
   * turn's row is written by the backend only after the stop settles, so the
   * next turn's entry (which never marks a store baseline on the orphan path)
   * can reach its own completion diff while that row is still unseen. The
   * live record is then the ONLY dedup that stands between the row and a
   * verbatim re-send of a reply the client watched being interrupted
   * (observed live 2026-12-11: the queued-after-cancel turn re-sent the
   * stopped turn's whole reply in one chunk, on its idle snapshot).
   */
  resetLiveDelivery(): void {
    this.liveTextDelivered = "";
    this.liveReasoningDelivered = "";
    this.liveTextMessageIds.clear();
  }

  /** Set the usage baseline so the next diff won't re-emit the same value. */
  setLastUsage(used: number): void {
    this.lastUsage = used;
  }

  /** Diff two snapshots. Returns 0..n events. */
  diff(curSnapshot: ZcodeSnapshot | null): InternalEvent[] {
    const events: InternalEvent[] = [];
    const curProj = (curSnapshot?.projection ?? {}) as ZcodeProjection;
    const curMsgs = curSnapshot?.messages ?? [];

    // 1. usage_update: contextUsed is the authoritative CURRENT occupancy. A
    //    missing value means unknown — skip the update entirely rather than
    //    fabricate a meter from totalTokenCount (lifetime consumption; a
    //    multi-request turn's total can exceed the window, #228). An explicit
    //    0 is valid (post-compaction) and IS reported; the baseline is only
    //    advanced when a real value was seen, so an unknown snapshot never
    //    suppresses the next real one.
    const used = curProj.contextUsed;
    if (typeof used === "number" && (this.lastUsage === null || used !== this.lastUsage)) {
      const size = curProj.contextWindow ?? 0;
      if (size > 0) events.push({ kind: "UsageDelta", used, size });
      this.lastUsage = used;
    }

    // 2. Only NEW messages (dedup by id).
    for (const m of curMsgs) {
      const dedupKey = this.messageDedupKey(m);
      if (dedupKey && this.seenMessageIds.has(dedupKey)) continue;
      if (dedupKey) this.seenMessageIds.add(dedupKey);
      const role = m.info?.role;
      for (const p of m.parts ?? []) {
        if (!p || typeof p !== "object") continue;
        const ptype = (p as { type?: string }).type;
        if (ptype === "tool") {
          events.push(...this.diffToolPart(p as ZcodeMessagePart & Record<string, unknown>));
        } else if (ptype === "text" && role === "assistant") {
          const text = (p as { text?: string }).text ?? "";
          if (text.trim()) {
            events.push({ kind: "TextDelta", text, messageId: m.info.id });
            this.emittedTextThisTurn = true;
          }
        } else if (ptype === "reasoning") {
          const text = (p as { text?: string }).text ?? "";
          if (text.trim()) events.push({ kind: "ReasoningDelta", text, messageId: m.info.id });
        } else if (ptype === "patch") {
          const ph = (p as { hash?: string }).hash;
          if (ph && !this.seenPatchHashes.has(ph)) {
            this.seenPatchHashes.add(ph);
            events.push({ kind: "FilesChanged", files: (p as { files?: string[] }).files ?? [] });
          }
        }
      }
    }

    // 3. plan (todos) — including clearing to empty.
    events.push(...this.diffPlan(curSnapshot?.todos));
    return events;
  }

  /**
   * Detect a todos signature change and return a PlanUpdate event if it changed
   * (including clearing to empty — the initial `_lastPlanSig = "__none__"` makes
   * the first empty list also emit). Exposed so callers can run plan detection
   * mid-turn (e.g. right after a TodoWrite tool completes) without a full diff,
   * avoiding the lag of waiting until turn completion.
   */
  diffPlan(todos: unknown[] | undefined): InternalEvent[] {
    const list = (todos ?? []) as Array<Record<string, unknown>>;
    const sig = stableStringify(list);
    if (sig === this.lastPlanSig) return [];
    this.lastPlanSig = sig;
    const entries = list.map((t) =>
      makePlanEntry(
        String(t["content"] ?? ""),
        String(t["status"] ?? "pending"),
        String(t["priority"] ?? "medium"),
      ),
    );
    return [{ kind: "PlanUpdate", entries }];
  }

  private diffToolPart(p: ZcodeMessagePart & Record<string, unknown>): InternalEvent[] {
    const events: InternalEvent[] = [];
    const callId = String(p["callID"] ?? p["callId"] ?? "");
    if (!callId) return events;
    const toolName = validToolName(p["tool"]);
    const displayTool = toolName ?? "other";
    const state = (p["state"] as Record<string, unknown>) ?? {};
    const status = String(state["status"] ?? "pending");

    if (!this.seenToolIds.has(callId)) {
      this.seenToolIds.add(callId);
      this.lastToolStatus.set(callId, status);
      const input = state["input"];
      const summary = summarizeToolInput(displayTool, input);
      const newEv: InternalEvent = {
        kind: "ToolCallNew",
        callId,
        ...(toolName ? { tool: toolName } : {}),
        acpKind: ((toolName ? TOOL_KIND_MAP[toolName] : undefined) ?? "other") as ToolKind,
        status: (TOOL_STATUS_MAP[status] ?? "other") as ToolCallStatus,
        title: summary ? `${displayTool}: ${summary}` : displayTool,
      };
      if (input !== undefined) (newEv as { input?: unknown }).input = input;
      const display = (state["metadata"] as Record<string, unknown> | undefined)?.["display"];
      if (status === "completed" || status === "error") {
        const outPayload = state["output"] ?? state["error"];
        (newEv as { output?: string }).output = renderToolOutput(outPayload);
        const diff = buildDiffContent(display);
        if (diff.length > 0) {
          (newEv as { diffContent?: typeof diff }).diffContent = diff;
        } else {
          const rc = buildResultContent(displayTool, outPayload, status === "error");
          if (rc.length > 0) (newEv as { content?: typeof rc }).content = rc;
        }
      }
      const locs = extractLocations(displayTool, input, display);
      if (locs.length > 0) (newEv as { locations?: typeof locs }).locations = locs;
      events.push(newEv);
    } else if (status !== this.lastToolStatus.get(callId)) {
      // Status transition on a seen tool. On completed/error, carry the rich
      // payload (output / diff / content / locations) like the new-tool branch,
      // so snapshot-path transitions aren't content-less.
      this.lastToolStatus.set(callId, status);
      this.deferredToolIds.delete(callId);
      const display = (state["metadata"] as Record<string, unknown> | undefined)?.["display"];
      const update: InternalEvent = {
        kind: "ToolCallUpdate",
        callId,
        ...(toolName ? { tool: toolName } : {}),
        status: (TOOL_STATUS_MAP[status] ?? "other") as ToolCallStatus,
      };
      if (status === "completed" || status === "error") {
        const outPayload = state["output"] ?? state["error"];
        (update as { output?: string }).output = renderToolOutput(outPayload);
        const diff = buildDiffContent(display);
        if (diff.length > 0) {
          (update as { diffContent?: typeof diff }).diffContent = diff;
        } else {
          const rc = buildResultContent(displayTool, outPayload, status === "error");
          if (rc.length > 0) (update as { content?: typeof rc }).content = rc;
        }
        const locs = extractLocations(displayTool, state["input"], display);
        if (locs.length > 0) (update as { locations?: typeof locs }).locations = locs;
      }
      events.push(update);
    }
    return events;
  }

  private messageDedupKey(m: ZcodeMessage): string | null {
    const info = (m.info ?? {}) as { id?: string; role?: string };
    const msgId = info.id;
    if (msgId) return msgId;
    const role = info.role ?? "?";
    try {
      const sig = stableStringify(m.parts ?? []).slice(0, 200);
      return `__fallback::${role}::${sig}`;
    } catch {
      return `__fallback::${role}::${String(m.parts).slice(0, 200)}`;
    }
  }
}

/**
 * Content-level duplicate guard for the turn-completion replay: whether a
 * journal message's full text was already delivered to clients by the live
 * stream of this turn window. Containment (multi-message turns concatenate
 * their live text under one accumulator) plus a trimmed-equality fallback for
 * journals that store leading/trailing whitespace the stream didn't. An empty
 * accumulator (nothing streamed — the legitimate "replay a turn that ran
 * while no listener was attached" case) never suppresses.
 */
export function isContentLiveDelivered(live: string, replayText: string): boolean {
  if (!live || !replayText) return false;
  if (live.includes(replayText)) return true;
  return live.trim() === replayText.trim();
}

/** Deterministic JSON string with recursively sorted object keys, mirroring
 *  Python's `json.dumps(..., sort_keys=True)` so signatures are stable regardless
 *  of key insertion order. */
function stableStringify(value: unknown): string {
  try {
    return JSON.stringify(sortKeys(value));
  } catch {
    return String(value);
  }
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    return Object.keys(obj)
      .sort()
      .reduce<Record<string, unknown>>((acc, k) => {
        acc[k] = sortKeys(obj[k]);
        return acc;
      }, {});
  }
  return value;
}
