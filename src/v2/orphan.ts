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
import { forceRefreshQuota } from "../quota/live.js";
import type { PendingTurn, ZcodeAcpServer } from "../server.js";
import { log, warn } from "../utils.js";
import { nudgeV4QueueDrain } from "./queue.js";
import { noteV2TurnClocks } from "./state.js";
import { offerPromptSuggestions } from "./tools.js";

/** The turn loop entry and the session differ (shared with the prompt path). */
import { getOrCreateDiffer, runEventTurn } from "../handlers/session.js";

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
  const payload = (event.payload ?? {}) as { executionKind?: string; inputSource?: string };
  if (payload.executionKind === "controlOnly") return false;
  if (payload.inputSource !== "background_task" && server.autoCompactInFlight.has(zcodeSid)) {
    return false;
  }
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
  const backend = await server.ensureBackend();
  const cx = server.clients.broadcast() as unknown as acp.AgentContext;
  const listener = new EventStreamListener(backend, zcodeSid);
  const monitor = new TurnMonitor(backend, zcodeSid, () => server.nextId());
  const differ = getOrCreateDiffer(server, zcodeSid);
  const startedAt = Date.now();
  let turnStartedAt = startedAt;
  let lastUsage: acp.Usage | undefined;
  let lastLlmMs: number | undefined;
  let stopReason = "end_turn";
  try {
    await listener.subscribe(() => server.nextId());
    const replayed = await listener.replayFrom(started.seq, () => server.nextId());
    if (!replayed) listener.handleEvent(started);
    backend.registerEventListener(zcodeSid, listener);
    server.markBackendLoaded(acpSid);
    server.markSessionActive(acpSid);
    log(`  [v2] adopted backend turn ${started.turnId?.slice(-8) ?? "?"} into the full turn path`);
    // The loop is registered, so the transition reads `running` on both faces.
    await emitSessionTurnState(server, acpSid, true);
    for (;;) {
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
    warn(
      `  [v2] backend-owned turn ${started.turnId?.slice(-8) ?? "?"} failed in the turn path: ` +
        `${e instanceof Error ? e.message : String(e)}`,
    );
    stopReason = "error";
  } finally {
    backend.unregisterEventListener(zcodeSid, listener);
    server.pendingTurns.delete(requestId);
    if (!server.wasDiscoveryRetiredSince(acpSid, startedAt)) server.markSessionActive(acpSid);
    void forceRefreshQuota();
    const stillBusy =
      [...server.pendingTurns.values()].some((t) => t.zcodeSid === zcodeSid) ||
      server.foreignActiveTurns.has(zcodeSid);
    // An adopted turn has no prompt pipeline finally to record its clocks:
    // without this the idle snapshot kept the previous turn's turnMs / llmMs
    // (observed live: a 12s queued turn reporting its predecessor's 4s).
    noteV2TurnClocks(
      server,
      acpSid,
      lastUsage ? { turnMs: Date.now() - turnStartedAt, llmMs: lastLlmMs } : {},
    );
    await emitSessionTurnState(server, acpSid, stillBusy);
    void nudgeV4QueueDrain(server, zcodeSid);
    void offerPromptSuggestions(server, acpSid).catch(() => undefined);
  }
  log(`  [v2] backend turn chain ended (${stopReason})`);
}
