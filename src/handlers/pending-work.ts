/**
 * `_zcode/pendingBackgroundWork` — the read-only ACP extension method behind
 * Proposal 0003: the explicit pending-work signal the t3code idle-release
 * flavor consumes as its documented fallback (the handoff:
 * docs/handoff/2026-11-30-zcode-acp-bridge-observability.md).
 *
 * Contract:
 *   - params REQUIRE the ACP `sessionId` (the route's zod parser enforces the
 *     field; an unknown session is an ERROR, never an idle answer — a missing
 *     mapping must not read as "no work");
 *   - the handler resolves ACP session → backend session through the server's
 *     own session registry, so one session's task titles are never exposed
 *     through another session's lookup;
 *   - the answer is the BackgroundTaskListener's EVENT-DERIVED cache plus a
 *     coverage verdict — never a backend roster query. `state:"unknown"`
 *     (missing listener, mid-flight attach/resume, observed event gap) means
 *     an empty cache is NOT proof of idle: the consumer must treat unknown as
 *     not-blocking or re-query. A stale POSITIVE expires through the
 *     consumers' own bounded pin and the bridge's roster reconciliation
 *     (`session/subagents` backstop).
 */

import type { ZcodeAcpServer } from "../server.js";

/** Result of `_zcode/pendingBackgroundWork` (field spelling is final). */
export interface PendingBackgroundWorkResult {
  /** "known" = the listener covers the session's whole visible lifetime. */
  state: "known" | "unknown";
  /** Delivery-aware: card-terminal subagent work OR a result-delivery turn in flight. */
  subagentsOutstanding: boolean;
  /** Card-level outstanding subagent count (0 does not imply idle — see state). */
  count: number;
  /** ACP tool_call ids of the outstanding subagent cards. */
  callIds: string[];
  /** Per-card detail for classification (Proposal 0003 §2). */
  tasks: Array<{ callId: string; toolName?: string; title?: string; startedAt?: string }>;
}

/** The unknown answer for a session whose lifetime nobody covered. */
const UNKNOWN_RESULT: PendingBackgroundWorkResult = {
  state: "unknown",
  subagentsOutstanding: false,
  count: 0,
  callIds: [],
  tasks: [],
};

/**
 * `_zcode/pendingBackgroundWork` handler. Read-only, best-effort: only an
 * unknown SESSION id errors — every known session gets a (possibly
 * coverage-unknown) answer, never a fabricated idle.
 */
export async function pendingBackgroundWork(
  server: ZcodeAcpServer,
  params: { sessionId: string },
): Promise<PendingBackgroundWorkResult> {
  const acpSid = params.sessionId;
  if (!acpSid) throw new Error("pendingBackgroundWork requires sessionId");
  const zcodeSid = server.resolveSid(acpSid);
  if (!zcodeSid) {
    // A lazy placeholder (registered, not yet materialized) has no backend
    // lifetime to cover — unknown, not an error. Anything else is an unknown
    // session and MUST error rather than read as idle.
    if (!server.pendingSessions.has(acpSid)) {
      throw new Error(`pendingBackgroundWork: unknown session ${acpSid}`);
    }
    return UNKNOWN_RESULT;
  }
  const listener = server.backgroundListeners.get(zcodeSid);
  if (!listener) {
    // Known session, no listener: the event-derived cache does not exist, so
    // its emptiness cannot be proof of idle — coverage unknown.
    return UNKNOWN_RESULT;
  }
  const snapshot = listener.pendingBackgroundWorkSnapshot();
  return {
    state: snapshot.coverage,
    subagentsOutstanding: snapshot.outstanding,
    count: snapshot.count,
    callIds: snapshot.callIds,
    tasks: snapshot.tasks,
  };
}
