/**
 * `quota/status` (ACP 2.16.0): the combined quota as pools and meters.
 * Shared verbatim by the V1 and V2 faces.
 *
 * The standard carries what every provider reports — a used percentage, an
 * absolute used / limit / remaining, a reset time — and the answer carries
 * nothing beside it: a value the standard has no field for (a GLM item's
 * per-model breakdown, the Ollama spend detail's token counts) stays on the
 * raw provider payload (the hub REST routes). The plan level is the pool's
 * `description`, a provider's status line an unavailable pool's, the spend
 * in USD a meter. Pull-only: nothing upstream announces quota changes, so
 * no `quota/status_update` is sent.
 *
 * Every value is the provider's own — a count only where it reported one, a
 * remaining only where it named it. The bridge's judgement is a meter's
 * `status` and a pool's `state`, both read off the percentages, and a
 * provider that answered with an error is one unavailable pool with no meters.
 */

import type * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";

import { accountUsageStatsViaHub, type UsageStatsResult } from "../handlers/account.js";

/** A meter this close to its limit reads `warning`; at it, `exceeded`. */
const WARNING_PERCENT = 80;

/** ISO 8601 lengths of the windows the bridge labels (`P30D` is a 30-day approximation). */
const WINDOW_LENGTHS: Record<string, string> = {
  "5h": "PT5H",
  Week: "P7D",
  Month: "P1M",
};

function meterStatus(usedPercent: number): v2.QuotaMeterStatus {
  if (usedPercent >= 100) return "exceeded";
  return usedPercent >= WARNING_PERCENT ? "warning" : "ok";
}

function resetsAt(epochMs: number | undefined): { resetsAt?: string } {
  return epochMs !== undefined ? { resetsAt: new Date(epochMs).toISOString() } : {};
}

/** The state of a pool its provider answered for; a pool without meters is not judged. */
function stateOf(meters: v2.QuotaMeter[]): Pick<v2.QuotaPool, "state"> {
  if (meters.length === 0) return {};
  return {
    state: meters.some((m) => (m.usedPercent ?? 0) >= 100) ? "exhausted" : "available",
  };
}

const UNAVAILABLE_REASONS: Record<string, string> = {
  auth_error: "sign in required",
  rate_limited: "rate limited, try again later",
  unavailable: "unavailable",
  none: "no active plan",
};

/** A provider that answered with an error: one pool, no meters, the reason. */
function failedPool(poolId: string, label: string, kind: string): v2.QuotaPool | null {
  // Not configured is no pool at all — the CLI omits the section too.
  if (kind === "not_configured") return null;
  return {
    poolId,
    label,
    state: "unavailable",
    description: UNAVAILABLE_REASONS[kind] ?? kind,
    meters: [],
  };
}

function glmPool(glm: UsageStatsResult["glm"]): v2.QuotaPool | null {
  if (glm.kind !== "success") return failedPool("glm", "GLM Coding Plan", glm.kind);
  const meters = (glm.items ?? []).map((item) => {
    // Absolute counters come with TOKENS_LIMIT and with MCP/TIME_LIMIT; the
    // key says which kind they count.
    const counted = item.usedCount !== undefined || item.totalCount !== undefined;
    const unit = !counted
      ? null
      : item.key.startsWith("token")
        ? "tokens"
        : item.key === "mcp"
          ? "requests"
          : null;
    return {
      meterId: item.key,
      label: item.label,
      usedPercent: item.usedPercent,
      ...(item.usedCount !== undefined ? { used: item.usedCount } : {}),
      ...(item.totalCount !== undefined ? { limit: item.totalCount } : {}),
      ...(unit ? { unit } : {}),
      ...(WINDOW_LENGTHS[item.label] ? { window: WINDOW_LENGTHS[item.label] } : {}),
      ...resetsAt(item.nextResetTime),
      status: meterStatus(item.usedPercent),
    };
  });
  return {
    poolId: "glm",
    label: "GLM Coding Plan",
    ...(glm.level ? { description: glm.level } : {}),
    ...stateOf(meters),
    meters,
  };
}

