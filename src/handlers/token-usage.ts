/**
 * Token accounting behind the standard usage updates (ACP SDK 2.16.0 rules).
 *
 * The 2.16.0 schema dropped the per-response usage fields the bridge used to
 * attach (`PromptResponse.usage`, the idle `state_update.usage`) in favour of
 * two session updates:
 *
 *   - `token_usage` — the tokens one completed model call used. The bridge
 *     learns usage per BACKEND turn, not per model call, so it reports a
 *     turn's combined usage in one update (the rule allows that for an agent
 *     that knows no finer split), reported by the turn loop in the work's own
 *     order, before the idle snapshot that closes it — so every update a
 *     client receives belongs to the foreground work under way. A backend
 *     turn no loop reports (compaction's internal turn, a cancelled turn's
 *     abandoned terminal) moves the session total alone. No V2 capability is
 *     required; a V1 client must have advertised
 *     `clientCapabilities.session.tokenUsage`. Never replayed: a resumed
 *     session's earlier turns are not reported again.
 *   - `usage_update.cumulativeUsage` — the running total for the session,
 *     split by model. Each value replaces the previous one as a whole.
 *
 * The 2.16.0 `Usage` counts cache tokens INSIDE `inputTokens`
 * (`totalTokens = inputTokens + outputTokens`). `toAcpTurnUsage`
 * (handlers/session.ts) normalizes to the opposite, cache-exclusive
 * convention of the V1 answer's `usage` — never feed its output to these
 * updates.
 *
 * The V2 face reports usage through these updates ALONE (one-shot migration,
 * 2026-12-24, no compat window): its idle `state_update` carries no `usage`.
 * The V1 answer keeps the legacy field, and gets `token_usage` only when the
 * client advertised `clientCapabilities.session.tokenUsage`.
 */

import type * as acp from "@agentclientprotocol/sdk/unstable";

import { currentModelCached } from "../config/model-cache.js";
import { faceOf } from "../remote/client-handle.js";
import type { ClientLike } from "../remote/broadcast.js";
import type { ZcodeAcpServer } from "../server.js";
import { warn } from "../utils.js";
import { emitV2 } from "../v2/state.js";
import { sendSessionUpdatePerClient } from "./io.js";

type OptionalCount =
  "inputTokens" | "outputTokens" | "thoughtTokens" | "cachedReadTokens" | "cachedWriteTokens";

/** The backend's spelling of each optional count. */
const OPTIONAL_COUNTS: Array<[field: OptionalCount, source: string]> = [
  ["inputTokens", "inputTokens"],
  ["outputTokens", "outputTokens"],
  ["thoughtTokens", "reasoningTokens"],
  ["cachedReadTokens", "cacheReadTokens"],
  ["cachedWriteTokens", "cacheWriteTokens"],
];

/** Token accounting of one backend session. */
interface SessionTokens {
  /** Backend turns already reported: a terminal can reach two paths. */
  reported: Set<string>;
  total: acp.Usage | null;
  /** The total split by model, keyed by the config-option value spelling. */
  models: Map<string, acp.Usage>;
  /** A turn whose model stayed unknown: its tokens count in the total alone. */
  unattributed: boolean;
  /** Last context gauge published: a V1 `usage_update` still requires both. */
  gauge: { used: number; size: number } | null;
  /** Terminals the listener recorded and no turn loop reported yet, by turn id. */
  unclaimed: Map<string, ReturnType<typeof setTimeout>>;
}

const ledgers = new WeakMap<ZcodeAcpServer, Map<string, SessionTokens>>();

/** Reported-turn ids kept for the dedup: a long session must not grow without bound. */
const REPORTED_TURNS_KEPT = 500;

/**
 * How long a terminal no turn loop reported waits before the listener reports
 * it. A loop reaches a queued terminal in milliseconds; what it never reaches
 * (a foreign wake-up turn, compaction's internal turn, the abandoned turn
 * after a bridge-side cancel) is reported once this has passed.
 */
const UNCLAIMED_TERMINAL_MS = 1_500;

function ledgerOf(server: ZcodeAcpServer, zcodeSid: string): SessionTokens {
  let sessions = ledgers.get(server);
  if (!sessions) ledgers.set(server, (sessions = new Map()));
  let ledger = sessions.get(zcodeSid);
  if (!ledger) {
    ledger = {
      reported: new Set(),
      total: null,
      models: new Map(),
      unattributed: false,
      gauge: null,
      unclaimed: new Map(),
    };
    sessions.set(zcodeSid, ledger);
  }
  return ledger;
}

