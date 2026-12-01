/**
 * `_zcode/pendingBackgroundWork` — read-only ACP extension answering whether
 * background subagent work is still outstanding for a session (the t3code
 * idle-teardown contract, 2026-11-30).
 *
 * Root cause it serves: a host that settles its run when the assistant message
 * lands (not when `session/prompt` returns) schedules an idle release that
 * tears the whole bridge + backend tree down — killing in-memory background
 * subagents with it. The bridge already HELDS the prompt open for exactly this
 * work (held-prompt chain), but a host has no way to SEE that. Two signals
 * close the gap:
 *
 *   1. this pull query — `{subagentsOutstanding, count, callIds, tasks}` —
 *      declared in initialize at `agentCapabilities._meta.zcode.
 *      pendingBackgroundWork` (the value is the method name, mirroring how
 *      `_session/steering` declares itself);
 *   2. the lightweight inline count the held loop's bg_* card heartbeat
 *      carries at `_meta.zcode.pendingBackgroundWork` (`pendingWorkMeta`
 *      below) — readable off the heartbeat without any query.
 *
 * Strictly read-only: an unknown session answers the empty result rather than
 * materializing a lazy placeholder (ensureRealSession would spawn a backend —
 * the one thing a release guard must never trigger). Data source is the
 * session's BackgroundTaskListener tracked state, the same authority the held
 * loop and the serve bridge's idle exit already read.
 */

import type { ZcodeAcpServer } from "../server.js";

/** Method name, also declared as `_meta.zcode.pendingBackgroundWork`. */
export const PENDING_BACKGROUND_WORK_METHOD = "_zcode/pendingBackgroundWork";

/** One outstanding subagent task, as the query's `tasks[]` row. */
export interface PendingWorkTask {
  /** The ACP tool_call_id of the task's bg_* card. */
  callId: string;
  /** Backend tool name ("Agent") when the status payload carried one. */
  toolName?: string;
  /** The card title as advertised to clients (localized "[background] …"). */
  title?: string;
  /** Backend start timestamp (verbatim from the status payload). */
  startedAt?: string;
}

export interface PendingBackgroundWorkResult {
  /** True while at least one subagent task is still running. */
  subagentsOutstanding: boolean;
  /** Number of outstanding subagent tasks. */
  count: number;
  /** Their bg_* card ids (the cards the held loop keeps in_progress). */
  callIds: string[];
  /** Detail rows (see {@link PendingWorkTask}). */
  tasks: PendingWorkTask[];
}

const EMPTY_RESULT: PendingBackgroundWorkResult = {
  subagentsOutstanding: false,
  count: 0,
  callIds: [],
  tasks: [],
};

/**
 * The `_zcode/pendingBackgroundWork` handler. Synchronous by construction —
 * the answer is read from in-memory tracked state, never from the backend.
 */
export function pendingBackgroundWork(
  server: ZcodeAcpServer,
  params: { sessionId: string },
): PendingBackgroundWorkResult {
  // Accept either id spelling (ACP sid via the session map, or a backend sid
  // passed through directly) — both key the same listener registry.
  const zcodeSid = server.resolveSid(params.sessionId) ?? params.sessionId;
  const listener = server.backgroundListeners.get(zcodeSid);
  if (!listener) return EMPTY_RESULT;
  const callIds = listener.outstandingSubagentCallIds();
  if (callIds.length === 0) return EMPTY_RESULT;
  return {
    subagentsOutstanding: true,
    count: callIds.length,
    callIds,
    tasks: listener.outstandingSubagentTaskSummaries(),
  };
}

/**
 * The heartbeat's inline signal shape: the outstanding-subagent count at
 * `_meta.zcode.pendingBackgroundWork`. Kept in one place so the contract the
 * t3code flavor reads has exactly one spelling.
 */
export function pendingWorkMeta(count: number): { zcode: { pendingBackgroundWork: number } } {
  return { zcode: { pendingBackgroundWork: count } };
}
