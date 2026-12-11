/**
 * Session state store — the engine's V2-shaped truth (ADR-0039 §4.3).
 *
 * A session is `running` while foreground work runs, `requires_action` while
 * an ask is open, and `idle` once foreground work ends — background items
 * (terminals, tool calls, child sessions) are listed on the snapshot, not
 * folded into running. The V1 face keeps its own turn-state notifications;
 * this store only feeds the V2 `state_update` snapshots.
 *
 * The phase is DERIVED from the engine's own facts on every emission (the
 * registered turn loops, the foreign-turn map, the open asks) rather than
 * counted at the emit points: those points fire more than once per transition
 * on V1 (the prompt path, the foreign-turn tracker and the compaction window
 * all announce "running"), and a counter would drift. What the store keeps is
 * what those facts cannot show — how the last foreground work ended, its
 * usage, and the background list.
 */

import { enqueueSessionSend } from "../handlers/io.js";
import { notifyClient } from "../remote/broadcast.js";
import type { ClientHandle } from "../remote/client-handle.js";
import type { ZcodeAcpServer } from "../server.js";
import { turnRate } from "../turn-rate.js";
import { warn } from "../utils.js";
import type { WireUpdate } from "./project.js";

export type V2Phase = "idle" | "running" | "requires_action";

/** Token usage of one completed foreground work (V2 `Usage`). */
export interface V2Usage {
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  thoughtTokens?: number | null;
  cachedReadTokens?: number | null;
  cachedWriteTokens?: number | null;
}

/** One item of background work listed on a session (V2 `BackgroundWork`). */
export type BackgroundWorkItem =
  | { type: "terminal"; terminalId: string }
  | { type: "tool_call"; toolCallId: string }
  | { type: "subagent"; sessionId: string };

/** How the last foreground work of the session ended. */
export interface V2Stop {
  stopReason: string;
  /** Present for `stopReason: "error"`. */
  error?: { message: string; [key: string]: unknown };
}

export interface SessionState {
  stop: V2Stop | null;
  usage: V2Usage | null;
  background: BackgroundWorkItem[];
  /** Once `background` was reported, every snapshot carries it (even `[]`). */
  backgroundReported: boolean;
  /** Wall / LLM-only clock of the last completed turn (`_meta.zcode`). */
  turnMs?: number;
  llmMs?: number;
  /**
   * The live rate of the turn under way — an estimate, on a non-idle snapshot's
   * `_meta.zcode.tps`; the idle snapshot carries the figure the turn ended with.
   */
  liveTps?: number;
  /** Upstream's retry ladder while a model request is being retried (`_meta.zcode.retry`). */
  retry?: Record<string, unknown>;
}

/** V2 stop reasons the bridge produces; anything else is a `_`-prefixed custom value. */
const KNOWN_STOP_REASONS = new Set([
  "end_turn",
  "max_tokens",
  "max_turn_requests",
  "refusal",
  "cancelled",
  "error",
]);

/** Normalize a V1 stop reason to its V2 spelling. */
export function toV2StopReason(v1: string | undefined): string {
  if (!v1) return "end_turn";
  if (v1 === "cancellation") return "cancelled";
  if (KNOWN_STOP_REASONS.has(v1)) return v1;
  return v1.startsWith("_") ? v1 : `_zcode_${v1}`;
}

export class V2StateStore {
  private readonly states = new Map<string, SessionState>();

  private keyOf(server: ZcodeAcpServer, acpSid: string): string {
    return server.resolveSid(acpSid) ?? acpSid;
  }

  get(server: ZcodeAcpServer, acpSid: string): SessionState {
    const key = this.keyOf(server, acpSid);
    let state = this.states.get(key);
    if (!state) {
      state = { stop: null, usage: null, background: [], backgroundReported: false };
      this.states.set(key, state);
    }
    return state;
  }

  forget(zcodeSid: string): void {
    this.states.delete(zcodeSid);
  }

  /**
   * Forget the live rate of the turn that ended. A session the store never
   * saw stays unseen: this runs on every END transition, V1 turns included.
   */
  dropLiveTps(server: ZcodeAcpServer, acpSid: string): void {
    const state = this.states.get(this.keyOf(server, acpSid));
    if (state) delete state.liveTps;
  }

  /** V2 handles attached to any alias of `acpSid`, each with the alias it knows. */
  holders(
    server: ZcodeAcpServer,
    acpSid: string,
  ): Array<{ handle: ClientHandle; sessionId: string }> {
    const aliases = new Set(server.sessionAliases(acpSid));
    const out: Array<{ handle: ClientHandle; sessionId: string }> = [];
    for (const handle of server.clients.v2Handles?.() ?? []) {
      for (const sid of handle.attached) {
        if (aliases.has(sid)) out.push({ handle, sessionId: sid });
      }
    }
    return out;
  }

