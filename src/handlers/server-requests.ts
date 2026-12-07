/**
 * Handle zcode-initiated server→client requests during a turn.
 *
 * ZCode's interaction broker dispatches three request kinds, all bridged onto
 * ACP `session/requestPermission` (Zed supports it natively; elicitation is
 * not supported):
 *   - interaction/requestPermission (tool auth)       → direct option mapping
 *   - interaction/requestUserInput (ExitPlanMode)     → approve/reject options
 *   - interaction/requestUserInput (AskUserQuestion)  → per-question popups
 *     (single-select: one popup; multi-select: per-option Include/Skip)
 *
 * Reannounce dedup: ZCode reannounces unanswered requests every ~1s sharing
 * the same requestId/toolCallId. The first request forwards to the client;
 * reannounces either get the cached result (if it arrived) or just record
 * their zcode id for a later unified reply.
 *
 * Reconnect resend: a client-side request fired while a remote client was
 * offline never reaches it. Undecided waits are tracked (ActiveInteraction)
 * and re-sent to a client when its session/load / session/resume completes —
 * the re-send joins the existing first-response-wins race.
 */

import { isAbsolute } from "node:path";

import type * as acp from "@agentclientprotocol/sdk/unstable";

import type { ServerRequest, ZcodeBackend } from "../backend/client.js";
import type {
  ZcodeInteractionPermissionParams,
  ZcodeInteractionResponse,
  ZcodeInteractionUserInputParams,
} from "../backend/types.js";
import {
  acpPermissionResponseToExitPlanMode,
  acpPermissionResponseToZcode,
  buildAskUserAcpParams,
  buildAskUserElicitationForm,
  buildPlanApprovalElicitationForm,
  enrichPermissionOptions,
  exitPlanModeToAcpPermission,
  isAskUserQuestion,
  isExitPlanMode,
  isPermissionRequest,
  isSessionAlwaysTool,
  isSessionAllowPick,
  parseAskUserElicitationResponse,
  parseAskUserResponse,
  parsePlanApprovalElicitationResponse,
  splitAskUserQuestions,
  zcodePermissionToAcp,
} from "../interaction/adapter.js";
import {
  codingPlanRequestAuthFor,
  oauthProjectTokenFamilyFor,
  resolveTeamRequestContext,
  startPlanRequestAuthFor,
  storeStartPlanJwt,
} from "../config/account-provider.js";
import { readSelectedTeamContext } from "../config/team-plan-verdict.js";
import { credentialCipherOp } from "../backend/credential-store.js";
import {
  CLIENT_SIGNING_BUNDLE_FLOOR,
  desktopBundleAtLeast,
} from "../config/deferred-probe-capability.js";
import { resolveOfficialMcpAuthHeaders } from "../config/official-mcp-auth.js";
import { ProjectTokenError, resolveOAuthProjectToken } from "../config/project-token.js";
import {
  buildConfigOptions,
  publishConfigOptions,
  readTrustedSettings,
  resolveSessionMode,
} from "../config/options.js";
import { interactionTimeoutMs } from "../config/settings.js";
import { messages } from "../i18n.js";
import {
  armAskWatchdog,
  clearAskWatchdog,
  pushInteractionIfOffline,
  pushSourceLabel,
} from "../push/push.js";
import { type ClientLike } from "../remote/broadcast.js";
import { validToolName } from "../translators/tool-helpers.js";
import { clientConnectionRoot, log, warn } from "../utils.js";
import type { PendingTurn, ZcodeAcpServer } from "../server.js";
import { emitV2StateSafe } from "../v2/state.js";
import { sendSessionUpdate, sendSessionUpdatePerClient } from "./io.js";

