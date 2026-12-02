/**
 * Auto-compact: when the session's context-window usage exceeds a threshold,
 * automatically invoke `session/compact` so the next prompt has room.
 *
 * The threshold lives in `autoCompact.threshold` (~/.config/zcode-acp/
 * config.json; absolute token count) with `ZCODE_ACP_AUTO_COMPACT_THRESHOLD`
 * as the env fallback — 0/unset = disabled. The compaction target is decided
 * by the zcode backend — we only control *when* to trigger.
 *
 * Armed by `prompt()` after a successful `end_turn` and after a turn the USER
 * cancelled (that is when a long turn leaves the context at its largest), but
 * run DETACHED via runAutoCompactDetached once the turn's cleanup has landed
 * (pendingTurns delete + running:false turnState): awaiting it inside the
 * turn kept the FINISHED turn registered for the whole compaction, so any
 * cancel or follow-up prompt preempted it — stopBackendTurn plus the drain
 * gate's close escalation killed the compaction's internal AI turn, the dead
 * lock read as "released", and the bridge reported a false "✓ compressed"
 * while the context never shrank. Failures are best-effort (logged, never
 * thrown).
 *
 * The outcome is judged by occupancy, never by the RPC ack (which only says
 * "accepted"): compact() re-reads the usage afterwards, the report carries
 * "before → after", and a compaction that left the context as large is not
 * announced as a success.
 */

import { randomUUID } from "node:crypto";

import type * as acp from "@agentclientprotocol/sdk/unstable";

import { compact } from "../handlers/extensions.js";
import { messages } from "../i18n.js";
import { pushSettled, pushSourceLabel } from "../push/push.js";
import type { ZcodeAcpServer } from "../server.js";
import { log, warn } from "../utils.js";
import { sendTextChunk } from "../handlers/io.js";
import { currentModelCached } from "./model-cache.js";
import { modelContextWindow, parseModelValue } from "./options.js";
import { autoCompactThreshold } from "./settings.js";

// Re-exported for existing importers (tests, docs); the merge lives in settings.ts.
export { autoCompactThreshold };

// ---------- outcome ----------

/** The outcome markers compact() returns next to the backend's RPC result. */
export interface CompactOutcome {
  __lockTimeout?: boolean;
  __compactFailed?: boolean;
  /** Occupancy read right before the compaction request; undefined = unreadable. */
  __preUsed?: number;
  /** Occupancy read after the compaction settled; undefined = unreadable. */
  __postUsed?: number;
}

export type CompactVerdict =
  | { kind: "timeout" }
  | { kind: "failed" }
  | { kind: "shrunk"; before: number; after: number }
  | { kind: "notShrunk"; used: number }
  | { kind: "unknown" };

/**
 * Judge a finished compaction by what it did to the context, not by its ack:
 * the backend answers "accepted" both for a real compaction and for one it
 * skipped (too little to summarize), and the bridge used to report "✓
 * compressed" for both.
 */
export function judgeCompaction(result: CompactOutcome): CompactVerdict {
  if (result.__lockTimeout) return { kind: "timeout" };
  if (result.__compactFailed) return { kind: "failed" };
  const before = result.__preUsed;
  const after = result.__postUsed;
  if (before === undefined || after === undefined) return { kind: "unknown" };
  return after < before ? { kind: "shrunk", before, after } : { kind: "notShrunk", used: after };
}

/**
 * The user-facing line for a compaction's verdict. A context still at or
 * above the trigger line after a compaction gets the raise-the-threshold hint
 * — the compaction cannot get it any smaller, so re-running would only
 * re-summarize the summary.
 */
export function compactVerdictText(
  m: ReturnType<typeof messages>,
  verdict: CompactVerdict,
  threshold: number,
): string {
  const fmt = (n: number): string => n.toLocaleString();
  switch (verdict.kind) {
    case "timeout":
      return m.autoCompactTimeout;
    case "failed":
      return m.autoCompactFailed(m.autoCompactBackendFailed);
    case "shrunk": {
      const line = m.autoCompactDoneWithUsage(fmt(verdict.before), fmt(verdict.after));
      return verdict.after >= threshold
        ? `${line}\n${m.autoCompactAboveThreshold(fmt(threshold))}`
        : line;
    }
    case "notShrunk":
      return `${m.autoCompactNotShrunk(fmt(verdict.used))}\n${m.autoCompactAboveThreshold(fmt(threshold))}`;
    default:
      return m.autoCompactDone;
  }
}

// ---------- re-arm guard ----------

/**
 * True while the session sits in the band a recent compaction could not get
 * out of: another one may run only once usage has grown past that
 * compaction's post reading by half a threshold. Without it a threshold lower
 * than a compaction's own floor (summary + restored files + fixed context)
 * re-compacts at EVERY turn end. The band belongs to the threshold it was
 * recorded under — a threshold the user changed since is not held by it.
 */
export function autoCompactSuppressed(
  server: ZcodeAcpServer,
  zcodeSid: string,
  used: number,
  threshold: number,
): boolean {
  const last = server.autoCompactLast?.get(zcodeSid);
  return last !== undefined && last.threshold === threshold && used < last.postUsed + threshold / 2;
}