  /** True when at least one V2 connection holds the session. */
  held(server: ZcodeAcpServer, acpSid: string): boolean {
    return this.holders(server, acpSid).length > 0;
  }

  /**
   * Foreground work in flight: a registered turn loop that is not idle
   * between chain turns, a backend-owned turn no loop drives, or a compaction
   * window (reported busy on V1 as well).
   */
  busy(server: ZcodeAcpServer, acpSid: string): boolean {
    const zcodeSid = this.keyOf(server, acpSid);
    for (const turn of server.pendingTurns.values()) {
      if (turn.zcodeSid !== zcodeSid) continue;
      if (turn.face === "v2" && turn.holding) continue;
      return true;
    }
    // A declined sandbox ask hands off to a same-backend continuation between
    // the two rounds' registrations: that gap is one running turn, not idle.
    return (
      server.foreignActiveTurns.has(zcodeSid) ||
      server.autoCompactInFlight.has(zcodeSid) ||
      server.sandboxHandoffs.has(zcodeSid)
    );
  }

  /** The phase the engine's facts imply right now. */
  phaseOf(server: ZcodeAcpServer, acpSid: string): V2Phase {
    if (server.hasOpenAsk(acpSid)) return "requires_action";
    return this.busy(server, acpSid) ? "running" : "idle";
  }

  /** The current snapshot as a `state_update` (no send). */
  snapshot(server: ZcodeAcpServer, acpSid: string): WireUpdate {
    const state = this.get(server, acpSid);
    const phase = this.phaseOf(server, acpSid);
    const meta: Record<string, unknown> = {};
    if (phase === "idle") {
      if (typeof state.turnMs === "number") meta.turnMs = state.turnMs;
      if (typeof state.llmMs === "number") meta.llmMs = state.llmMs;
      const tps = state.usage
        ? turnRate(state.usage.outputTokens, state.llmMs, state.turnMs)
        : undefined;
      if (tps !== undefined) meta.tps = tps;
    } else {
      if (typeof state.liveTps === "number") meta.tps = state.liveTps;
      if (state.retry) meta.retry = state.retry;
    }
    const stop = phase === "idle" ? state.stop : null;
    return {
      sessionUpdate: "state_update",
      state: phase,
      ...(stop
        ? stop.stopReason === "error"
          ? { stopReason: "error", error: stop.error ?? { message: "turn failed" } }
          : { stopReason: stop.stopReason }
        : {}),
      ...(stop && state.usage ? { usage: state.usage } : {}),
      ...(state.backgroundReported ? { background: state.background } : {}),
      ...(Object.keys(meta).length > 0 ? { _meta: { zcode: meta } } : {}),
    };
  }
}

/**
 * Send one V2-only update to every V2 handle attached to the session, each
 * under the alias that handle opened, queued on the session's FIFO so a
 * snapshot never interleaves with a replay batch or a live turn's updates.
 * Best-effort: a dead client is logged, never thrown into the caller.
 */
export async function emitV2(
  server: ZcodeAcpServer,
  acpSid: string,
  update: WireUpdate,
): Promise<void> {
  const targets = server.v2?.holders(server, acpSid) ?? [];
  if (targets.length === 0) return;
  const results = await Promise.allSettled(
    targets.map(({ handle, sessionId }) =>
      enqueueSessionSend(sessionId, () => handle.notify("session/update", { sessionId, update })),
    ),
  );
  for (const r of results) {
    if (r.status === "rejected") {
      warn(
        `v2 emit failed (${update.sessionUpdate}): ${
          r.reason instanceof Error ? r.reason.message : String(r.reason)
        }`,
      );
    }
  }
}

/** Send a V2 update only to its requester, in the session's send order. */
export function emitV2To(
  handle: ClientHandle,
  sessionId: string,
  update: WireUpdate,
  isCurrent: () => boolean = () => true,
): Promise<void> {
  return enqueueSessionSend(sessionId, async () => {
    if (isCurrent()) await notifyClient(handle, "session/update", { sessionId, update });
  });
}

/**
 * Send one update addressed to ANOTHER session (a subagent child) to the V2
 * holders of `parentAcpSid`: clients learn children through their parent
 * (ADR-0039 B6 child mirror).
 */
export async function emitV2Child(
  server: ZcodeAcpServer,
  parentAcpSid: string,
  sessionId: string,
  update: WireUpdate,
): Promise<void> {
  const targets = server.v2.holders(server, parentAcpSid);
  if (targets.length === 0) return;
  const results = await Promise.allSettled(
    targets.map(({ handle }) =>
      enqueueSessionSend(sessionId, () => handle.notify("session/update", { sessionId, update })),
    ),
  );
  for (const r of results) {
    if (r.status === "rejected") {
      warn(
        `v2 child emit failed (${update.sessionUpdate}): ${
          r.reason instanceof Error ? r.reason.message : String(r.reason)
        }`,
      );
    }
  }
}

