/**
 * Token accounting of a Relay Bridge behind the standard usage updates
 * (ACP 2.16.0 §1): one `token_usage` per completed backend turn and the
 * session's running `usage_update.cumulativeUsage`.
 *
 * The upstream prompt answer carries its usage in the 2.16.0 `Usage` spelling
 * already (`inputTokens` cache-inclusive, `totalTokens = inputTokens +
 * outputTokens`), so the relay forwards it as it came and keeps only the
 * session running total — split by model while every turn named one, left out
 * once a turn's model stayed unknown. A turn without a usage block reports
 * nothing: no synthetic totals.
 */

import type * as acp from "@agentclientprotocol/sdk/unstable";

type OptionalCount =
  "inputTokens" | "outputTokens" | "thoughtTokens" | "cachedReadTokens" | "cachedWriteTokens";

const OPTIONAL_COUNTS: readonly OptionalCount[] = [
  "inputTokens",
  "outputTokens",
  "thoughtTokens",
  "cachedReadTokens",
  "cachedWriteTokens",
];

/**
 * The upstream's usage as a 2.16.0 `Usage`, or undefined when it reported no
 * total (no synthetic zeros). `inputTokens` is the upstream's cache-inclusive
 * figure.
 */
export function toRelayUsage(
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
  for (const field of OPTIONAL_COUNTS) {
    const value = count(field);
    if (value !== undefined) usage[field] = value;
  }
  return usage;
}

/** Sum two usages: a count either side did not report stays unreported. */
function addUsage(a: acp.Usage | null, b: acp.Usage): acp.Usage {
  if (!a) return { ...b };
  const sum: acp.Usage = { totalTokens: a.totalTokens + b.totalTokens };
  for (const field of OPTIONAL_COUNTS) {
    const x = a[field];
    const y = b[field];
    if (typeof x === "number" && typeof y === "number") sum[field] = x + y;
  }
  return sum;
}

interface SessionUsage {
  total: acp.Usage | null;
  /** The total split by model, keyed by the identifier used for the calls. */
  models: Map<string, acp.Usage>;
  /** A turn whose model stayed unknown: its tokens count in the total alone. */
  unattributed: boolean;
}

/** What one completed turn reports: its own usage and the session's new total. */
export interface TurnUsage {
  tokenUsage: acp.TokenUsage;
  cumulativeUsage: acp.CumulativeUsage;
}

/** Per-session token ledger of a relay (in memory only; cleared on retire). */
export class RelayUsageLedger {
  private readonly sessions = new Map<string, SessionUsage>();

  /**
   * Record one completed turn's usage. Null when the answer carried none.
   * `model` is the identifier used for the turn's calls, when known.
   */
  note(
    sessionId: string,
    raw: Record<string, unknown> | null | undefined,
    model?: string,
  ): TurnUsage | null {
    const usage = toRelayUsage(raw);
    if (!usage) return null;
    let session = this.sessions.get(sessionId);
    if (!session) {
      session = { total: null, models: new Map(), unattributed: false };
      this.sessions.set(sessionId, session);
    }
    session.total = addUsage(session.total, usage);
    if (model) session.models.set(model, addUsage(session.models.get(model) ?? null, usage));
    else session.unattributed = true;
    const cumulativeUsage: acp.CumulativeUsage = {
      ...session.total,
      // The split must add up to the total: leave it out once a turn's model stayed unknown.
      ...(session.unattributed
        ? {}
        : { models: [...session.models].map(([name, part]) => ({ model: name, usage: part })) }),
    };
    return {
      tokenUsage: { usage, ...(model ? { model } : {}) },
      cumulativeUsage,
    };
  }

  forget(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  clear(): void {
    this.sessions.clear();
  }
}
