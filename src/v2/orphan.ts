/**
 * Backend-owned turns on the V2 face (ADR-0039 B5 item 7).
 *
 * A turn the backend starts on its own — a finished background task's
 * notification turn, a queued prompt drained after the previous turn, a v4
 * `startNow` that preempted — has no ACP request behind it. On V1 the
 * BackgroundTaskListener forwards its text only. When a V2 connection holds
 * the session the turn runs through the SAME turn loop a prompt uses
 * (`runEventTurn`: tool cards, asks, cancel, the completion diff), so V2
 * clients see it like any other turn.
 *
 * This is not a second turn path: it is the existing loop entered at the
 * turn's `turn.started` instead of after a send. The event was delivered to
 * listeners registered at the time, so the fresh listener replays the event
 * log from that sequence before the loop runs.
 */

import { randomUUID } from "node:crypto";

import type * as acp from "@agentclientprotocol/sdk/unstable";

import { EventStreamListener, TurnMonitor } from "../backend/listener.js";
import type { ZcodeEvent } from "../backend/types.js";
import { emitSessionTurnState, reportInsertedUserMessage } from "../handlers/io.js";
import { fetchMessagesSinceAnchor, historyReadFailed, TURN_READ } from "../handlers/replay.js";
import { messages } from "../i18n.js";
import { pushSettled, pushSourceLabel } from "../push/push.js";
import { forceRefreshQuota } from "../quota/live.js";
import type { PendingTurn, ZcodeAcpServer } from "../server.js";
import type { ProjectionDiffer } from "../translators/index.js";
import { log, warn } from "../utils.js";
import { nudgeV4QueueDrain } from "./queue.js";
import { emitV2, noteV2TurnClocks, noteV2TurnEnd } from "./state.js";
import { offerPromptSuggestions } from "./tools.js";

/** The turn loop entry and the session differ (shared with the prompt path). */
import { getOrCreateDiffer, runEventTurn } from "../handlers/session.js";

/**
 * Whether a `turn.started` belongs to a compaction / model-only maintenance
 * turn that must neither be adopted as a user reply nor tracked in
 * `foreignActiveTurns` (which would let ESC kill compaction).
 *
 * Upstream's compact internal turn always carries `inputVisibility: "model-only"`
 * and NEVER carries a user `messageId` (compact.ts:64-75), whereas every real
 * user turn — including a promoted v4 queue item — carries `messageId`
 * (turn.ts:540). Distinguishing by shape ensures a queued user turn that lands
 * while `autoCompactInFlight` is transiently set (e.g. during the pre-compact
 * `session/read` check or post-lock settle) is NEVER silently dropped.
 */
export function isCompactionTurnStarted(
  server: ZcodeAcpServer,
  zcodeSid: string,
  event: ZcodeEvent,
): boolean {
  if (!server.autoCompactInFlight?.has(zcodeSid)) return false;
  const payload = (event.payload ?? {}) as {
    input?: string;
    inputSource?: string;
    inputVisibility?: string;
    messageId?: string;
  };
  if (payload.inputSource === "background_task") return false;
  if (payload.inputVisibility === "model-only") return true;
  if (typeof payload.input === "string" && /^\/compact(?:\s|$)/.test(payload.input.trim())) {
    return true;
  }
  if (typeof payload.messageId === "string" && payload.messageId.length > 0) return false;
  return true;
}

/**
 * Whether a backend-owned `turn.started` should run through the full turn
 * path: everything the hold filter of `runEventTurn` adopts, except control
 * turns and the manual /compact's internal turn (their text is not a reply).
 */
export function isAdoptableTurnStarted(
  server: ZcodeAcpServer,
  zcodeSid: string,
  event: ZcodeEvent,
): boolean {
  const payload = (event.payload ?? {}) as { executionKind?: string };
  if (payload.executionKind === "controlOnly") return false;
  if (isCompactionTurnStarted(server, zcodeSid, event)) return false;
  return true;
}

/**
 * Run one backend-owned turn (and any turn the backend chains right behind
 * it — a queue draining item after item) through the full turn path. Returns
 * when the chain ends. Best-effort: failures are logged; a backend turn that
 * fails here still ended upstream.
 */
