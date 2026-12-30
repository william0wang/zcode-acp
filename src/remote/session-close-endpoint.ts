/**
 * Remote session close endpoint (ADR-0006), served on the bridge's loopback
 * HTTP server and byte-proxied by the hub at
 * POST /api/instances/{id}/sessions/{sessionId}/close.
 *
 * Closing RETIRES a session from remote discovery — it is not deletion. The
 * backend store, the editor's own conversation storage, and the App's
 * tasks-index are untouched; the backend's resident runtime for the session
 * is evicted (session/close) so the conversation stops without losing
 * history. Why it exists: the ACP protocol has no editor→agent "tab closed"
 * notification, so a conversation retired on the editor side stays
 * advertised by this bridge's in-memory summary forever.
 *
 * The "editor side still has it open" guard cannot be a precondition check
 * (unobservable); it is the hasActivity gate's natural re-arm instead: a
 * closed entry loses its summary, and `markSessionActive` (any prompt, any
 * load with history) recreates it — so a wrongly closed conversation
 * reappears the moment the editor touches it, while an editor-side-retired
 * one stays gone. A running turn is the one case we CAN observe and reject.
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import process from "node:process";

import {
  cancelSessionTurns,
  pausePromptRegistration,
  resolveSessionForStop,
  stopUnownedBackendTurn,
} from "../handlers/session.js";
import { clearV4ConversationState } from "../v2/queue.js";
import { recordClosedSessionIds } from "../closed-sessions.js";
import type { ZcodeAcpServer } from "../server.js";
import { log } from "../utils.js";
import { stopPollersForSession } from "../workflow/poller.js";
import type { RemoteBridgeTarget, RetireOutcome, ServeTerminateDecision } from "./bridge-target.js";

export type { RetireOutcome, ServeTerminateDecision };

function sendText(res: ServerResponse, code: number, message: string): void {
  if (res.writableEnded) return;
  res.writeHead(code, { "Content-Type": "text/plain" });
  res.end(message);
}

function sendJson(res: ServerResponse, code: number, body: Record<string, unknown>): void {
  const payload = JSON.stringify(body);
  res.writeHead(code, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

/** Grace before the bridge exits itself (hard-exit backstop). */
const SELF_EXIT_MS = 1_500;

/**
 * Force close: how long to wait for the cancelled turn(s) to settle before
 * evicting the resident runtime anyway (the eviction kills any generation
 * that ignored the stop pair). Test hook override via the setter below.
 */
export let forceSettleMs = 3_000;

/** Test hook: shrink the force-close settle bound so tests don't sleep. */
export function setForceSettleMsForTests(ms: number): void {
  forceSettleMs = ms;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const MAX_CLOSE_BODY_BYTES = 256;

/**
 * Read the optional close body without trusting Content-Type (the hub's
 * forward-and-relay proxy pipes bytes through without forwarding headers).
 * Empty body → undefined; anything malformed throws for the 400 path.
 */
async function readCloseBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_CLOSE_BODY_BYTES) throw new Error("body too large");
    chunks.push(chunk as Buffer);
  }
  if (chunks.length === 0) return undefined;
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

/**
 * Should closing a session TERMINATE this bridge? Only for remote-incubated
 * instances (ZCODE_ACP_REMOTE_ORIGIN=serve, ADR-0016): their bridge was
 * spawned for this project, so the last close ends it — a plain self-exit
 * pulling its idle exit forward. Editor-origin bridges return null and keep
 * the retire-only semantics. Pure — exported for unit tests.
 */
export function serveTerminateDecision(
  advertisedCount: number,
  env: { ZCODE_ACP_REMOTE_ORIGIN?: string } = process.env,
): ServeTerminateDecision | null {
  if ((env.ZCODE_ACP_REMOTE_ORIGIN ?? "").trim() !== "serve") return null;
  if (advertisedCount > 0) return { terminate: false };
  return { terminate: true };
}

/**
 * Advertised-session count after a close: summaries with activity plus
 * REMOTE-created empty placeholders (mirrors the /status membership rule).
 */
function advertisedSessionCount(server: ZcodeAcpServer): number {
  let count = server.remoteCreatedSessions.size;
  for (const [sid, summary] of server.sessionSummaries) {
    if (summary.hasActivity && !server.remoteCreatedSessions.has(sid)) count++;
  }
  return count;
}

/**
 * Tear this bridge down AFTER the close response flushed (the client must get
 * its 200 before the bridge dies). The self-exit goes through the orderly path:
 * signalling ourselves runs the index.ts SIGTERM handler (unregister with the
 * hub, reap the backend group) — a bare process.exit(0) left the hub serving a
 * corpse row for up to its 30s heartbeat TTL and the desktop's ladder dialing
 * the dead id until the probe pruned it (2026-10-28), and it skipped the
 * backend teardown the orderly shutdown owns. The hard exit stays as the
 * backstop for a wedged orderly path (bounded like the unregister).
 */