/** A dedup entry tracking reannounced zcode ids + the cached result. */
interface DedupEntry {
  zcodeIds: Array<number | string>;
  result?: ZcodeInteractionResponse;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Re-read the authoritative session mode and push a `config_option_update`
 * with the mode item's currentValue set to it.
 *
 * Used for ExitPlanMode reconciliation: Zed's `config_state()` drops
 * `session_modes` to None whenever `session/new` returns configOptions (which
 * the bridge always sends), so subsequent `current_mode_update` notifications
 * are silently ignored — only `config_option_update` drives the dropdown.
 *
 * Always emits (no dedup) when the mode is confirmable: when the user
 * manually switched to plan via the dropdown (session/set_mode), `lastMode`
 * can lag the real mode and a dedup check would wrongly suppress the
 * post-exit update. An unconfirmed mode leaves both controls untouched.
 */
async function emitModeViaConfigOption(
  server: ZcodeAcpServer,
  cx: acp.AgentContext,
  acpSid: string,
  zcodeSid: string,
): Promise<void> {
  try {
    // One read feeds both the resolution and the options build.
    const read = await readTrustedSettings(server, zcodeSid);
    if (!read) return;
    const resolution = await resolveSessionMode(server, zcodeSid, { read });
    if (resolution.effective === undefined) return;
    const options = await buildConfigOptions(server, zcodeSid, clientConnectionRoot(cx), {
      resolution,
    });
    if (!options.some((o) => o.id === "mode")) return;
    await publishConfigOptions(server, cx, acpSid, options);
    for (const alias of server.sessionAliases(acpSid))
      server.lastMode.set(alias, resolution.effective);
  } catch (e) {
    warn(`emitModeViaConfigOption failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** Per-server reannounce dedup state (lazy-initialised). */
export function getPendingInteractions(server: ZcodeAcpServer): Map<string, DedupEntry> {
  const existing = (server as unknown as { _pendingInteractions?: Map<string, DedupEntry> })
    ._pendingInteractions;
  if (existing) return existing;
  const fresh = new Map<string, DedupEntry>();
  (server as unknown as { _pendingInteractions: Map<string, DedupEntry> })._pendingInteractions =
    fresh;
  return fresh;
}

/**
 * One in-flight client interaction request (`session/request_permission` or
 * `elicitation/create`) whose answer is still pending.
 *
 * A request fired while a remote client was offline never reaches it, and the
 * broadcast race snapshots its client list once — a client attaching mid-wait
 * is invisible to it. Tracking each wait here lets `resendPendingInteractions`
 * fire a targeted re-send at a client that just (re)connected; the re-send
 * joins this race (first response wins; losing clients' dialogs drop via
 * `$/zcode/ask_settled` — see emitAskSettled).
 */
interface ActiveInteraction {
  readonly method: string;
  readonly params: unknown;
  readonly label: string;
  readonly formSessionId?: string;
  /** Abort controller per in-flight client attempt; aborting dismisses that client's dialog. */
  readonly controllers: Set<AbortController>;
  /** Set once any attempt answered or the wait was interrupted — no further attempts join. */
  settled: boolean;
  /** In-flight attempt count; reaching zero without a winner rejects the race. */
  inFlight: number;
  firstError: unknown;
  readonly promise: Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (err: unknown) => void;
}

/** Per-server active interaction registry (lazy-initialised). */
function getActiveInteractions(server: ZcodeAcpServer): Set<ActiveInteraction> {
  const holder = server as unknown as { _activeInteractions?: Set<ActiveInteraction> };
  if (holder._activeInteractions) return holder._activeInteractions;
  const fresh = new Set<ActiveInteraction>();
  holder._activeInteractions = fresh;
  return fresh;
}

/** Create the unresolved race entry for one interaction wait. */
function createActiveInteraction(
  method: string,
  params: unknown,
  label: string,
  formSessionId?: string,
): ActiveInteraction {
  let resolve!: (value: unknown) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<unknown>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return {
    method,
    params,
    label,
    formSessionId,
    controllers: new Set(),
    settled: false,
    inFlight: 0,
    firstError: undefined,
    promise,
    resolve,
    reject,
  };
}

/** Choose one addressable session ID per form-capable connection. */
function formTargets(server: ZcodeAcpServer, sessionId: string): Map<ClientLike, string> {
  const targets = new Map<ClientLike, string>();
  for (const alias of new Set([sessionId, ...server.sessionAliases(sessionId)])) {
    for (const client of server.clients.holdersOf([alias])) {
      if (!targets.has(client) && server.clients.advertisesForm(client)) {
        targets.set(client, alias);
      }
    }
  }
  return targets;
}

/**
 * Fire one attempt of an interaction race. Initial attempts use either the
 * broadcast proxy or individual form-capable session holders. Re-sends add
 * clients that attached mid-wait. The first answer resolves the race and aborts
 * every other attempt's controller; when all in-flight attempts fail instead,
 * the race rejects with the first error (surfaces like a single-client failure)
 * — UNLESS nobody is left to answer, in which case it HOLDS.
 */
function fireInteractionAttempt(
  entry: ActiveInteraction,
  server: ZcodeAcpServer,
  send: (options: acp.SendRequestOptions) => Promise<unknown>,
): void {
  const ctrl = new AbortController();
  entry.controllers.add(ctrl);
  entry.inFlight++;
  // send() may throw synchronously (broken/just-closed connection); funnel
  // that into the rejection path — the reconnect re-send calls this from a
  // timer callback, where a sync throw would crash the bridge.
  let attempt: Promise<unknown>;
  try {
    attempt = send({ cancellationSignal: ctrl.signal });
  } catch (err) {
    attempt = Promise.reject(err);
  }
  attempt.then(
    (value) => {
      entry.inFlight--;
      entry.controllers.delete(ctrl);
      if (entry.settled) return;
      entry.settled = true;
      for (const other of entry.controllers) other.abort();
      entry.controllers.clear();
      entry.resolve(value);
    },
    (err) => {
      entry.inFlight--;
      entry.controllers.delete(ctrl);
      if (entry.firstError === undefined) entry.firstError = err;
      if (!entry.settled && entry.inFlight === 0) {
        // Hold whenever NO client can answer, regardless of WHY the attempts
        // died: the ask may have been fired at zero clients (typed
        // NoClientsError), or at a phone whose socket then died with the ask
        // in flight (ordinary connection error — observed 2026-10-13 as the
        // sandbox ask "expiring" into an auto-decline while the phone slept).
        // The push config only decides whether a notification goes out
        // (armAskWatchdog + the zero-clients observer), never the ask's
        // lifetime; the escapes stay the answer, the turn cancel, and an
        // explicit timeoutMs (requestWithTimeout's cleanup still deregisters
        // the entry if one of those wins).
        if (
          entry.formSessionId
            ? formTargets(server, entry.formSessionId).size === 0
            : server.clients.size === 0
        ) {
          log(`  ⏸ ${entry.label} unanswered with no eligible clients — holding for reconnect`);
          return;
        }
        entry.settled = true;
        entry.reject(entry.firstError);
      }
    },
  );
}

/**
 * Delay before a reconnect re-send fires. The resend is triggered by the
 * client's session/load / session/resume completing; the pause lets that
 * response plus the replay updates land first, so the popup renders on a
 * settled session view instead of racing the replay (clients commonly reset
 * dialog state when a load starts).
 */
const RESEND_DELAY_MS = 300;

/**
 * Re-send this session's still-undecided interaction requests to a client that
 * just (re)connected, so an agent question that fired while the client was
 * offline becomes answerable there. Fire-and-forget, best-effort: each re-send
 * joins the existing first-response-wins race; if another client answers first,
 * the re-send is cancelled and the reconnected client's dialog (if any) drops.
 */
export function resendPendingInteractions(
  server: ZcodeAcpServer,
  client: ClientLike,
  acpSid: string,
): void {
  const active = getActiveInteractions(server);
  if (active.size === 0) return;
  for (const entry of [...active]) {
    if (entry.settled) continue;
    const sid = (entry.params as { sessionId?: string }).sessionId;
    if (entry.formSessionId) {
      if (!server.sessionAliases(entry.formSessionId).includes(acpSid)) continue;
      if (!server.clients.advertisesForm(client)) continue;
    } else if (sid !== acpSid) continue;
    log(`  ⟳ ${entry.label} still unanswered, re-sending to reconnected client (sid=${acpSid})`);
    const timer = setTimeout(() => {
      if (entry.settled) return;
      if (
        entry.formSessionId &&
        !server.clients
          .holdersOf([acpSid])
          .some((holder) => clientConnectionRoot(holder) === clientConnectionRoot(client))
      )
        return;
      const params = entry.formSessionId
        ? { ...(entry.params as object), sessionId: acpSid }
        : entry.params;
      fireInteractionAttempt(entry, server, (options) =>
        client.request(entry.method, params, options),
      );
    }, RESEND_DELAY_MS);
    timer.unref?.();
  }
}

/**
 * Drain and handle pending zcode server→client requests for THIS session only.
 * Returns true if any were handled (used by the turn loop to refresh the
 * no-progress timer).
 *
 * The backend's `serverRequests` queue is shared across all sessions (a single
 * subprocess serves them all). Without filtering, session A's turn loop could
 * pop session B's permission request and forward it to A's client — the popup
 * lands in the wrong session. When `turn` is available we filter by
 * `params.sessionId` so each turn loop only consumes its own requests; others
 * are re-queued for their owner. Without `turn` (tests / non-turn callers) we
 * process everything (legacy behaviour).
 */
export async function handleServerRequests(
  server: ZcodeAcpServer,
  backend: ZcodeBackend,
  cx: acp.AgentContext,
  acpSid: string,
  turn?: PendingTurn,
  noteCanonicalToolName?: (callId: string, name: string) => void,
): Promise<boolean> {
  const pending = getPendingInteractions(server);
  let handled = false;
  const mySid = turn?.zcodeSid;

  for (;;) {
    // Turn cancelled: drain + decline this session's requests directly instead
    // of forwarding each to the editor (which races a 100ms cancel-poll). The
    // backend can keep re-emitting permission/elicitation requests after a stop
    // while it finalises; forwarding them creates a tight
    // forward→cancel-abort→decline→re-emit loop that starves the event loop
    // and freezes the UI (observed ~2/s sustained, accelerating until hang).
    // Declining inline breaks the cycle: the backend gets an immediate answer
    // per request and stops re-emitting once its stop finalisation completes.
    // Non-busy errors and multi-attempt transient retries are unaffected —
    // those exit the turn loop before re-entering here.
    if (mySid !== undefined && turn?.cancelled) {
      let declined = false;
      const drained = backend.pollServerRequests();
      for (const req of drained) {
        const sid = (req.params as { sessionId?: string }).sessionId;
        if (sid === undefined || sid === mySid) {
          // The captcha-session request must keep its result shape even when
          // cancelled, or the backend's response validation rejects it.
          sendZcodeReply(
            backend,
            req.id,
            isProviderRuntimeHeadersRequest(req.method)
              ? { headersApplied: false, errorMessage: "turn cancelled" }
              : { action: "decline", reason: "turn cancelled" },
          );
          declined = true;
        } else {
          backend.requeueServerRequests([req]); // not ours — leave for owner
        }
      }
      return handled || declined;
    }
    const all = backend.pollServerRequests();
    if (all.length === 0) return handled;
    // Without a session filter (no turn), process everything — legacy path.
    if (mySid === undefined) {
      for (const req of all) {
        handled = true;
        await handleOne(server, backend, cx, acpSid, req, pending, turn, noteCanonicalToolName);
      }
      continue;
    }
    // Pick the first request belonging to this session; put the rest back.
    // Requests without a sessionId field are unrouteable — claim them here
    // so they don't sit in the queue forever.
    let mine: ServerRequest | undefined;
    const others: ServerRequest[] = [];
    for (const r of all) {
      const sid = (r.params as { sessionId?: string }).sessionId;
      if (!mine && (sid === undefined || sid === mySid)) {
        mine = r;
      } else {
        others.push(r);
      }
    }
    // Re-queue the ones that don't belong to this session (prepend to preserve order).
    if (others.length > 0) backend.requeueServerRequests(others);
    if (!mine) return handled;
    handled = true;
    await handleOne(server, backend, cx, acpSid, mine, pending, turn, noteCanonicalToolName);
  }
}

async function handleOne(
  server: ZcodeAcpServer,
  backend: ZcodeBackend,
  cx: acp.AgentContext,
  acpSid: string,
  req: ServerRequest,
  pending: Map<string, DedupEntry>,
  turn?: PendingTurn,
  noteCanonicalToolName?: (callId: string, name: string) => void,
): Promise<void> {
  const method = req.method;
  const zcodeReqId = req.id;
  const params = req.params as
    ZcodeInteractionPermissionParams | ZcodeInteractionUserInputParams | Record<string, unknown>;

  const ask = isAskUserQuestion(method, params);
  const perm = isPermissionRequest(method);
  const epm = isExitPlanMode(params);

  if (isProviderRuntimeHeadersRequest(method)) {
    answerProviderRuntimeHeaders(backend, zcodeReqId, method, params as Record<string, unknown>);
    return;
  }

  if (isOfficialMcpAuthHeadersRequest(method)) {
    answerOfficialMcpAuthHeaders(backend, zcodeReqId, method, params as Record<string, unknown>);
    return;
  }

  if (method === "interaction/requestCredentialCipher") {
    // The CLI delegates credential encrypt/decrypt to its host when the store
    // is v2 (OS keyring, unreadable without the keyring key) — serve both ops
    // via the same @napi-rs/keyring entry the CLI's own keyStore uses. The CLI
    // correlates replies by requestId over a strict zod schema
    // ({requestId, result:{ok,…}}) and treats anything else as an invalid
    // payload, so the reply MUST echo the requestId and nest the outcome.
    const op = (params as { requestId?: unknown; operation?: unknown; value?: unknown }) ?? {};
    const requestId = typeof op.requestId === "string" ? op.requestId : "";
    if (!requestId) {
      warn("  ⚠ credential cipher: ask without requestId — declining");
      sendZcodeError(backend, zcodeReqId, "credential cipher request missing requestId");
      return;
    }
    const out = credentialCipherOp(String(op.operation ?? ""), String(op.value ?? ""));
    if (out !== null) {
      log("  credential cipher: served a " + String(op.operation ?? "?") + " op");
      sendZcodeReply(backend, zcodeReqId, { requestId, result: { ok: true, value: out } });
    } else {
      warn("  ⚠ credential cipher: no OS-keyring key — declining");
      sendZcodeReply(backend, zcodeReqId, {
        requestId,
        result: {
          ok: false,
          error: {
            code: "CREDENTIAL_SECURE_STORAGE_UNAVAILABLE",
            message: "System credential storage is unavailable on the bridge host",
          },
        },
      });
    }
    return;
  }

  if (!perm && !(isUserInputRequestUnchecked(method) && (epm || ask))) {
    warn(`  ⚠ unhandled server→client request: ${method} (id=${zcodeReqId})`);
    sendZcodeError(backend, zcodeReqId, `bridge unsupported: ${method}`);
    return;
  }

  // Reannounce dedup.
  const dedupKey =
    (params as { requestId?: string; toolCallId?: string }).requestId ??
    (params as { toolCallId?: string }).toolCallId ??
    null;
  if (dedupKey && pending.has(dedupKey)) {
    const entry = pending.get(dedupKey)!;
    if (entry.result !== undefined) {
      // Result already cached (client responded earlier): reply directly with
      // {id, result} so zcode resolves the reannounced request. Must NOT use
      // notify() (that writes {method, params}, not a valid response).
      backend.sendReply(zcodeReqId, entry.result);
      log(`  ⟳ reannounce, returning cached result (zcode_id=${zcodeReqId})`);
    } else {
      entry.zcodeIds.push(zcodeReqId);
      log(`  ⟳ reannounce, recording zcode_id=${zcodeReqId} (no re-prompt)`);
    }
    return;
  }
  if (dedupKey) pending.set(dedupKey, { zcodeIds: [zcodeReqId] });

  // Settle-once: whatever happens during the forward, zcode must get exactly
  // one reply and the dedup entry must resolve. An unanswered request makes
  // the backend reannounce forever, and every reannounce refreshes the turn
  // loop's no-progress timer — the 120s timeout never fires and the turn
  // hangs. Any throw degrades to decline instead of propagating.
  let zcodeResp: ZcodeInteractionResponse;
  try {
    if (ask) {
      zcodeResp = await handleAskUserQuestion(
        server,
        cx,
        acpSid,
        params as ZcodeInteractionUserInputParams,
        turn,
      );
    } else {
      zcodeResp = await handleSinglePermission(
        server,
        cx,
        acpSid,
        params,
        epm,
        perm,
        turn,
        noteCanonicalToolName,
      );
    }
  } catch (e) {
    warn(`  ⚠ interaction forward threw, declining: ${e instanceof Error ? e.message : String(e)}`);
    zcodeResp = { action: "decline", reason: "bridge error during forward" };
  }

  // Reply to the first zcode id + all reannounced ones, and cache for late reannounces.
  sendInteractionReply(backend, pending, dedupKey, zcodeReqId, zcodeResp);

  // ExitPlanMode approval switches the session mode (plan → build/etc.), but
  // the backend applies it asynchronously — an immediate session/read still
  // sees the pre-exit mode. Probe once after a delay to read the real post-exit
  // mode, then push it via config_option_update: Zed's config_state() drops
  // session_modes to None when session/new returns configOptions, so
  // current_mode_update is silently ignored — only config_option_update drives
  // the mode dropdown's selection.
  if (epm && (zcodeResp as { action?: string }).action === "accept") {
    const zcodeSid = server.resolveSid(acpSid);
    if (zcodeSid) {
      void sleep(1000).then(() =>
        emitModeViaConfigOption(server, cx, acpSid, zcodeSid).catch(() => {}),
      );
    }
  }
}

// ---------- orphaned-ask sweep (workflow background interactions) ----------

/**
 * Claim interaction requests no turn loop will ever poll.
 *
 * `handleServerRequests` runs ONLY inside a session's turn loop and claims
 * only that turn's session (everything else is requeued) — an ask from any
 * OTHER session, above all a background workflow run's execution, used to sit
 * in the arrival queue forever: never forwarded, never pushed, until the
 * backend's ask timeout killed the run (observed 2026-09-30: app-launched
 * runs died on an unanswered CreateWorkflow permission with no notification
 * at all — the "errored" rows in the run list).
 *
 * Armed on a 2s interval in the server constructor. Per queued request:
 *   - owned by a running turn (or sid-less while any turn runs — a turn
 *     claims sid-less asks) → requeued untouched, the turn keeps its claim;
 *   - session maps to an ACP alias → forwarded through the full ask path
 *     (client popup + offline hold + watchdog push) under ITS acpSid;
 *   - unmappable — an internal run session no client can ever answer:
 *     the workflow-graph tools auto-allow (launch consent covers building
 *     the run's own graph; there is no human channel to ask), anything
 *     else is declined fast with an offline push, so the run fails LOUD
 *     instead of hanging silently.
 */
export async function sweepOrphanedServerRequests(server: ZcodeAcpServer): Promise<void> {
  const backend = server.backend;
  if (!backend || backend.isDead) return;
  const all = backend.pollServerRequests();
  if (all.length === 0) return;
  // Phase 1 — SYNCHRONOUS classification. Turn-owned requests go back BEFORE
  // any await: a forwarded ask can hold for as long as nobody answers (§6
  // offline hold), and an owned request stranded in a local array through
  // that window would vanish from its turn loop's view — past the dedup
  // entry's lifetime a requeued reannounce then re-prompts an already
  // answered ask. Orphans are dispatched INDEPENDENTLY (not sequentially)
  // for the same reason: one held ask must not queue every later orphan.
  const owned: ServerRequest[] = [];
  const orphans: ServerRequest[] = [];
  for (const req of all) {
    const sid = ((req.params ?? {}) as Record<string, unknown>)["sessionId"];
    if (turnOwnsSession(server, sid)) owned.push(req);
    else orphans.push(req);
  }
  if (owned.length > 0) backend.requeueServerRequests(owned);
  // Phase 2 — settle the orphans; awaiting the sweep (tests) sees them all.
  await Promise.all(orphans.map((req) => settleOrphan(server, backend, req)));
}

/** One ownerless request: forward, auto-allow, or decline — never re-queued. */
async function settleOrphan(
  server: ZcodeAcpServer,
  backend: ZcodeBackend,
  req: ServerRequest,
): Promise<void> {
  const params = (req.params ?? {}) as Record<string, unknown>;
  const sid = params["sessionId"];
  try {
    const acpSid = typeof sid === "string" ? server.resolveAcpSid(sid) : undefined;
    if (acpSid) {
      log(`  ⟳ orphaned ${req.method}: forwarding under acp sid ${acpSid}`);
      await handleOne(
        server,
        backend,
        server.clients.broadcast(),
        acpSid,
        req,
        getPendingInteractions(server),
      );
      return;
    }
    if (isProviderRuntimeHeadersRequest(req.method)) {
      answerProviderRuntimeHeaders(backend, req.id, req.method, params);
      return;
    }
    if (isOfficialMcpAuthHeadersRequest(req.method)) {
      answerOfficialMcpAuthHeaders(backend, req.id, req.method, params);
      return;
    }
    if (req.method === "interaction/requestCredentialCipher") {
      // Arrival-time path (no active turn loop): the CLI asks mid-boot for its
      // credential ops — serve the same way (requestId-correlated reply), no
      // session needed.
      const op = (params as { requestId?: unknown; operation?: unknown; value?: unknown }) ?? {};
      const requestId = typeof op.requestId === "string" ? op.requestId : "";
      if (!requestId) {
        warn("  ⚠ credential cipher (arrival): ask without requestId — declining");
        sendZcodeError(backend, req.id, "credential cipher request missing requestId");
        return;
      }
      const out = credentialCipherOp(String(op.operation ?? ""), String(op.value ?? ""));
      if (out !== null) {
        log("  credential cipher (arrival): served a " + String(op.operation ?? "?") + " op");
        sendZcodeReply(backend, req.id, { requestId, result: { ok: true, value: out } });
      } else {
        warn("  ⚠ credential cipher (arrival): no OS-keyring key — declining");
        sendZcodeReply(backend, req.id, {
          requestId,
          result: {
            ok: false,
            error: {
              code: "CREDENTIAL_SECURE_STORAGE_UNAVAILABLE",
              message: "System credential storage is unavailable on the bridge host",
            },
          },
        });
      }
      return;
    }
    if (isPermissionRequest(req.method) && isSessionAlwaysTool(`${params["toolName"] ?? ""}`)) {
      log(`  ⟳ orphaned ${params["toolName"]} ask (internal run session): auto-allow`);
      backend.sendReply(req.id, { decision: "allow", reason: "Approved for this session" });
      return;
    }
    warn(`  ⚠ orphaned ${req.method} with no answerable session — declining with offline push`);
    pushInteractionIfOffline(server, req.method, params);
    backend.sendReply(req.id, { action: "decline", reason: "no client session to ask" });
  } catch (e) {
    // The turn loop wraps handleOne the same way — the sweep must never
    // throw into the interval callback.
    warn(`orphaned ${req.method} sweep threw: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * Whether a running turn owns this ask: its own session, or (matching the
 * turn loop's claim rule) any turn at all when the ask carries no sessionId.
 */
function turnOwnsSession(server: ZcodeAcpServer, sid: unknown): boolean {
  if (server.pendingTurns.size === 0) return false;
  if (sid === undefined) return true;
  if (typeof sid !== "string") return false;
  for (const turn of server.pendingTurns.values()) {
    if (turn.zcodeSid === sid) return true;
  }
  return false;
}

/** Single requestPermission (tool auth / ExitPlanMode). */
async function handleSinglePermission(
  server: ZcodeAcpServer,
  cx: acp.AgentContext,
  acpSid: string,
  params:
    ZcodeInteractionPermissionParams | ZcodeInteractionUserInputParams | Record<string, unknown>,
  epm: boolean,
  perm: boolean,
  turn?: PendingTurn,
  noteCanonicalToolName?: (callId: string, name: string) => void,
): Promise<ZcodeInteractionResponse> {
  const p = params as ZcodeInteractionPermissionParams & ZcodeInteractionUserInputParams;
  const requestedToolName = validToolName(p.toolName);
  // Session-scoped auto-allow for the workflow approval tools (the bridge
  // mirror of upstream's grantSessionPermission — the v3 wire cannot carry
  // the backend's own session tier): an ask for a tool this session already
  // granted answers here, before any card or client popup.
  if (perm && !epm) {
    const grantedTool = requestedToolName ?? "";
    const grantSid = server.resolveSid(acpSid);
    if (grantedTool && grantSid && server.sessionAutoAllows.get(grantSid)?.has(grantedTool)) {
      log(`  ⟳ ${grantedTool} auto-allowed (session grant)`);
      return { decision: "allow", reason: "Approved for this session" };
    }
  }
  // Re-offer the "always allow in this session" tier the v3 projection
  // cropped (workflow tools only — enrichPermissionOptions is a no-op
  // otherwise), so the response mapping below sees the injected option.
  const permParams = perm
    ? enrichPermissionOptions(p as ZcodeInteractionPermissionParams)
    : (p as ZcodeInteractionPermissionParams);
  // Emit a tool_call first so Zed renders the popup (it requires the toolCallId
  // to have been emitted before request_permission).
  const toolCallId = p.toolCallId ?? "";
  const rawInput = p.input;
  const m = messages();
  const tcTitle = epm
    ? m.popupTitleExitPlan
    : perm
      ? m.popupTitleToolPermission(requestedToolName ?? "?")
      : m.popupTitleInteraction;
  const tcKind = epm ? "switch_mode" : "other";
  const toolName = epm ? "ExitPlanMode" : requestedToolName;
  if (perm && !epm && toolCallId && toolName) {
    noteCanonicalToolName?.(toolCallId, toolName);
  }
  const tcUpdate: acp.SessionUpdate = {
    sessionUpdate: "tool_call",
    toolCallId,
    ...(toolName ? { name: toolName } : {}),
    title: tcTitle,
    kind: tcKind,
    status: "pending",
    rawInput,
    ...(toolName ? { _meta: { claudeCode: { toolName } } } : {}),
  };
  let epmPlanMarkdown: { content: string; path?: string } | null = null;
  if (epm && rawInput && typeof rawInput === "object") {
    const inputObj = rawInput as { plan?: unknown; planFilePath?: unknown };
    const planText = typeof inputObj.plan === "string" ? inputObj.plan : "";
    if (planText) {
      tcUpdate.content = [{ type: "content", content: { type: "text", text: planText } }];
      const planPath =
        typeof inputObj.planFilePath === "string" && isAbsolute(inputObj.planFilePath)
          ? inputObj.planFilePath
          : undefined;
      epmPlanMarkdown = { content: planText, ...(planPath ? { path: planPath } : {}) };
    }
  }
  await sendSessionUpdate(cx, acpSid, tcUpdate);
  if (epmPlanMarkdown) {
    const md = epmPlanMarkdown;
    await sendSessionUpdatePerClient(server, cx, acpSid, (client) =>
      server.clients.advertisesPlan(client)
        ? ({
            sessionUpdate: "plan_update",
            plan: {
              type: "markdown",
              planId: "plan-mode",
              content: md.content,
              ...(md.path ? { path: md.path } : {}),
            },
          } as acp.SessionUpdate)
        : null,
    );
  }

  // ExitPlanMode routing splits by client KIND, not by form capability:
  //   - martty gets an elicitation FORM: its request_permission overlay draws
  //     only the title — a one-line popup can never show a plan, while the
  //     form renders the plan markdown in a scrollable detail pane.
  //   - Every other client (Zed, remote apps) keeps session/request_permission:
  //     editors render toolCall.content as full markdown (Zed: MarkdownElement,
  //     code blocks and links included), while elicitation form descriptions
  //     are plain Labels there (verified against Zed v1.19.2 sources) — the
  //     form would DOWNGRADE the plan display. Zed ≥1.12 declares
  //     elicitation.form, so a capability gate cannot tell the two apart;
  //     only martty actually needs the form.
  // Both converge on the same zcode accept/decline response shape, and the
  // form path still falls back to request_permission if the form channel
  // fails (see handlePlanApprovalViaElicitation).
  if (epm && server.hasMarttyClient()) {
    const elicited = await handlePlanApprovalViaElicitation(
      server,
      cx,
      acpSid,
      p as ZcodeInteractionUserInputParams,
      turn,
    );
    // null = the form channel failed (capability flags are OR-merged across
    // clients at initialize and survive detach, so the flag can outlive the
    // form-capable client). Fall through to request_permission below — every
    // client can answer that popup — instead of silently declining the plan.
    if (elicited !== null) return elicited;
  }
  const acpParams = perm
    ? zcodePermissionToAcp(permParams, acpSid)!
    : exitPlanModeToAcpPermission(p as ZcodeInteractionUserInputParams, acpSid);

  const acpReqId = server.nextId();
  log(
    `  ⟳ ${toolName || "permission"}, forwarding session/request_permission (acp_id=${acpReqId})`,
  );
  const acpResp = await requestWithTimeout(
    server,
    cx,
    "session/request_permission",
    acpParams,
    "request_permission",
    undefined,
    turn,
  );
  if (acpResp === INTERRUPTED) {
    return onInteractionInterrupted(cx, acpSid, toolCallId, turn);
  }
  if (acpResp === null) {
    return { action: "decline", reason: "declined or cancelled" };
  }
  // The injected session-always pick (bridge-side tier, adapter.ts): record
  // the grant so the NEXT ask for this tool in this session auto-allows.
  if (perm && isSessionAllowPick(acpResp)) {
    const grantedTool = requestedToolName ?? "";
    const grantSid = server.resolveSid(acpSid);
    if (grantedTool && grantSid) {
      const set = server.sessionAutoAllows.get(grantSid) ?? new Set<string>();
      set.add(grantedTool);
      server.sessionAutoAllows.set(grantSid, set);
      log(`  ⟳ ${grantedTool} granted for session (auto-allow armed)`);
    }
  }
  return perm
    ? acpPermissionResponseToZcode(acpResp, permParams.options)
    : acpPermissionResponseToExitPlanMode(acpResp);
}

/**
 * AskUserQuestion: sequential per-question, multi-select per-option.
 *
 * Single-select: one popup per question; Skip/cancel → overall decline.
 * Multi-select: one Include/Skip popup per option; Include picks comma-joined.
 */
export async function handleAskUserQuestion(
  server: ZcodeAcpServer,
  cx: acp.AgentContext,
  acpSid: string,
  params: ZcodeInteractionUserInputParams,
  turn?: PendingTurn,
): Promise<ZcodeInteractionResponse> {
  const qs = splitAskUserQuestions(params);
  if (qs === null) {
    warn("  ⚠ AskUserQuestion: no valid questions, declining");
    return { action: "decline", reason: "no valid questions" };
  }
  const toolCallId = params.toolCallId ?? "";
  const rawInput = params.input;

  // Preferred path: form-based elicitation renders all questions in one form.
  if (formTargets(server, acpSid).size > 0) {
    return handleAskUserViaElicitation(server, cx, acpSid, params, toolCallId, rawInput, turn);
  }

  // Fallback path: per-question request_permission popups.
  const answers: Record<string, string> = {};

  for (let idx = 0; idx < qs.length; idx++) {
    const q = qs[idx]!;
    if (!q.multiSelect) {
      // Single-select: one popup.
      const acpParams = buildAskUserAcpParams(params, acpSid, q.options, q.question);
      acpParams.toolCall.toolCallId = `${toolCallId}_${idx}`;
      await emitAskToolCall(cx, acpSid, acpParams.toolCall, q.question);
      const resp = await askOnce(server, cx, acpParams, idx + 1, qs.length, q.question, turn);
      if (turn?.cancelled) {
        warn(`  ⚠ AskUserQuestion [${idx + 1}] aborted (turn cancelled), declining`);
        return { action: "decline", reason: "turn cancelled" };
      }
      const selected = parseAskUserResponse(resp);
      if (selected === null) {
        warn(`  ⚠ AskUserQuestion [${idx + 1}] skip/cancel, declining`);
        return { action: "decline", reason: "skipped or cancelled" };
      }
      answers[q.question] = selected;
      log(`  ✓ AskUserQuestion [${idx + 1}] answer: ${selected}`);
    } else {
      // Multi-select: per-option yes/no. options is [opt0_yes, opt0_no, opt1_yes, opt1_no, ...].
      const pairs: Array<{ label: string; pair: typeof q.options }> = [];
      for (let i = 0; i < q.options.length; i += 2) {
        const yesOpt = q.options[i];
        const noOpt = q.options[i + 1];
        if (!yesOpt || !noOpt) continue;
        pairs.push({ label: yesOpt.optionId.replace(/:yes$/, ""), pair: [yesOpt, noOpt] });
      }
      const picked: string[] = [];
      for (let sub = 0; sub < pairs.length; sub++) {
        const { label, pair } = pairs[sub]!;
        const promptText = `${q.question}\n— include "${label}"?`;
        const acpParams = buildAskUserAcpParams(params, acpSid, pair, promptText);
        acpParams.toolCall.toolCallId = `${toolCallId}_${idx}_${sub}`;
        await emitAskToolCall(cx, acpSid, acpParams.toolCall, promptText);
        const resp = await askOnce(server, cx, acpParams, idx + 1, qs.length, label, turn);
        // Abort the whole multi-select if the turn was cancelled (user sent a
        // new prompt) or the popup returned nothing — otherwise the remaining
        // options keep popping up and block the new task. Mirrors the
        // single-select path's null → decline behaviour.
        if (turn?.cancelled || resp === null) {
          warn(`  ⚠ AskUserQuestion [${idx + 1}] multi aborted (cancel/interrupt), declining`);
          return { action: "decline", reason: "cancelled or interrupted" };
        }
        if (parseAskUserResponse(resp) === "yes") {
          picked.push(label);
          log(`  ✓ AskUserQuestion [${idx + 1}] multi picked: ${label}`);
        } else {
          log(`  · AskUserQuestion [${idx + 1}] multi skipped: ${label}`);
        }
      }
      answers[q.question] = picked.join(", ");
      log(`  ✓ AskUserQuestion [${idx + 1}] multi answer: ${answers[q.question] || "(none)"}`);
    }
  }
  log(`  ✓ AskUserQuestion all answered (${Object.keys(answers).length}), replying`);
  return { action: "accept", content: { answers } };
}

/**
 * AskUserQuestion via elicitation form — one form for all questions.
 *
 * When the client supports form-based elicitation, render a single form with
 * one field per question instead of N sequential popups. Falls back to
 * `decline` on any failure so the caller can degrade gracefully.
 */
async function handleAskUserViaElicitation(
  server: ZcodeAcpServer,
  cx: acp.AgentContext,
  acpSid: string,
  params: ZcodeInteractionUserInputParams,
  toolCallId: string,
  rawInput: unknown,
  turn?: PendingTurn,
): Promise<ZcodeInteractionResponse> {
  const tracedMcpCall = Boolean(
    params.schema?.interaction === "mcp_elicitation" &&
    toolCallId &&
    toolCallId !== params.requestId,
  );
  // The live tool's card may still be queued or absent from a reconnecting client's replay.
  const formToolCallId = tracedMcpCall ? undefined : toolCallId || undefined;
  if (!tracedMcpCall) {
    const card: acp.SessionUpdate = {
      sessionUpdate: "tool_call",
      toolCallId,
      name: validToolName(params.toolName) ?? "AskUserQuestion",
      title: messages().askQuestionsTitle,
      kind: "other",
      status: "pending",
      rawInput,
      // Legacy clients key the question card on this exact value, MCP questions included.
      _meta: { claudeCode: { toolName: "AskUserQuestion" } },
    };
    await Promise.all(server.sessionAliases(acpSid).map((sid) => sendSessionUpdate(cx, sid, card)));
  }
  const formParams = buildAskUserElicitationForm(params, acpSid, formToolCallId);
  log(
    `  ⟳ AskUserQuestion forwarding elicitation/create (form, ${Object.keys(formParams.requestedSchema.properties).length} fields)`,
  );
  const acpResp = await requestWithTimeout(
    server,
    cx,
    "elicitation/create",
    formParams,
    "elicitation/create",
    undefined,
    turn,
    acpSid,
  );
  if (acpResp === INTERRUPTED) {
    const announcedCardId = tracedMcpCall
      ? server.dispatchedToolCalls.get(toolCallId)
      : formToolCallId;
    return onInteractionInterrupted(cx, acpSid, announcedCardId ?? "", turn);
  }
  if (acpResp === null) {
    return { action: "decline", reason: "elicitation failed" };
  }
  const answers = parseAskUserElicitationResponse(acpResp, params);
  if (answers === null) {
    warn("  ⚠ AskUserQuestion elicitation declined/cancelled");
    return { action: "decline", reason: "declined or cancelled" };
  }
  log(`  ✓ AskUserQuestion elicitation answered (${Object.keys(answers).length})`);
  return { action: "accept", content: { answers } };
}

/**
 * ExitPlanMode via elicitation form — the plan-review surface for
 * form-capable clients. The form's field description carries the complete
 * plan markdown (martty renders it scrollable in a detail pane); the decision
 * is a required approve/reject enum. Cancelled/declined forms map to decline.
 * Returns null when the form channel itself failed (timeout, or no client that
 * can answer elicitation any more) so the caller can fall back to
 * request_permission.
 */
async function handlePlanApprovalViaElicitation(
  server: ZcodeAcpServer,
  cx: acp.AgentContext,
  acpSid: string,
  params: ZcodeInteractionUserInputParams,
  turn?: PendingTurn,
): Promise<ZcodeInteractionResponse | null> {
  const toolCallId = params.toolCallId ?? "";
  const formParams = buildPlanApprovalElicitationForm(params, acpSid, toolCallId || undefined);
  log("  ⟳ ExitPlanMode forwarding elicitation/create (form, plan review)");
  const acpResp = await requestWithTimeout(
    server,
    cx,
    "elicitation/create",
    formParams,
    "plan approval (elicitation)",
    undefined,
    turn,
  );
  if (acpResp === INTERRUPTED) {
    return onInteractionInterrupted(cx, acpSid, toolCallId, turn);
  }
  if (acpResp === null) {
    warn("plan approval elicitation got no form response; falling back to request_permission");
    return null;
  }
  const resp = parsePlanApprovalElicitationResponse(acpResp);
  log(`  ✓ plan approval: ${resp.action}`);
  return resp;
}

/** Emit the prerequisite tool_call for an AskUserQuestion popup. */
async function emitAskToolCall(
  cx: acp.AgentContext,
  acpSid: string,
  toolCall: ReturnType<typeof buildAskUserAcpParams>["toolCall"],
  qText: string,
): Promise<void> {
  await sendSessionUpdate(cx, acpSid, {
    sessionUpdate: "tool_call",
    ...toolCall,
    title: qText,
    kind: "other",
    status: "pending",
    // Legacy clients key the question card on this exact value, MCP questions included.
    _meta: { claudeCode: { toolName: "AskUserQuestion" } },
    content: [{ type: "content", content: { type: "text", text: qText } }],
  });
}

/**
 * One candidate row for the `/resume` session picker.
 */
export interface SessionPickItem {
  /** Backend (zcode) session id — the value returned on selection. */
  sessionId: string;
  /** Human label (title + date) shown in the dropdown / popup. */
  label: string;
}

/**
 * `/resume` session picker: ask the user to choose a past session via the
 * editor's interaction UI — an `elicitation/create` enum dropdown when the
 * client supports forms, else `session/request_permission` option buttons.
 * Returns the chosen backend session id, or null when declined/cancelled or
 * the request failed (no turn context — the slash path has no PendingTurn).
 */
export async function askSessionPick(
  server: ZcodeAcpServer,
  cx: acp.AgentContext,
  acpSid: string,
  items: SessionPickItem[],
): Promise<string | null> {
  if (items.length === 0) return null;
  if (formTargets(server, acpSid).size > 0) {
    const resp = await requestWithTimeout(
      server,
      cx,
      "elicitation/create",
      {
        mode: "form",
        // Session scope is mandatory: schema-strict clients (Zed 1.18+) fail
        // the whole request with -32602 when neither sessionId nor requestId
        // is present, which surfaced as a silent "resume cancelled".
        sessionId: acpSid,
        message: messages().slashResumePickTitle,
        requestedSchema: {
          type: "object",
          properties: {
            session: {
              type: "string",
              title: messages().slashResumePickTitle,
              // oneOf (const+title) renders a titled dropdown in Zed — the
              // raw session ids stay values, the labels stay visible.
              oneOf: items.map((i) => ({ const: i.sessionId, title: i.label })),
            },
          },
          required: ["session"],
        },
      },
      "session pick (elicitation)",
      undefined,
      undefined,
      acpSid,
    );
    if (resp === null || resp === INTERRUPTED) return null;
    const picked = (resp as { content?: { session?: unknown } }).content?.session;
    // Only accept a value we offered — a free-form answer can't name a row.
    if (typeof picked === "string" && items.some((i) => i.sessionId === picked)) return picked;
    return null;
  }
  const options = items.map((i) => ({
    kind: "allow_once" as const,
    name: i.label,
    optionId: i.sessionId,
  }));
  const resp = await requestWithTimeout(
    server,
    cx,
    "session/request_permission",
    { options, sessionId: acpSid, toolCall: { toolCallId: "resume_pick", rawInput: {} } },
    "session pick (permission)",
  );
  if (resp === null || resp === INTERRUPTED) return null;
  const optionId = (resp as { outcome?: { outcome?: string; optionId?: string } }).outcome
    ?.optionId;
  if (optionId && items.some((i) => i.sessionId === optionId)) return optionId;
  return null;
}

/** Send one requestPermission and await the response. */
async function askOnce(
  server: ZcodeAcpServer,
  cx: acp.AgentContext,
  acpParams: {
    options: unknown[];
    sessionId: string;
    toolCall: { toolCallId: string; rawInput: unknown };
  },
  _qNum: number,
  _qTotal: number,
  _label: string,
  turn?: PendingTurn,
): Promise<unknown> {
  const acpReqId = server.nextId();
  log(`  ⟳ AskUserQuestion forwarding session/request_permission (acp_id=${acpReqId})`);
  const resp = await requestWithTimeout(
    server,
    cx,
    "session/request_permission",
    acpParams,
    "request_permission",
    undefined,
    turn,
  );
  if (resp === INTERRUPTED) {
    // Interrupted (connection close / env timeout / cancel): mark the popup's
    // tool_call failed and flip turn.cancelled so the outer loop aborts and the
    // turn loop stops the backend. Return null so callers' existing null →
    // decline branch handles the reply uniformly.
    await onInteractionInterrupted(cx, acpParams.sessionId, acpParams.toolCall.toolCallId, turn);
    return null;
  }
  return resp;
}

// ---------- request helpers ----------

/**
 * Interaction request wait strategy.
 *
 * By default we wait INDEFINITELY for the user to respond to a confirmation
 * popup — this matches every mainstream agent (Claude Code, Gemini CLI, Codex,
 * Cursor all wait forever for tool-auth/ExitPlanMode/AskUserQuestion; the ACP
 * spec has no timeout on `session/request_permission`). A finite timeout that
 * auto-declines is actively harmful: it decides for the user (often the
 * opposite of their intent) and then keeps running, which is exactly the bug
 * this fixed.
 *
 * Two things can still break a pending wait:
 *   1. `turn.cancelled` — the user pressed stop / sent a new prompt (preempt).
 *   2. Connection close (`cx.signal` abort / `cx.closed` resolves) — the editor
 *      went away. This is the real crash signal and replaces the old timeout.
 *
 * An explicit timeout is kept as an opt-in escape hatch via
 * `interaction.timeoutMs` (~/.config/zcode-acp/config.json) or the
 * `ZCODE_ACP_INTERACTION_TIMEOUT_MS` env var (milliseconds; 0/unset = wait
 * forever) — resolved once at bridge start. On any of these interrupts the
 * caller replies `decline` to unlock the backend AND flips `turn.cancelled`
 * so the turn loop stops the backend turn instead of auto-continuing.
 */
const INTERACTION_TIMEOUT_MS = interactionTimeoutMs();

/**
 * Marker returned when a wait was interrupted (connection close, env timeout,
 * or turn cancel) as opposed to the client deliberately returning null. Callers
 * flip `turn.cancelled` on this so the backend turn is stopped rather than
 * allowed to continue after the decline reply.
 */
const INTERRUPTED = Symbol("interactionInterrupted");
type InteractionResult = unknown | typeof INTERRUPTED;

/**
 * Interruption test for external {@link requestWithTimeout} callers
 * (sandbox-allow): distinguishes "wait broke" (connection close / turn
 * cancel) from a client response, so a no-decision outcome is not mistaken
 * for a user rejection.
 */
export function isInteractionInterrupted(value: unknown): boolean {
  return value === INTERRUPTED;
}

/**
 * Send a client-side request and wait for the response. By default waits
 * indefinitely (see {@link INTERACTION_TIMEOUT_MS}). Resolves to the client
 * response, `null` if the client returned null/errored, or {@link INTERRUPTED}
 * if the wait was broken by connection close / env timeout / turn cancel.
 *
 * The client request runs inside a tracked first-response-wins race (see
 * {@link ActiveInteraction}): the broadcast proxy races the clients connected
 * at fire time, and `resendPendingInteractions` can add targeted attempts at
 * clients that attach mid-wait. After the wait settles (answered OR
 * interrupted — the caller replies decline), the entry is dropped, every
 * still-open attempt is aborted (best-effort only — see below), and
 * `$/zcode/ask_settled` tells the clients whose dialogs are still open to
 * dismiss them (the SDK ignores cancellationSignal, so the abort alone never
 * reaches the wire).
 */
// Exported for the offline-push hold tests (§6); production callers are all
// in this module.
export async function requestWithTimeout(
  server: ZcodeAcpServer,
  cx: acp.AgentContext,
  method: string,
  params: unknown,
  label: string,
  timeoutMs = INTERACTION_TIMEOUT_MS,
  turn?: PendingTurn,
  formSessionId?: string,
): Promise<InteractionResult> {
  // Each racer may register timers / listeners that outlive the race. Collect
  // disposers so we can tear them all down once ANY racer wins — otherwise the
  // turn-cancel setInterval keeps firing its `warn + resolve` every 100ms for
  // the rest of the process lifetime once turn.cancelled sticks true, producing
  // an unbounded `aborted (turn cancelled)` storm that starves the event loop.
  const disposers: Array<() => void> = [];
  const settled = { done: false };

  // Primary racer: the tracked interaction race (broadcast attempt + any
  // reconnect re-sends). Failures surface as null, matching a single client
  // request that errors.
  const active = getActiveInteractions(server);
  const entry = createActiveInteraction(method, params, label, formSessionId);
  active.add(entry);
  // V2: an open ask makes the session `requires_action` until it settles.
  const askSid = (params as { sessionId?: string } | undefined)?.sessionId;
  if (askSid) emitV2StateSafe(server, askSid);
  const racers: Array<Promise<InteractionResult>> = [
    entry.promise.catch((e: unknown) => {
      warn(`  ⚠ ${label} failed: ${e instanceof Error ? e.message : String(e)}`);
      return null;
    }),
  ];
  if (formSessionId) {
    for (const [client, sessionId] of formTargets(server, formSessionId)) {
      fireInteractionAttempt(entry, server, (options) =>
        client.request(method, { ...(params as object), sessionId }, options),
      );
    }
  } else {
    fireInteractionAttempt(entry, server, (options) =>
      cx.request(method, params as never, options),
    );
  }

  // Connection-close detection: replaces the old finite timeout as the crash
  // guard. `cx.signal` is an AbortSignal that fires when the stream closes;
  // `cx.closed` is the Promise form. Either being present is enough.
  const signal = (cx as { signal?: AbortSignal }).signal;
  const closed = (cx as { closed?: Promise<void> }).closed;
  if (signal || closed) {
    racers.push(
      new Promise<typeof INTERRUPTED>((resolve) => {
        const fire = () => {
          if (settled.done) return;
          settled.done = true;
          warn(`  ⚠ ${label} aborted (client connection closed)`);
          resolve(INTERRUPTED);
        };
        signal?.addEventListener("abort", fire);
        if (signal) disposers.push(() => signal.removeEventListener("abort", fire));
        if (closed) closed.then(fire).catch(() => {});
      }),
    );
  }

  // Optional env timeout (off by default).
  if (timeoutMs > 0) {
    racers.push(
      new Promise<typeof INTERRUPTED>((resolve) => {
        const t = setTimeout(() => {
          if (settled.done) return;
          settled.done = true;
          warn(`  ⚠ ${label} timed out after ${timeoutMs}ms`);
          resolve(INTERRUPTED);
        }, timeoutMs);
        t.unref?.();
        disposers.push(() => clearTimeout(t));
      }),
    );
  }

  // Turn-cancel poll: lets the user abort a pending popup via stop/preempt.
  if (turn) {
    racers.push(
      new Promise<typeof INTERRUPTED>((resolve) => {
        const cancelTimer = setInterval(() => {
          if (turn.cancelled) {
            if (settled.done) return;
            settled.done = true;
            warn(`  ⚠ ${label} aborted (turn cancelled)`);
            resolve(INTERRUPTED);
          }
        }, 100);
        // unref so this polling interval cannot keep the event loop alive.
        cancelTimer.unref?.();
        disposers.push(() => clearInterval(cancelTimer));
      }),
    );
  }

  // Unanswered-ask watchdog (§5.1 v1.3): one slot for this ask — pushes after
  // push.askDelayMs when nobody answers (clients connected or not; the
  // zero-clients push only judges at dispatch). Cleared when the race settles
  // below; setup code above cannot throw past an un-armed slot. The label
  // (project / session title) is captured NOW — the timer fires with no
  // request context of its own; the ACP session id rides the request params,
  // same extraction as pushInteractionIfOffline.
  armAskWatchdog(
    method,
    params,
    pushSourceLabel(server, typeof askSid === "string" ? askSid : undefined),
  );
  const winner = await Promise.race(racers);
  // Mark settled BEFORE disposing: a non-primary racer can win while the
  // interaction race is still open, and a later `closed.then(fire)` would
  // otherwise pass its guard and emit a spurious "aborted (client connection
  // closed)" warn long after a normal completion.
  settled.done = true;
  // Tear down every racer's timer/listener so the losers don't leak. The
  // turn-cancel interval is the critical one: without this it fires forever.
  for (const dispose of disposers) {
    try {
      dispose();
    } catch {
      /* best-effort cleanup */
    }
  }
  // The interaction is decided either way (answered, or interrupted — the
  // caller replies decline): unregister it. Aborting the losing attempts is
  // best-effort only — the SDK's request() IGNORES cancellationSignal (no
  // `$/cancel_request` ever reaches the wire), so the visible dismissal of
  // the losers' stale dialogs is emitAskSettled below.
  active.delete(entry);
  if (!entry.settled) {
    entry.settled = true;
    for (const ctrl of entry.controllers) ctrl.abort();
    entry.controllers.clear();
  }
  if (askSid) emitV2StateSafe(server, askSid);
  emitAskSettled(server, method, params);
  clearAskWatchdog();
  return winner;
}

/**
 * Tell every attached client that an interaction ask was decided (another
 * client answered, or the wait broke) so a still-open copy of that dialog on
 * another client dismisses. This is the ONLY working cross-client dismissal:
 * the Node SDK never sends `$/cancel_request` (it ignores cancellationSignal),
 * so the losing client's popup would otherwise hang forever — the observed
 * "CLI keeps showing the confirmation after the phone answered" bug.
 * Fire-and-forget; the client that answered no-ops on it. One copy per
 * session alias (clients route by payload sessionId).
 */
function emitAskSettled(server: ZcodeAcpServer, method: string, params: unknown): void {
  try {
    const p = params as { sessionId?: string; toolCall?: { toolCallId?: string } };
    const sessionId = typeof p.sessionId === "string" ? p.sessionId : "";
    if (!sessionId || server.clients.size === 0) return;
    const payload = {
      kind: method === "session/request_permission" ? "permission" : "elicitation",
      ...(method === "session/request_permission" && typeof p.toolCall?.toolCallId === "string"
        ? { toolCallId: p.toolCall.toolCallId }
        : {}),
    };
    void Promise.all(
      server
        .sessionAliases(sessionId)
        .map((sid) =>
          server.clients.notifyEach("$/zcode/ask_settled", () => ({ sessionId: sid, ...payload })),
        ),
    ).catch(() => {
      /* best-effort dismissal hint only */
    });
  } catch {
    // Never let the hint break the interaction flow (stub servers in tests
    // may lack the registry entirely).
  }
}

/**
 * Handle an interrupted interaction wait (connection close, env timeout, or
 * turn cancel). Emits a `failed` tool_call_update so the editor shows a clear
 * red marker, and flips `turn.cancelled` so the turn loop stops the backend
 * turn instead of auto-continuing after the decline reply.
 *
 * Returns the decline response the caller should send back to zcode.
 */
async function onInteractionInterrupted(
  cx: acp.AgentContext,
  acpSid: string,
  toolCallId: string,
  turn?: PendingTurn,
): Promise<ZcodeInteractionResponse> {
  if (toolCallId) {
    await sendSessionUpdate(cx, acpSid, {
      sessionUpdate: "tool_call_update",
      toolCallId,
      status: "failed",
      content: [
        {
          type: "content",
          content: { type: "text", text: messages().interactionInterrupted },
        },
      ],
    }).catch(() => {
      /* best-effort: editor may already be gone */
    });
  }
  if (turn) turn.cancelled = true;
  return { action: "decline", reason: "interrupted (connection closed or timeout)" };
}

// ---------- reply helpers ----------

/** Reply to the first zcode id + all reannounced ones, cache for late reannounces. */
function sendInteractionReply(
  backend: ZcodeBackend,
  pending: Map<string, DedupEntry>,
  dedupKey: string | null,
  firstZcodeId: number | string,
  result: ZcodeInteractionResponse,
): void {
  const ids = dedupKey && pending.has(dedupKey) ? pending.get(dedupKey)!.zcodeIds : [firstZcodeId];
  if (dedupKey && pending.has(dedupKey)) {
    pending.get(dedupKey)!.result = result;
  }
  for (const id of ids) {
    sendZcodeReply(backend, id, result);
  }
  log(`  ✓ replied to zcode (${ids.length} request(s))`);
  // Schedule cleanup so late reannounces (after the result) still hit the cache briefly.
  if (dedupKey) {
    setTimeout(() => pending.delete(dedupKey), 30_000).unref();
  }
}

/** Send a zcode response (result) for a server→client request id. */
function sendZcodeReply(backend: ZcodeBackend, zcodeId: number | string, result: unknown): void {
  // zcode expects {id, result} — but our backend.notify sends {method, params}. Use a raw write.
  // The backend's notify is for notifications; replies need the id. We route via a private seam.
  (backend as unknown as { sendReply: (id: number | string, result: unknown) => void }).sendReply(
    zcodeId,
    result,
  );
}

/** Send a zcode error response. */
function sendZcodeError(backend: ZcodeBackend, zcodeId: number | string, message: string): void {
  (
    backend as unknown as {
      sendError: (id: number | string, code: number, message: string) => void;
    }
  ).sendError(zcodeId, -32601, message);
}

function isUserInputRequestUnchecked(method: string): boolean {
  return method === "interaction/requestUserInput";
}

/** @see handleOne — the Start Plan captcha-session request (issue #123). */
function isProviderRuntimeHeadersRequest(method: string): boolean {
  return method === "interaction/requestProviderRuntimeHeaders";
}

/** Whether `method` is the official plugin MCP identity-headers request. */
function isOfficialMcpAuthHeadersRequest(method: string): boolean {
  return method === "interaction/requestOfficialMcpAuthHeaders";
}

/**
 * Answer an `interaction/requestOfficialMcpAuthHeaders` request.
 * Logs carry only non-sensitive metadata (plugin name, key, status) — never
 * any token value.
 */
export function answerOfficialMcpAuthHeaders(
  backend: ZcodeBackend,
  reqId: number | string,
  method: string,
  params: Record<string, unknown>,
): boolean {
  if (!isOfficialMcpAuthHeadersRequest(method)) return false;
  const outcome = resolveOfficialMcpAuthHeaders(params);
  const pluginId = typeof params.pluginId === "string" ? params.pluginId : "unknown";
  const mcpKey = typeof params.mcpKey === "string" ? params.mcpKey : "plugin-command";
  if (outcome.ok) {
    const headerNames = Object.keys(outcome.headers).sort().join(", ");
    log(`  official MCP auth headers: served [${headerNames}] for ${pluginId}:${mcpKey}`);
  } else {
    warn(`  ⚠ official MCP auth headers unavailable for ${pluginId}:${mcpKey} (${outcome.reason})`);
  }
  sendZcodeReply(backend, reqId, outcome);
  return true;
}

/**
 * Answer an `interaction/requestProviderRuntimeHeaders` request; returns false
 * when `method` is not that request (caller keeps its own handling).
 *
 * Shared by the turn-loop queue path (handleOne) and the ARRIVAL-TIME
 * responder wired onto the backend (ZcodeBackend.providerRuntimeHeadersResponder):
 * the backend asks before EVERY model request on a zhipu-account provider, and
 * a request that lands while no turn loop is polling the queue — compact's
 * internal turn, session/goal set, any backend-owned generation — timed out at
 * the backend's 180s cap as "Captcha verification request timed out" and the
 * compaction silently failed while the bridge still reported "✓ compressed"
 * (observed 2026-09-19, backend log `querySource: "compact"`).
 */
export function answerProviderRuntimeHeaders(
  backend: ZcodeBackend,
  reqId: number | string,
  method: string,
  params: Record<string, unknown>,
): boolean {
  if (!isProviderRuntimeHeadersRequest(method)) return false;
  // Individual coding-plan models: serve the plan's API key straight from
  // config.json (the same key the pre-3.12 builtin: provider used). The
  // backend asks before EVERY model request on a zhipu-account provider —
  // declining here turns into a -32031 retry loop on every GLM turn
  // (observed 2026-09-17: switch stuck, every send died with "unknown").
  const sel = (params as { modelSelection?: { providerId?: string }; providerId?: string })
    .modelSelection?.providerId;
  const providerId = sel ?? (params as { providerId?: string }).providerId;

  // Team Coding Plan branch: strictly isolated from personal keys, bridge
  // accounts, and Start Plan. Missing team selection, org/project scope, or
  // OAuth login fails closed with an explicit error so a team request can
  // never silently bill the personal plan.
  const teamCtx = resolveTeamRequestContext(providerId);
  if (teamCtx !== null) {
    if (!teamCtx.ok) {
      warn(
        `  ⚠ provider runtime headers: team credential unavailable for ${providerId} (${teamCtx.reason})`,
      );
      sendZcodeReply(backend, reqId, {
        headersApplied: false,
        errorMessage: teamCredentialUnavailableMessage(teamCtx.reason),
      });
      return true;
    }
    const recovery = params as {
      rejectedProjectTokenFingerprint?: unknown;
      expectedAccountScope?: unknown;
    };
    const asString = (value: unknown) => (typeof value === "string" ? value : undefined);
    void resolveOAuthProjectToken(teamCtx.family, {
      rejectedFingerprint: asString(recovery.rejectedProjectTokenFingerprint),
      expectedAccountScope: asString(recovery.expectedAccountScope),
      team: teamCtx.team,
      verifyCurrentTeam: () => readSelectedTeamContext(teamCtx.family),
    }).then(
      (material) => {
        log("  provider runtime headers: serving a Team Coding Plan project token");
        sendZcodeReply(backend, reqId, {
          headersApplied: true,
          requestAuth: {
            apiKey: material.token,
            apiKeyId: material.apiKeyId,
            accountScope: material.accountScope,
          },
        });
      },
      (error: unknown) => {
        const code =
          error instanceof ProjectTokenError ? error.code : "project_token_request_failed";
        warn(`  ⚠ provider runtime headers: team project token exchange failed (${code})`);
        sendZcodeReply(backend, reqId, {
          headersApplied: false,
          errorMessage: teamProjectTokenUnavailableMessage(code),
        });
      },
    );
    return true;
  }

  const requestAuth = codingPlanRequestAuthFor(providerId, {
    // #450: on a signing bundle a non-conforming key is skipped inside the
    // ladder instead of being served into a fail-closed dead loop.
    signingShapeGate: desktopBundleAtLeast(CLIENT_SIGNING_BUNDLE_FLOOR),
  });
  if (requestAuth) {
    log("  provider runtime headers: serving the coding-plan API key (config.json or store)");
    sendZcodeReply(backend, reqId, { headersApplied: true, requestAuth });
    return true;
  }
  // 3.15+ desktop layouts store no plan key at all: the desktop host trades
  // its OAuth sign-in for a short-lived project access token before every
  // request. Do the same exchange (project-token.ts) and answer once it
  // settles — the backend waits for this reply, so answering asynchronously
  // is what the desktop does too.
  const oauthFamily = oauthProjectTokenFamilyFor(providerId);
  if (oauthFamily) {
    const recovery = params as {
      rejectedProjectTokenFingerprint?: unknown;
      expectedAccountScope?: unknown;
    };
    const asString = (value: unknown) => (typeof value === "string" ? value : undefined);
    void resolveOAuthProjectToken(oauthFamily, {
      rejectedFingerprint: asString(recovery.rejectedProjectTokenFingerprint),
      expectedAccountScope: asString(recovery.expectedAccountScope),
    }).then(
      (material) => {
        log("  provider runtime headers: serving an OAuth-derived project token");
        // accountScope enables the backend's one-shot "PAT rejected → refresh
        // → retry" recovery after a model 401 (account-request-retry.ts).
        sendZcodeReply(backend, reqId, {
          headersApplied: true,
          requestAuth: {
            apiKey: material.token,
            apiKeyId: material.apiKeyId,
            accountScope: material.accountScope,
          },
        });
      },
      (error: unknown) => {
        const code =
          error instanceof ProjectTokenError ? error.code : "project_token_request_failed";
        warn(`  ⚠ provider runtime headers: project token exchange failed (${code})`);
        sendZcodeReply(backend, reqId, {
          headersApplied: false,
          errorMessage: projectTokenUnavailableMessage(code),
        });
      },
    );
    return true;
  }
  const startPlanAuth = startPlanRequestAuthFor(providerId);
  if (startPlanAuth) {
    log("  provider runtime headers: serving the Start Plan JWT (store or config.json)");
    sendZcodeReply(backend, reqId, { headersApplied: true, requestAuth: startPlanAuth });
    return true;
  }
  // CLI 0.17.1 sends this ask WITHOUT a providerId: the backend needs a
  // credential before it can even attempt a request, but the ask carries no
  // hint about which plan applies. When the store holds a start-plan login
  // JWT, serve it — the gateway rejects mismatched plans with a clear
  // business error, which is strictly better than a hang.
  if (providerId === undefined) {
    const jwt = storeStartPlanJwt();
    if (jwt) {
      log("  provider runtime headers: serving the Start Plan JWT (no providerId in ask)");
      sendZcodeReply(backend, reqId, { headersApplied: true, requestAuth: { apiKey: jwt } });
      return true;
    }
  }
  // Start Plan providers with no local credential (or when upstream requires an
  // Aliyun captcha session) cannot be answered headlessly — reply
  // headersApplied:false so the backend fails with its -32031 error carrying
  // our message instead of falling back to client signing (#123). A coding
  // plan whose every static key was skipped as signing-incompatible (#450)
  // lands here too — same reply shape, a reason that names the actual way out.
  const startPlan = providerId === undefined || providerId.includes("-start-plan");
  warn(
    startPlan
      ? "  ⚠ provider runtime headers requested (Start Plan captcha session); " +
          "the headless bridge cannot provide it — declining"
      : `  ⚠ provider runtime headers requested (${providerId}): no signing-capable ` +
          "coding-plan credential — declining",
  );
  sendZcodeReply(backend, reqId, {
    headersApplied: false,
    errorMessage: startPlan
      ? PROVIDER_RUNTIME_HEADERS_UNAVAILABLE
      : CODING_PLAN_CREDENTIAL_UNUSABLE,
  });
  return true;
}

/**
 * Reason surfaced through the backend's -32031 error when it asks for a
 * provider runtime headers (Aliyun captcha) refresh we cannot serve.
 */
const PROVIDER_RUNTIME_HEADERS_UNAVAILABLE =
  "Start Plan providers require an Aliyun captcha session that only the " +
  "ZCode desktop app can provide. Use a GLM Coding Plan provider for " +
  "headless/editor sessions (see docs/TROUBLESHOOTING.md).";

/**
 * Reason surfaced through the backend's -32031 error when a coding plan's
 * every static key was skipped as client-signing-incompatible (#450) and no
 * OAuth project-token exchange applies either.
 */
const CODING_PLAN_CREDENTIAL_UNUSABLE =
  "The saved GLM Coding Plan key cannot be used for client request signing " +
  '(an "id.secret" console key or a project-access token is required). ' +
  "Re-run `zcode-acp setup` with an API key from the provider console, or " +
  "sign in on the ZCode desktop app.";

/**
 * Reason surfaced when a Team Coding Plan request cannot proceed due to missing
 * team selection, organization/project scope, or OAuth login credentials.
 */
function teamCredentialUnavailableMessage(
  reason:
    "team_selection_missing" | "team_api_key_mode" | "team_scope_missing" | "team_login_required",
): string {
  switch (reason) {
    case "team_selection_missing":
      return (
        "Team Coding Plan credentials are unavailable (team_selection_missing). " +
        "Select a Team Coding Plan in the ZCode desktop app before using team models."
      );
    case "team_api_key_mode":
      return (
        "Team Coding Plan credentials are unavailable (team_api_key_mode). " +
        "Switch the provider family from API key mode back to OAuth login in the ZCode desktop app."
      );
    case "team_scope_missing":
      return (
        "Team Coding Plan organization or project is missing (team_scope_missing). " +
        "Re-select your team organization and project in the ZCode desktop app."
      );
    case "team_login_required":
      return (
        "Team Coding Plan OAuth sign-in is missing or expired (team_login_required). " +
        "Sign in again in the ZCode desktop app."
      );
  }
}

/**
 * Reason surfaced when the Team Coding Plan OAuth project-token exchange fails.
 * Never suggests falling back to a personal API key.
 */
function teamProjectTokenUnavailableMessage(code: string): string {
  const hint =
    code === "project_token_key_missing"
      ? "Open the ZCode desktop app once with this team selected so it provisions the team project's zcode-team-api-key"
      : code === "project_token_login_required" ||
          code === "project_token_scope_invalidated" ||
          /^project_token_http_40[13]$/u.test(code)
        ? "Sign in again and re-select your team in the ZCode desktop app"
        : code === "project_token_disabled" || code === "project_token_project_unavailable"
          ? "Check in the ZCode desktop app that your selected team organization and project are still active"
          : "Retry, or check the network path to the Coding Plan API";
  return `Could not obtain a Team Coding Plan request token (${code}). ${hint}.`;
}

/**
 * Reason surfaced when the OAuth project-token exchange fails. `code` is a
 * fixed `project_token_*` identifier — never a token, id or response body.
 */
function projectTokenUnavailableMessage(code: string): string {
  const hint =
    code === "project_token_key_missing"
      ? "Open the ZCode desktop app once so it provisions the account's zcode-api-key"
      : code === "project_token_login_required" ||
          code === "project_token_scope_invalidated" ||
          /^project_token_http_40[13]$/u.test(code)
        ? "Sign in again in the ZCode desktop app"
        : code === "project_token_disabled" || code === "project_token_project_unavailable"
          ? "Check in the ZCode desktop app that the account's Coding Plan is active"
          : "Retry, or check the network path to the Coding Plan API";
  return (
    `Could not obtain a Coding Plan request token from the ZCode sign-in (${code}). ` +
    `${hint}, or save a key with \`zcode-acp setup\` (see docs/TROUBLESHOOTING.md).`
  );
}