/** Drop a retired session's accounting, the reports still waiting included. */
export function forgetTokenUsage(server: ZcodeAcpServer, zcodeSid: string): void {
  const ledger = ledgers.get(server)?.get(zcodeSid);
  if (!ledger) return;
  for (const timer of ledger.unclaimed.values()) clearTimeout(timer);
  ledgers.get(server)?.delete(zcodeSid);
}

/** Remember the context gauge the bridge published (`usage_update` `used` / `size`). */
export function noteUsageGauge(
  server: ZcodeAcpServer,
  zcodeSid: string,
  used: number,
  size: number,
): void {
  ledgerOf(server, zcodeSid).gauge = { used, size };
}

/**
 * The backend's per-turn usage as a 2.16.0 `Usage`, or undefined when the
 * backend reported none (no synthetic zeros: a rule forbids estimates).
 * `inputTokens` is the backend's own cache-INCLUSIVE figure.
 */
export function toTokenUsage(
  raw: Record<string, unknown> | null | undefined,
): acp.Usage | undefined {
  if (!raw) return undefined;
  const count = (key: string): number | undefined => {
    const value = raw[key];
    return typeof value === "number" && Number.isFinite(value) ? value : undefined;
  };
  const inputTokens = count("inputTokens");
  const outputTokens = count("outputTokens");
  // A report carrying both parts must total their sum.
  const totalTokens =
    inputTokens !== undefined && outputTokens !== undefined
      ? inputTokens + outputTokens
      : count("totalTokens");
  if (totalTokens === undefined) return undefined;
  const usage: acp.Usage = { totalTokens };
  for (const [field, source] of OPTIONAL_COUNTS) {
    const value = count(source);
    if (value !== undefined) usage[field] = value;
  }
  return usage;
}

/** Sum two usages: a count either side did not report stays unreported. */
function addUsage(a: acp.Usage | null, b: acp.Usage): acp.Usage {
  if (!a) return { ...b };
  const sum: acp.Usage = { totalTokens: a.totalTokens + b.totalTokens };
  for (const [field] of OPTIONAL_COUNTS) {
    const x = a[field];
    const y = b[field];
    if (typeof x === "number" && typeof y === "number") sum[field] = x + y;
  }
  return sum;
}

/** A backend turn that completed with a usage block. */
export interface CompletedTurnUsage {
  /** The backend turn id: what keeps a terminal that reaches two paths reported once. */
  id: string | null;
  usage: Record<string, unknown> | null;
}

/**
 * A backend turn ended and its terminal has reached the listener alone. No
 * turn loop holding the session, nothing else will report it: reported here
 * as it arrives. While a loop holds the session the report WAITS — the loop
 * that processes the terminal reports the turn itself, in the turn's own
 * order (its reply, then its tokens, then the idle snapshot; reported here at
 * once, a terminal reaching the listener ahead of the loop's dispatch of the
 * turn's own text put the tokens before that text) — and a terminal no loop
 * reports is reported here once `UNCLAIMED_TERMINAL_MS` has passed. One
 * naming no turn cannot be deduplicated: the loop's alone.
 */
export function noteUnclaimedTerminal(
  server: ZcodeAcpServer,
  acpSid: string,
  turn: CompletedTurnUsage,
): void {
  const turnId = turn.id;
  if (!turnId || !toTokenUsage(turn.usage)) return;
  const zcodeSid = server.resolveSid(acpSid) ?? acpSid;
  // No loop reports this turn inside a foreground work's own order (compaction's
  // internal turn, the abandoned turn after a cancel, a foreign wake-up turn).
  // A client adds up `token_usage` per foreground work, and this turn belongs
  // to none of its turns — a compaction's tokens landing before the idle
  // snapshot that closes the turn before it were counted as that turn's. So
  // the session total alone moves here, never a `token_usage`.
  const report = (): void =>
    void noteTurnTokenUsage(server, acpSid, turn, undefined, { tokenUsage: false });
  const loopHolds = [...server.pendingTurns.values()].some((t) => t.zcodeSid === zcodeSid);
  if (!loopHolds) {
    report();
    return;
  }
  const ledger = ledgerOf(server, zcodeSid);
  const timer = setTimeout(() => {
    ledger.unclaimed.delete(turnId);
    report();
  }, UNCLAIMED_TERMINAL_MS);
  timer.unref?.();
  clearTimeout(ledger.unclaimed.get(turnId));
  ledger.unclaimed.set(turnId, timer);
}