// ---------- threshold sanity ----------

/**
 * Below this a compaction's own floor may not fit under the threshold: every
 * compaction would land back above it. Warned, not enforced.
 */
export const AUTO_COMPACT_MIN_THRESHOLD = 100_000;

/** Upstream's buffer between its mid-turn trigger and the window end. */
const BACKEND_COMPACT_BUFFER_TOKENS = 13_000;

/**
 * The context size at which the backend's own mid-turn compaction fires
 * (mirrors upstream compact/policy.ts): window − output reserve − 13K, the
 * reserve being min(maxOutput ?? 32K, max(21K, 8% of the window)). The model's
 * declared output cap is not available bridge-side, so the default is assumed
 * — the estimate runs high only on windows above 400K with a small cap.
 */
export function backendMidTurnTrigger(contextWindow: number): number {
  const reserve = Math.min(32_000, Math.max(21_000, Math.floor(contextWindow * 0.08)));
  return contextWindow - reserve - BACKEND_COMPACT_BUFFER_TOKENS;
}

/** Which threshold warnings this bridge process already emitted, per server. */
const thresholdWarnings = new WeakMap<ZcodeAcpServer, Set<"low" | "aboveBackend">>();

/** Warn once per process about a threshold that cannot do its job. */
export function warnAutoCompactThreshold(
  server: ZcodeAcpServer,
  threshold: number,
  contextWindow: number,
): void {
  let warned = thresholdWarnings.get(server);
  if (!warned) thresholdWarnings.set(server, (warned = new Set()));

  if (!warned.has("low") && threshold < AUTO_COMPACT_MIN_THRESHOLD) {
    warned.add("low");
    warn(
      `auto-compact: threshold ${threshold} is below ${AUTO_COMPACT_MIN_THRESHOLD} — a compaction's own floor (summary, restored files, fixed context) may not fit under it and it would re-compact at every turn end; raise autoCompact.threshold`,
    );
  }
  const backendTrigger = contextWindow > 0 ? backendMidTurnTrigger(contextWindow) : undefined;
  if (backendTrigger !== undefined && !warned.has("aboveBackend") && threshold >= backendTrigger) {
    warned.add("aboveBackend");
    warn(
      `auto-compact: threshold ${threshold} is at or above the backend's own mid-turn trigger (~${backendTrigger}) — the backend compacts first and this threshold never fires`,
    );
  }
}

/** The session model's context window: the local ladder, else the backend's. */
async function contextWindowFor(
  server: ZcodeAcpServer,
  zcodeSid: string,
  projectionWindow: number,
): Promise<number> {
  try {
    const cur = parseModelValue(await currentModelCached(server, zcodeSid));
    return modelContextWindow(cur?.providerId ?? "", cur?.modelId ?? "") || projectionWindow || 0;
  } catch {
    return projectionWindow || 0;
  }
}

/**
 * If the threshold is configured and the session's current context usage meets
 * or exceeds it, invoke `compact()`. No-op when the threshold is unset/zero,
 * when usage is below the threshold, while the re-arm guard holds, or on any
 * error (best-effort).
 */