function terminateAfterFlush(decision: ServeTerminateDecision, res: ServerResponse): void {
  const run = () => {
    if (!decision.terminate) return;
    setTimeout(() => {
      process.kill(process.pid, "SIGTERM");
      setTimeout(() => process.exit(0), SELF_EXIT_MS).unref();
    }, SELF_EXIT_MS);
  };
  // 'finish' fires asynchronously after end(), so attaching here never misses.
  if (res.writableEnded) res.once("finish", run);
  else run();
}

/**
 * Retire a session on this bridge — the ADR-0006 close contract, shared by
 * the HTTP endpoint below and both faces' `session/close` (ADR-0039 B5):
 * cancel and settle in-flight turns (force only), retire from discovery with
 * the durable stamp on every spelling, stop the session's pollers, evict the
 * backend's resident runtime. An unknown session answers `unknown`; a running
 * one without `force` answers `running`. Nothing here is HTTP-specific.
 */
export async function retireSession(
  server: ZcodeAcpServer,
  sessionId: string,
  opts: {
    force: boolean;
    /** ACP closes resolve once, before detaching the caller's view of the alias. */
    target?: ReturnType<typeof resolveSessionForStop>;
    shouldRetire?: (target: ReturnType<typeof resolveSessionForStop>) => boolean;
  },
): Promise<RetireOutcome | { error: "unknown" | "running" | "held" }> {
  let target = opts.target ?? resolveSessionForStop(server, sessionId);
  const { zcodeSid } = target;
  // Empty remote placeholders are advertised even without a summary. A
  // local first prompt (or a prompt reopening a retired mapping) can also
  // precede its summary. A prompt alone cannot make an unknown id closable.
  if (
    !target.aliases.some(
      (sid) => server.sessionSummaries.has(sid) || server.remoteCreatedSessions.has(sid),
    ) &&
    !(target.hasBoundInput && (zcodeSid !== undefined || server.pendingSessions.has(sessionId)))
  ) {
    // The last view may close before a raw-id resume publishes its mapping.
    if (opts.force && target.hasPending && (!opts.shouldRetire || opts.shouldRetire(target))) {
      target.cancelPending();
    }
    return { error: "unknown" };
  }
  const running =
    zcodeSid !== undefined &&
    [...server.pendingTurns.values()].some((t) => t.zcodeSid === zcodeSid);
  const foreignRunning =
    zcodeSid !== undefined &&
    (server.foreignActiveTurns.has(zcodeSid) || server.notifyTurnActiveSince.has(zcodeSid));
  if (!opts.force && (running || target.hasPending)) {
    return { error: "running" };
  }
  // Pause registration until the final holder check, including for prompts
  // arriving while we wait for the stopped turn to settle.
  const release =
    opts.force && zcodeSid !== undefined && (running || foreignRunning)
      ? pausePromptRegistration(server, zcodeSid)
      : undefined;
  try {
    // An unconditional close also covers inputs submitted under this alias
    // before /resume switched it. The registration pause and the recheck
    // below cover only the backend being stopped, so withdraw those inputs
    // before yielding. A holder-dependent close must wait for its final check.
    if (release && !opts.shouldRetire) target.cancelPending();
    if (running && zcodeSid !== undefined) {
      // Stop registered turns and allow their terminal events to persist partial output.
      cancelSessionTurns(server, zcodeSid);
      log(`remote: force close cancelling in-flight turn(s) for ${zcodeSid}`);
      const deadline = Date.now() + forceSettleMs;
      while (Date.now() < deadline) {
        if (![...server.pendingTurns.values()].some((t) => t.zcodeSid === zcodeSid)) break;
        await sleep(50);
      }
    } else if (opts.force && foreignRunning && zcodeSid !== undefined) {
      // Await both stop writes before session/close evicts the unowned runtime.
      await stopUnownedBackendTurn(server, zcodeSid);
      log(`remote: force close stopping foreign turn(s) for ${zcodeSid}`);
      const deadline = Date.now() + Math.min(forceSettleMs, 500);
      while (Date.now() < deadline) {
        if (
          !server.foreignActiveTurns.has(zcodeSid) &&
          !server.notifyTurnActiveSince.has(zcodeSid)
        ) {
          break;
        }
        await sleep(50);
      }
    }
    // A resume or rebind can change the aliases while the stop settles.
    // Recheck holders and retire against the same backend we stopped.
    if (release) target = resolveSessionForStop(server, sessionId, { stoppedSid: zcodeSid });
    if (opts.shouldRetire && !opts.shouldRetire(target)) return { error: "held" };
    target.cancelPending();
  } finally {
    release?.();
  }
  // Retire from discovery AND stamp the retirement: a turn that outlives the
  // force-settle bound settles after this point, and its terminal activity
  // must not re-advertise the conversation (the desktop's vanished-then-
  // resurrected row, 2026-10-22). EVERY spelling gets the stamp (hub tombstone
  // parity): a load or close may quote the backend id while the listing showed
  // the alias, and the auto-load retirement gate checks the quoted spelling.
  const { aliases } = target;
  for (const sid of aliases) server.retireDiscovery(sid);
  // Durable half of the retirement: the in-memory stamp above dies with this
  // process (a serve-origin bridge exits on last close), and the hub-incubated
  // successor must still refuse to resurrect the conversation on a reconnect
  // ladder's auto session/load. Every spelling (aliases + backend id) is
  // recorded; genuine use (markSessionActive) clears the record again.
  recordClosedSessionIds(aliases);
  // Workflow-run progress pollers address this session's journal — stop them
  // with the teardown (best-effort, never throws) instead of letting them run
  // to the hard cap for a conversation nothing else references anymore.
  if (zcodeSid) stopPollersForSession(zcodeSid);
  // Evict the backend's resident runtime so the conversation truly stops (no
  // background turn keeps it alive); the session file stays on disk and
  // session/list / a later resume still work. Best-effort — a bridge with no
  // live backend (or a send failure) still retires discovery, which is the
  // observable contract. The liveness cache must go too, or a later resume
  // would skip the backend's session/resume RPC on a stale "still loaded".
  for (const sid of aliases) server.backendLoadedSessions.delete(sid);
  // The runtime eviction below kills any in-flight FOREIGN turn (background
  // wake / subagent_message) with no terminal event arriving — drop the
  // tracking entry or the retired conversation would keep reporting running.
  if (zcodeSid) {
    // A genuine reopen must not join the retired runtime's resume.
    const resume = server.resumeInFlight.get(zcodeSid);
    if (resume) resume.retired = true;
    server.resumeInFlight.delete(zcodeSid);
    server.foreignActiveTurns.delete(zcodeSid);
    server.notifyTurnActiveSince.delete(zcodeSid);
    server.invalidateSessionSubscription?.(zcodeSid);
    clearV4ConversationState(zcodeSid);
  }
  if (zcodeSid && server.backend && !server.backend.isDead) {
    try {
      server.backend.send("session/close", { sessionId: zcodeSid });
      log(`remote: session/close sent to backend for ${zcodeSid} (resident runtime evicted)`);
    } catch (e) {
      log(
        `remote: session/close send failed (ignored): ` +
          `${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }
  log(`remote: session ${sessionId.slice(0, 8)} closed from remote (discovery retired)`);
  return { aliases, terminate: serveTerminateDecision(advertisedSessionCount(server)) };
}

/** The `_zcode/session_closed` fan-out that follows a serve-origin retirement. */
export async function announceSessionClosed(
  server: Pick<RemoteBridgeTarget, "clients">,
  outcome: RetireOutcome,
): Promise<void> {
  if (outcome.terminate === null) return;
  // Serve-origin only: the incubated bridge's conversation was retired.
  // `_zcode/session_closed` lets attached V2 clients drop the session's tab;
  // editor-origin bridges stay silent — a remote retire
  // must never close a window the user launched themselves (ADR-0006's
  // self-heal: a touched session reappears). One copy PER session alias:
  // clients route by payload sessionId, and a client may hold the
  // conversation under a different acpSid. Awaited BEFORE the response so
  // it flushes before the terminate path's signals — racedNotify caps the
  // wait per client, so this cannot hang the close. V2 connections only: the
  // V1 face serves the official ACP surface alone and has no consumer for
  // this private name.
  await Promise.all(
    outcome.aliases.map((sid) =>
      server.clients.notifyV2("_zcode/session_closed", () => ({ sessionId: sid })),
    ),
  );
}

async function handleClose(
  target: RemoteBridgeTarget,
  req: IncomingMessage,
  res: ServerResponse,
  sessionId: string,
): Promise<void> {
  // Optional JSON body: {force: true} stops an in-flight turn before closing
  // (an explicit terminate gesture — the desktop's End session). Absent body
  // keeps the plain ADR-0006 contract.
  let body: unknown;
  try {
    body = await readCloseBody(req);
  } catch {
    sendText(res, 400, "invalid body");
    return;
  }
  const force = (body as { force?: unknown } | undefined)?.force === true;
  const outcome = await target.closeSession(sessionId, { force });
  if ("error" in outcome) {
    if (outcome.error === "unknown") sendText(res, 404, "unknown session");
    else sendText(res, 409, 'session is running — cancel the turn first (or send {"force":true})');
    return;
  }
  await announceSessionClosed(target, outcome);
  sendJson(res, 200, { ok: true, sessionIds: outcome.aliases });
  if (outcome.terminate?.terminate) terminateAfterFlush(outcome.terminate, res);
}

/**
 * Build the /sessions/{id}/close request handler for the loopback endpoint.
 * Async failures degrade to a status code, never into the event loop.
 */
export function createSessionCloseHandler(
  target: RemoteBridgeTarget,
): (req: IncomingMessage, res: ServerResponse, sessionId: string) => void {
  return (req, res, sessionId) => {
    if (req.method !== "POST") {
      sendText(res, 405, "method not allowed");
      return;
    }
    void handleClose(target, req, res, sessionId).catch(() => {
      if (res.headersSent) res.destroy();
      else sendText(res, 500, "internal error");
    });
  };
}