function opencodePool(go: UsageStatsResult["opencode"]): v2.QuotaPool | null {
  if (go.kind !== "success") return failedPool("opencode", "Opencode Go", go.kind);
  const meters = (go.windows ?? []).map((w) => ({
    meterId: w.key,
    label: w.label,
    usedPercent: w.usagePercent,
    ...(WINDOW_LENGTHS[w.label] ? { window: WINDOW_LENGTHS[w.label] } : {}),
    ...resetsAt(w.resetsAt),
    status: meterStatus(w.usagePercent),
  }));
  return { poolId: "opencode", label: "Opencode Go", ...stateOf(meters), meters };
}

function ollamaPool(oc: UsageStatsResult["ollama"]): v2.QuotaPool | null {
  if (oc.kind !== "success") return failedPool("ollama", "Ollama Cloud", oc.kind);
  const meters: v2.QuotaMeter[] = (oc.windows ?? []).map((w) => ({
    meterId: w.key,
    label: w.label,
    usedPercent: w.usagePercent,
    ...(WINDOW_LENGTHS[w.label] ? { window: WINDOW_LENGTHS[w.label] } : {}),
    ...resetsAt(w.resetsAt),
    status: meterStatus(w.usagePercent),
  }));
  if (oc.usage) {
    // The percentage is the monthly window's own derivation (spend ÷ credit).
    const credit = oc.usage.creditUsd;
    const percent =
      credit !== undefined && credit > 0 ? (oc.usage.usageUsd / credit) * 100 : undefined;
    meters.push({
      meterId: "spend_30d",
      label: "Spend, last 30 days",
      ...(percent !== undefined ? { usedPercent: Math.max(0, Math.min(100, percent)) } : {}),
      used: oc.usage.usageUsd,
      ...(credit !== undefined ? { limit: credit } : {}),
      unit: "USD",
      window: "P30D",
      ...(percent !== undefined ? { status: meterStatus(percent) } : {}),
    });
  }
  return { poolId: "ollama", label: "Ollama Cloud", ...stateOf(meters), meters };
}

function zcodePool(zcode: UsageStatsResult["zcode"]): v2.QuotaPool | null {
  if (zcode.kind !== "success") return failedPool("zcode", "ZCode Start Plan", zcode.kind);
  const meters = (zcode.windows ?? []).map((w) => ({
    meterId: w.key,
    label: w.label,
    usedPercent: w.usagePercent,
    used: w.usedUnits,
    limit: w.totalUnits,
    remaining: w.remainingUnits,
    unit: "tokens",
    ...resetsAt(w.resetsAt),
    status: meterStatus(w.usagePercent),
  }));
  return {
    poolId: "zcode",
    label: zcode.planName ?? "ZCode Start Plan",
    ...(zcode.planId ? { description: zcode.planId } : {}),
    ...stateOf(meters),
    meters,
  };
}

function antigravityPools(result: UsageStatsResult["antigravity"]): v2.QuotaPool[] {
  if (result.kind !== "success") {
    const failed = failedPool("antigravity", "Antigravity", result.kind);
    return failed ? [failed] : [];
  }
  return result.groups.map((group) => {
    const meters = group.buckets.map((b) => ({
      meterId: b.id,
      label: b.label,
      usedPercent: b.usagePercent,
      ...resetsAt(b.resetsAt),
      status: meterStatus(b.usagePercent),
    }));
    return {
      poolId: `antigravity:${group.name}`,
      label: group.name,
      ...(group.description ? { description: group.description } : {}),
      ...stateOf(meters),
      meters,
    };
  });
}

/** The standard pools and meters of one provider usage-stats answer. */
export function quotaPools(stats: UsageStatsResult): v2.QuotaPool[] {
  const pools = [
    glmPool(stats.glm),
    opencodePool(stats.opencode),
    ollamaPool(stats.ollama),
    zcodePool(stats.zcode),
    ...antigravityPools(stats.antigravity),
  ];
  return pools.filter((p): p is v2.QuotaPool => p !== null);
}

/** `quota/status`: the hub's cached answer when there is one, the providers' own otherwise. */
export async function quotaStatusV2(): Promise<v2.QuotaStatusResponse> {
  return { pools: quotaPools(await accountUsageStatsViaHub()) };
}