/** Send one private `_zcode/*` notification to the session's V2 holders (each under its alias). */
export async function emitV2Private(
  server: ZcodeAcpServer,
  acpSid: string,
  method: string,
  params: Record<string, unknown>,
): Promise<void> {
  const targets = server.v2.holders(server, acpSid);
  const results = await Promise.allSettled(
    targets.map(({ handle, sessionId }) => handle.notify(method, { ...params, sessionId })),
  );
  for (const r of results) {
    if (r.status === "rejected") {
      warn(
        `v2 emit failed (${method}): ${
          r.reason instanceof Error ? r.reason.message : String(r.reason)
        }`,
      );
    }
  }
}

/** Send the current state snapshot to the session's V2 holders. */
export function emitV2State(server: ZcodeAcpServer, acpSid: string): Promise<void> {
  return emitV2(server, acpSid, server.v2.snapshot(server, acpSid));
}

/**
 * {@link emitV2State} for the shared emit points: never throws and is a
 * no-op without the store (partial servers in tests have none), so a V1
 * path can call it unguarded.
 */
export function emitV2StateSafe(server: ZcodeAcpServer, acpSid: string): void {
  try {
    if (!server.v2) return;
    void emitV2State(server, acpSid).catch(() => undefined);
  } catch {
    // the V2 snapshot is additive — a V1 transition must never fail on it
  }
}

/**
 * Record how a backend turn ended, for the idle snapshot that follows. The
 * first terminal of a chain wins for an idle between chain members; each new
 * terminal replaces it.
 */
export function noteV2TurnEnd(
  server: ZcodeAcpServer,
  acpSid: string,
  stop: V2Stop,
  usage: V2Usage | null,
): void {
  if (!server.v2) return;
  const state = server.v2.get(server, acpSid);
  state.stop = stop;
  state.usage = usage;
}

/**
 * Wall / LLM clocks of the turn that just ended, for the idle snapshot the
 * END transition emits next. Both turn paths call it (the prompt pipeline's
 * finally, the backend-owned loop's): a turn that reported no usage leaves
 * both absent — never its predecessor's numbers (observed live: a cancelled
 * turn's idle snapshot still showing the previous turn's 4s).
 */
export function noteV2TurnClocks(
  server: ZcodeAcpServer,
  acpSid: string,
  clocks: { turnMs?: number; llmMs?: number },
): void {
  if (!server.v2) return;
  const state = server.v2.get(server, acpSid);
  if (typeof clocks.turnMs === "number") state.turnMs = clocks.turnMs;
  else delete state.turnMs;
  if (typeof clocks.llmMs === "number") state.llmMs = clocks.llmMs;
  else delete state.llmMs;
}

/**
 * The live rate of the turn under way, for the running snapshots until the
 * turn ends — the turn loop republishes it every few seconds (ADR-0037,
 * 2026-12-11 amendment). The END transition drops it with the turn (see
 * `emitSessionTurnState`): a later busy window never opens on this one's.
 */
export function noteV2LiveTurnRate(server: ZcodeAcpServer, acpSid: string, tps: number): void {
  if (!server.v2) return;
  server.v2.get(server, acpSid).liveTps = tps;
}

// ---------- loading progress (ADR-0039 B4) ----------

/** Track each state-only resume independently, before the backend id is known. */
const resuming = new WeakMap<ZcodeAcpServer, Set<{ handle: ClientHandle; sessionId: string }>>();

export function markV2Resuming(
  server: ZcodeAcpServer,
  handle: ClientHandle,
  sessionId: string,
): () => void {
  let targets = resuming.get(server);
  if (!targets) resuming.set(server, (targets = new Set()));
  const target = { handle, sessionId };
  targets.add(target);
  return () => {
    targets.delete(target);
  };
}

/**
 * Only a requester waiting on a state-only resume sees backend startup.
 * Replaying clients get history, not progress, before replay_complete.
 */
export async function noteStartupProgress(
  server: ZcodeAcpServer,
  method: string,
  params: Record<string, unknown>,
): Promise<void> {
  const targets = resuming.get(server);
  if (!targets?.size) return;
  let update: WireUpdate;
  if (method === "startup/pluginsDegraded") {
    update = {
      sessionUpdate: "notice",
      severity: "warning",
      title: "Plugins degraded",
      _meta: { zcode: { startup: params } },
    };
  } else {
    const loading =
      method === "startup/storageState"
        ? { stage: "storage", phase: params["phase"], elapsedMs: params["elapsedMs"] }
        : { stage: "plugins", ...params };
    update = { sessionUpdate: "state_update", state: "_zcode_loading", loading };
  }
  await Promise.all(
    [...targets].map((target) =>
      emitV2To(target.handle, target.sessionId, update, () => targets.has(target)),
    ),
  );
}