export async function runOrphanTurn(
  server: ZcodeAcpServer,
  acpSid: string,
  zcodeSid: string,
  started: ZcodeEvent,
  buffered: ZcodeEvent[] = [],
): Promise<void> {
  const requestId = `orphan-${randomUUID()}`;
  const turn: PendingTurn = {
    zcodeSid,
    cancelled: false,
    face: "v2",
    adoptNextTurn: true,
    onTurnStarted: (info) => {
      const text = info.input ?? "";
      // The user's own queued prompt is a user message; a background task's
      // notification input is the backend's own marker — not shown.
      if (info.inputSource === "background_task") return;
      void reportInsertedUserMessage(
        server,
        acpSid,
        info.messageId ?? `uprompt_${randomUUID()}`,
        text ? [{ type: "text", text }] : [],
        text,
      ).catch((e) => warn(`orphan user_message failed: ${String(e)}`));
    },
  };
  // Registered before the first await so a concurrent turn.started for the
  // same session sees a live loop and is not adopted twice.
  server.pendingTurns.set(requestId, turn);
  // The progress lines and busy window of a compaction armed in the finally
  // reach every face through the broadcast context.
  const cx = server.clients.broadcast() as unknown as acp.AgentContext;
  // `started` just arrived from the live backend's already-subscribed event
  // stream: attach our listener synchronously before any await so subsequent
  // chunks arrive directly with zero subscribe/replay RPC round trips (which
  // timed out on saturated multi-thousand-message sessions and stranded the
  // running turn outside pendingTurns). Fall back to ensureBackend + subscribe
  // only when server.backend is absent/dead.
  let backend = server.backend && !server.backend.isDead ? server.backend : null;
  let listener: EventStreamListener | null = null;
  if (backend) {
    listener = new EventStreamListener(backend, zcodeSid);
    listener.subscribed = true;
    listener.handleEvent(started);
    for (const ev of buffered) listener.handleEvent(ev);
    backend.registerEventListener(zcodeSid, listener);
  }
  const differ = getOrCreateDiffer(server, zcodeSid);
  const startedAt = Date.now();
  let turnStartedAt = startedAt;
  let lastUsage: acp.Usage | undefined;
  let lastLlmMs: number | undefined;
  let stopReason = "end_turn";
  let enteredLoop = false;
  let errorMessage: string | undefined;
  try {
    if (!backend || !listener) {
      backend = await server.ensureBackend();
      listener = new EventStreamListener(backend, zcodeSid);
      await listener.subscribe(() => server.nextId());
      const replayed = await listener.replayFrom(started.seq, () => server.nextId());
      if (!replayed) listener.handleEvent(started);
      backend.registerEventListener(zcodeSid, listener);
    }
    const monitor = new TurnMonitor(backend, zcodeSid, () => server.nextId());
    server.markBackendLoaded(acpSid);
    server.markSessionActive(acpSid);
    log(`  [v2] adopted backend turn ${started.turnId?.slice(-8) ?? "?"} into the full turn path`);
    // The loop is registered, so the transition reads `running` on both faces.
    await emitSessionTurnState(server, acpSid, true);
    await baselineResidue(server, zcodeSid, differ, started);
    for (;;) {
      enteredLoop = true;
      const result = await runEventTurn(
        server,
        listener,
        monitor,
        differ,
        cx,
        acpSid,
        randomUUID(),
        turn,
        false,
      );
      stopReason = result.stopReason;
      lastUsage = result.usage ?? undefined;
      const metaUsage = (
        result._meta as { zcode?: { usage?: Record<string, unknown> } } | undefined
      )?.zcode?.usage;
      lastLlmMs = typeof metaUsage?.llmMs === "number" ? metaUsage.llmMs : undefined;
      // The backend chains turns back to back (a queue draining item after
      // item): the next turn.started already sits in this listener's queue.
      if (!listener.hasQueuedTurnStarted()) break;
      turn.primaryDone = false;
      turn.cancelled = false;
      turn.stopSent = false;
      delete turn.foregroundExecutionId;
      turnStartedAt = Date.now();
    }
  } catch (e) {
    errorMessage = e instanceof Error ? e.message : String(e);
    warn(
      `  [v2] backend-owned turn ${started.turnId?.slice(-8) ?? "?"} failed in the turn path: ` +
        errorMessage,
    );
    stopReason = "error";
    if (!enteredLoop && !turn.cancelled && started.turnId && backend !== null && !backend.isDead) {
      // Setup failed before entering the turn loop while the backend turn is
      // still live — hand liveness back to foreignActiveTurns so the session
      // does NOT broadcast a false idle or nudge the queue into preempting it.
      server.foreignActiveTurns.set(zcodeSid, started.turnId);
    } else if (enteredLoop) {
      // runEventTurn threw (TurnFailedError or dead reader): the turn already
      // terminated upstream. Record the error stop on the idle snapshot and
      // emit a visible error notice so V2 clients always surface why it failed.
      noteV2TurnEnd(
        server,
        acpSid,
        { stopReason: "error", error: { message: errorMessage } },
        null,
      );
      await emitV2(server, acpSid, {
        sessionUpdate: "notice",
        severity: "error",
        title: messages().turnFailed(errorMessage),
      }).catch(() => undefined);
    }
  } finally {
    if (backend && listener) backend.unregisterEventListener(zcodeSid, listener);
    server.pendingTurns.delete(requestId);
    if (!server.wasDiscoveryRetiredSince(acpSid, startedAt)) server.markSessionActive(acpSid);
    void forceRefreshQuota();
    const stillBusy =
      [...server.pendingTurns.values()].some((t) => t.zcodeSid === zcodeSid) ||
      server.foreignActiveTurns.has(zcodeSid);
    // An adopted turn has no prompt pipeline finally to record its clocks:
    // without this the idle snapshot kept the previous turn's turnMs / llmMs
    // (observed live: a 12s queued turn reporting its predecessor's 4s).
    if (!stillBusy) {
      noteV2TurnClocks(
        server,
        acpSid,
        lastUsage ? { turnMs: Date.now() - turnStartedAt, llmMs: lastLlmMs } : {},
      );
    }
    await emitSessionTurnState(server, acpSid, stillBusy);
    // Auto-compact: a backend-owned turn ends like any other — a queued
    // prompt drained after the last one, a long notification turn, a
    // `startNow` that preempted — and leaves the context just as full. Arm
    // the DETACHED compaction where runOneTurn's finally arms it: after this
    // chain's cleanup and the idle transition, on an end_turn alone — a turn
    // the user stopped goes idle and arms nothing, exactly as in runOneTurn —
    // and never on a stall-recovered end (see runOneTurn). Only when
    // nothing else took the session (that loop's own end arms the next one).
    // Until 2026-12-02 this path armed nothing, and on the V2 face most turns
    // are backend-owned: the threshold was never reached from here.
    const autoCompactDue = enteredLoop && !turn.stallRecovered && stopReason === "end_turn";
    let compaction: Promise<void> | undefined;
    if (autoCompactDue && !stillBusy) {
      try {
        const { runAutoCompactDetached } = await import("../config/auto-compact.js");
        compaction = runAutoCompactDetached(server, cx, acpSid, zcodeSid);
      } catch (e) {
        warn(`auto-compact arming failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    if (!stillBusy && enteredLoop) {
      pushSettled(server, {
        kind: "turn",
        label: pushSourceLabel(server, acpSid),
        title:
          stopReason === "error"
            ? "turn failed"
            : stopReason === "end_turn"
              ? "turn completed"
              : `turn ended (${stopReason})`,
        ...(errorMessage ? { body: errorMessage } : {}),
      });
    }
    if (!stillBusy && stopReason !== "error") {
      // Wait for any armed detached compaction (including a below-threshold
      // check) before nudging the v4 queue or offering idle suggestions: an
      // unchained nudge races autoCompactInFlight and promotes the queued turn
      // while compaction is still active. A stop-terminated backend turn
      // bypasses the tracker-phase guard — upstream publishes no phase change
      // for it, so the guard would strand the queued item (observed live
      // 2026-12-11).
      void (compaction ?? Promise.resolve())
        .then(async () => {
          await nudgeV4QueueDrain(server, zcodeSid, {
            ignoreForeground: stopReason === "cancelled",
          });
          await offerPromptSuggestions(server, acpSid);
        })
        .catch(() => undefined);
    }
  }
  log(`  [v2] backend turn chain ended (${stopReason})`);
}

/**
 * Baseline the residue a turn that skipped its completion diff left after the
 * differ's anchor (`ProjectionDiffer.residue`). Without it this turn's own
 * completion diff reads that window too and replays the stopped turn's reply
 * under its own — observed live 2026-12-11: the next prompt was queued behind
 * a running one, ESC ended that one, and the queued turn re-sent its last
 * message when it finished.
 *
 * This turn has already started, so the baseline stops before the turn's OWN
 * messages (its input message, or an assistant message parented to it — the
 * wire's `parentMessageId`): the completion diff still reads that window for
 * text that never reached the live stream. A start that names no message id
 * (a rewind replacement) cannot be told from the residue, so nothing is
 * baselined for it. A failed read leaves the residue flagged.
 */
async function baselineResidue(
  server: ZcodeAcpServer,
  zcodeSid: string,
  differ: ProjectionDiffer,
  started: ZcodeEvent,
): Promise<void> {
  if (!differ.residue) return;
  const turnMessageId = (started.payload ?? {}).messageId;
  if (typeof turnMessageId !== "string" || !turnMessageId) return;
  const messages = await fetchMessagesSinceAnchor(
    server,
    zcodeSid,
    differ.historyAnchor,
    TURN_READ,
  );
  if (historyReadFailed(messages)) return;
  const first = messages.findIndex((m) => {
    const info = m.info as { id?: string; parentMessageId?: string } | undefined;
    return info?.id === turnMessageId || info?.parentMessageId === turnMessageId;
  });
  differ.markSeen(first < 0 ? messages : messages.slice(0, first));
  differ.residue = false;
}