/**
 * Report one backend turn's usage — `token_usage`, then the cumulative
 * `usage_update` — exactly once per backend turn. Call it before the turn
 * settles: the updates must reach the client ahead of the V1 prompt response
 * / the V2 idle snapshot. A turn without a usage block reports nothing.
 * `tokenUsage: false` moves the session total alone (see
 * {@link noteUnclaimedTerminal}).
 */
export async function noteTurnTokenUsage(
  server: ZcodeAcpServer,
  acpSid: string,
  turn: CompletedTurnUsage,
  cx?: acp.AgentContext,
  opts: { tokenUsage?: boolean } = {},
): Promise<void> {
  const usage = toTokenUsage(turn.usage);
  if (!usage) return;
  const zcodeSid = server.resolveSid(acpSid) ?? acpSid;
  const ledger = ledgerOf(server, zcodeSid);
  if (turn.id) {
    // This report stands for the turn: the listener's delayed one is off.
    const waiting = ledger.unclaimed.get(turn.id);
    if (waiting) {
      clearTimeout(waiting);
      ledger.unclaimed.delete(turn.id);
    }
    if (ledger.reported.has(turn.id)) return;
    ledger.reported.add(turn.id);
    if (ledger.reported.size > REPORTED_TURNS_KEPT) {
      ledger.reported.delete(ledger.reported.values().next().value as string);
    }
  }
  // A cached model keeps the sends on the caller's tick: the updates reach the
  // wire ahead of the idle snapshot a settling turn emits next.
  const model =
    server.modelCache.get(zcodeSid) ?? (await currentModelCached(server, zcodeSid).catch(() => ""));
  ledger.total = addUsage(ledger.total, usage);
  if (model) ledger.models.set(model, addUsage(ledger.models.get(model) ?? null, usage));
  else ledger.unattributed = true;
  const cumulativeUsage: acp.CumulativeUsage = {
    ...ledger.total,
    // The split must add up to the total: leave it out once a turn's model stayed unknown.
    ...(ledger.unattributed
      ? {}
      : { models: [...ledger.models].map(([name, part]) => ({ model: name, usage: part })) }),
  };
  const tokenUsage: acp.TokenUsage = { usage, ...(model ? { model } : {}) };
  const v1TokenUpdate: acp.SessionUpdate = { sessionUpdate: "token_usage", ...tokenUsage };
  const v1Cumulative: acp.SessionUpdate | null = ledger.gauge
    ? {
        sessionUpdate: "usage_update",
        used: ledger.gauge.used,
        size: ledger.gauge.size,
        cumulativeUsage,
      }
    : null;
  // V2 needs no capability and reaches every holder; a V1 connection opted in
  // with `session.tokenUsage` or gets nothing.
  const wantsV1 = (client: ClientLike): boolean =>
    faceOf(client) !== "v2" && server.clients.advertisesSession(client, "tokenUsage");
  const target = cx ?? server.clients.broadcast();
  const sends: Array<Promise<void>> = [];
  if (opts.tokenUsage !== false) {
    sends.push(
      emitV2(server, acpSid, { sessionUpdate: "token_usage", ...tokenUsage }),
      sendSessionUpdatePerClient(server, target, acpSid, (client) =>
        wantsV1(client) ? v1TokenUpdate : null,
      ),
    );
  }
  sends.push(emitV2(server, acpSid, { sessionUpdate: "usage_update", cumulativeUsage }));
  if (v1Cumulative) {
    sends.push(
      sendSessionUpdatePerClient(server, target, acpSid, (client) =>
        wantsV1(client) ? v1Cumulative : null,
      ),
    );
  }
  const results = await Promise.allSettled(sends);
  for (const r of results) {
    if (r.status === "rejected") {
      warn(
        `token usage update failed: ${r.reason instanceof Error ? r.reason.message : String(r.reason)}`,
      );
    }
  }
}