export async function maybeAutoCompact(
  server: ZcodeAcpServer,
  cx: acp.AgentContext,
  acpSid: string,
  zcodeSid: string,
): Promise<void> {
  const threshold = autoCompactThreshold();
  if (threshold <= 0) return; // disabled

  const msgId = randomUUID();
  try {
    // Read current context usage via session/read. messageLimit keeps the
    // backend from serializing the whole message array into a snapshot whose
    // only consumer here is `projection.contextUsed`.
    let used = 0;
    let projectionWindow = 0;
    try {
      const backend = await server.ensureBackend();
      const resp = await backend.request(
        server.nextId(),
        "session/read",
        { sessionId: zcodeSid, messageLimit: 1 },
        5000,
      );
      if (resp.error) return;
      const result = (resp.result ?? {}) as {
        projection?: { contextUsed?: number; contextWindow?: number };
      };
      used = result.projection?.contextUsed ?? 0;
      projectionWindow = result.projection?.contextWindow ?? 0;
    } catch (e) {
      warn(`auto-compact: session/read failed (${e instanceof Error ? e.message : String(e)})`);
      return;
    }

    if (used < threshold) {
      // Under the threshold the last compaction's reading constrains nothing.
      server.autoCompactLast?.delete(zcodeSid);
      return;
    }

    warnAutoCompactThreshold(
      server,
      threshold,
      await contextWindowFor(server, zcodeSid, projectionWindow),
    );
    if (autoCompactSuppressed(server, zcodeSid, used, threshold)) {
      log(
        `auto-compact: contextUsed=${used} is within half a threshold of the last compaction's reading — not re-compacting`,
      );
      return;
    }

    log(`auto-compact: contextUsed=${used} >= threshold=${threshold}, compacting…`);
    // The busy window (running:true to every client, settle at the end) is
    // owned by compact() itself — the single raise point for manual AND auto
    // compactions alike, so the window is reported identically wherever the
    // compaction was started from. Until it raises, the in-flight flag this
    // run's detached wrapper already set holds any prompt that arrives.
    const m = messages();
    await sendTextChunk(
      cx,
      acpSid,
      m.autoCompactStart(used.toLocaleString(), threshold.toLocaleString()),
      msgId,
    );

    // compact() handles: session/compact → waitForTurnIdle → emitInitialUsage
    // → the post-compaction usage read the verdict below is judged on.
    const verdict = judgeCompaction(
      (await compact(server, { sessionId: acpSid }, cx, { threshold })) as CompactOutcome,
    );
    // The phone mirrors the outcome the client sees (§5.2 settled kind
    // `compact` — this is the AUTO path only; a manual /compact is
    // user-initiated and watched, so it never pushes). The arming turn's own
    // `turn` push already fired at its settle — this lands ~minutes later as
    // the "everything settled" signal.
    if (verdict.kind === "timeout") {
      await sendTextChunk(cx, acpSid, m.autoCompactTimeout, msgId);
      pushSettled(server, {
        kind: "compact",
        label: pushSourceLabel(server, acpSid),
        title: "auto-compact timed out",
      });
    } else if (verdict.kind === "failed") {
      // The backend swallowed the failure into a state.updated notification —
      // without this check the user saw "✓ compressed" while nothing shrank.
      await sendTextChunk(cx, acpSid, m.autoCompactFailed(m.autoCompactBackendFailed), msgId);
      pushSettled(server, {
        kind: "compact",
        label: pushSourceLabel(server, acpSid),
        title: "auto-compact failed",
        body: m.autoCompactBackendFailed,
      });
    } else {
      await sendTextChunk(cx, acpSid, compactVerdictText(m, verdict, threshold), msgId);
      pushSettled(server, {
        kind: "compact",
        label: pushSourceLabel(server, acpSid),
        title:
          verdict.kind === "notShrunk"
            ? "auto-compact left context unchanged"
            : "auto-compact completed",
        ...(verdict.kind === "notShrunk"
          ? { body: m.autoCompactNotShrunk(verdict.used.toLocaleString()) }
          : {}),
      });
    }
    log(`auto-compact: done (${verdict.kind})`);
  } catch (e) {
    warn(`auto-compact: compact failed (${e instanceof Error ? e.message : String(e)})`);
    // Push BEFORE the outcome chunk: a dead client makes the chunk itself
    // throw (the send chain rejects), and one push per settle beats a
    // push-less settle.
    pushSettled(server, {
      kind: "compact",
      label: pushSourceLabel(server, acpSid),
      title: "auto-compact failed",
      body: e instanceof Error ? e.message : String(e),
    });
    await sendTextChunk(
      cx,
      acpSid,
      messages().autoCompactFailed(e instanceof Error ? e.message : String(e)),
      msgId,
    );
    // Best-effort: never break the prompt response.
  }
}

/**
 * Arm maybeAutoCompact as a session-level background task, single-flight per
 * backend session id: an armed-but-still-running compaction swallows later
 * arms (the running one covers them). MUST be called only after the arming
 * turn's cleanup (pendingTurns delete + running:false) — runOneTurn's finally
 * guarantees that ordering. Fire-and-forget; never rejects.
 *
 * Resolves once no compaction of the session is in flight — a swallowed arm
 * with the running one, an armed one when its run settled, a below-threshold
 * check included. The in-flight flag reads as `running` on V2 for that whole
 * span, so the arming turn's idle-only follow-up (the suggestions offer)
 * chains on this promise instead of running straight after the arming.
 */
export function runAutoCompactDetached(
  server: ZcodeAcpServer,
  cx: acp.AgentContext,
  acpSid: string,
  zcodeSid: string,
): Promise<void> {
  if (server.autoCompactInFlight.has(zcodeSid)) {
    return waitForAutoCompactIdle(server, zcodeSid).then(() => undefined);
  }
  server.autoCompactInFlight.add(zcodeSid);
  return maybeAutoCompact(server, cx, acpSid, zcodeSid)
    .catch((e) => {
      warn(`auto-compact: detached run failed (${e instanceof Error ? e.message : String(e)})`);
    })
    .finally(() => server.autoCompactInFlight.delete(zcodeSid));
}

/** Worst-case compaction wall time: settle cap 300s + startup + probe gaps. */
export const AUTO_COMPACT_SETTLE_MS = 330_000;

/**
 * Bounded wait until no detached auto-compact is in flight for the session.
 * Callers MUST wait before subscribing their event listener: a subscribed
 * listener would accumulate the compaction's internal-turn stream as residue
 * and dispatch it as the waiting prompt's own output. Waiting before the
 * subscribe is residue-free by construction, so the prompt path (user
 * messages), the goal-loop driver, and sandbox continuations all use this same
 * pre-subscribe hold.
 * Resolves false on timeout (the compaction may legitimately still run).
 */
export async function waitForAutoCompactIdle(
  server: ZcodeAcpServer,
  zcodeSid: string,
  timeoutMs = AUTO_COMPACT_SETTLE_MS,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (server.autoCompactInFlight.has(zcodeSid)) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return true;
}
