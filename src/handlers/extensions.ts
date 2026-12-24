/**
 * ZCode-specific session method handlers (non-standard ACP extensions).
 *
 * Thin passthroughs for the extended session/* methods (0.14.8+):
 * fork/goal/compact/cancelBackgroundTask + 0.15.0+: setThoughtLevel/setModel/
 * setMode. (rewind/rewindCascade/steer existed up to 0.15.x; app-server 0.16+
 * removed them in favor of the v4 conversation API, so the bridge dropped
 * them. The bridge's own `session/updateRuntimeModelConfig` passthrough was
 * removed 2026-09: the method is absent from the 0.16.9 enum — every call
 * answered -32601 — and `applyModelSwitch` already speaks the strict modern
 * `session/setModel` shape.)
 *
 * These share a near-identical shape (resolve sid → build params → forward →
 * check error). Only the genuine per-method differences are spelled out:
 * fork's new sid mapping, compact/goal(set)'s internal-turn lock wait, and
 * setModel routing through applyModelSwitch.
 *
 * The settings methods (setModel/setThoughtLevel/setMode) emit the
 * config_option_update broadcast afterwards: session settings are
 * per-SESSION, so a switch from any attached client must refresh the
 * others (phone ↔ CLI window). They receive the broadcast-proxy cx, whose
 * notify already fans out to every connection.
 */

import * as acp from "@agentclientprotocol/sdk/unstable";

import type { ZcodeBackend } from "../backend/client.js";
import { toWireMcpServers } from "../config/client-mcp-servers.js";
import { emitInitialUsage, readContextUsed } from "../config/model-cache.js";
import { applyModelSwitch, lastSwitchedModelValue } from "../config/runtime-model.js";
import {
  emitConfigOptionUpdate,
  rememberModelChoice,
  settingsFromResult,
} from "../config/options.js";
import { autoCompactThreshold } from "../config/settings.js";
import { ProjectionDiffer } from "../translators/projection-differ.js";
import { log, warn } from "../utils.js";
import type { ZcodeAcpServer } from "../server.js";
import { nudgeV4QueueDrain } from "../v2/queue.js";
import { beginCompaction, failCompaction } from "./compaction.js";
import { emitSessionTurnState } from "./io.js";
import {
  adoptForkedSessionScope,
  cacheModelAvailability,
  forkedSessionResponse,
  resolveSessionForRequest,
} from "./session.js";

/** Build the zcode `target` object from ACP params (checkpoint or latest). */
function buildCheckpointTarget(params: ExtensionParams): unknown {
  if (params.checkpointId) return { kind: "checkpoint", checkpointId: params.checkpointId };
  if (params.target) return params.target;
  return { kind: "latestCheckpoint" };
}

interface ExtensionParams {
  sessionId: string;
  [key: string]: unknown;
}

type Result = Record<string, unknown>;

/**
 * session/fork: branch a new session from a checkpoint.
 *
 * Shared core used by V1 `session/fork` (`forkV1`), V2 `session/fork`
 * (`forkV2`), and the `/fork` slash command. Registers the new session, marks
 * it live in the current backend, adopts the source session's scope
 * (`sessionCwds`, `sessionMcpServers`), and returns the backend's raw result
 * (`forkedSessionId`, `snapshot`, etc.) without building ACP response options.
 */
export async function fork(
  server: ZcodeAcpServer,
  params: ExtensionParams,
  aliasWrites?: Promise<void>[],
): Promise<Result> {
  // Converted first: a malformed entry must neither fork in the backend nor
  // leave anything recorded, and every later reload of the fork sends what is
  // remembered as is (#457 — the same rule as session/new).
  const mcpServers = toWireMcpServers(params.mcpServers);
  const { zcodeSid, aliasSaved } = await resolveSessionForRequest(server, params.sessionId);
  const backend = await server.ensureBackend();
  const resp = await backend.request(
    server.nextId(),
    "session/fork",
    { sessionId: zcodeSid, target: buildCheckpointTarget(params) },
    15000,
  );
  if (resp.error) throw new Error(`fork failed: ${resp.error.message}`);
  // 3.3.0 returns `forkedSessionId` (not `sessionId`) for the new session id.
  // Register it so subsequent ACP calls targeting the fork can resolve the sid.
  const result = (resp.result ?? {}) as { forkedSessionId?: string; snapshot?: unknown } & Result;
  if (result.forkedSessionId) {
    // The fork response carries a full session snapshot (the backend's fork
    // handler builds one without options) — mine it for the model-availability
    // list so switches on the fork resolve reasoning levels like create does.
    // The settings sit under `snapshot`, never at the top level
    // (`zcodeSessionForkResultSchema`).
    cacheModelAvailability(server, result.forkedSessionId, result.snapshot ?? {});
    server.registerSession(result.forkedSessionId, result.forkedSessionId);
    // The fork is live in THIS backend already (session/fork created it) —
    // mark it loaded or a first-use ensureRealSession treats it as evicted
    // and reloads without the client MCP servers.
    server.markBackendLoaded(result.forkedSessionId);
    // The fork's store snapshot is complete at creation — seed the settle
    // watermark so replay paths skip the generation's first-read settle poll
    // (entry presence = observed-settled, see fetchMessagesForReplay).
    server.hydrationWatermark.set(result.forkedSessionId, 0);
    adoptForkedSessionScope(
      server,
      params.sessionId,
      result.forkedSessionId,
      mcpServers,
      result.snapshot,
    );
    await server.ensureBackgroundListener(result.forkedSessionId);
  }
  log(`session/fork → ${result.forkedSessionId ?? "?"}`);
  if (aliasWrites && aliasSaved) aliasWrites.push(aliasSaved);
  else await aliasSaved;
  return result;
}

/**
 * V1 `session/fork` handler: wraps the shared `fork()` result in the ACP V1
 * draft's `ForkSessionResponse` shape (`sessionId`, `modes`, `configOptions`,
 * `_meta`). Kept separate from `fork()` so `forkV2()` and `/fork` do not pay
 * for an extra `session/read` and V1 option assembly.
 */
export async function forkV1(
  server: ZcodeAcpServer,
  params: ExtensionParams,
  cx?: acp.AgentContext,
  aliasWrites?: Promise<void>[],
): Promise<acp.ForkSessionResponse> {
  const result = await fork(server, params, aliasWrites);
  const forkedSid = typeof result.forkedSessionId === "string" ? result.forkedSessionId : undefined;
  if (!forkedSid) throw new acp.RequestError(-32603, "fork returned no session");
  return forkedSessionResponse(server, cx, forkedSid);
}

/** session/goal → zcode session/goal: read/set/replace/clear/pause/resume the goal. */
export async function goal(server: ZcodeAcpServer, params: ExtensionParams): Promise<Result> {
  const { zcodeSid, aliasSaved } = await resolveSessionForRequest(server, params.sessionId);
  const action = (params.action as string) ?? "show";
  const zcParams: Record<string, unknown> = { sessionId: zcodeSid, action };
  if ((action === "set" || action === "replace") && params.objective !== undefined) {
    zcParams.objective = params.objective;
  }
  const backend = await server.ensureBackend();
  const resp = await backend.request(server.nextId(), "session/goal", zcParams, 15000);
  if (resp.error) throw new Error(`goal failed: ${resp.error.message}`);
  // set/replace start an internal AI turn → wait for the prompt lock to release.
  if (action === "set" || action === "replace") {
    // timeout is in MILLISECONDS here (Date.now()-based), not seconds — Python's
    // timeout=60 becomes 60000. A bare 60 would expire on the first probe.
    const released = await waitForTurnIdle(
      server,
      zcodeSid,
      60_000,
      "session/goal",
      false,
      undefined,
      backend,
    );
    if (released) {
      log(`session/goal action=${action} → ok (lock released)`);
    } else if (backend.isDead) {
      warn(`session/goal action=${action} → backend disconnected`);
    } else {
      warn(`session/goal action=${action} → ⚠ lock wait timeout`);
    }
  } else {
    log(`session/goal action=${action} → ok`);
  }
  await aliasSaved;
  return (resp.result ?? {}) as Result;
}

/**
 * Default compaction instructions for every bridge-initiated compaction that
 * carries none of its own (post-turn auto-compact, a bare /compact, the
 * goal-loop boundary). The backend appends them to its fixed summary prompt
 * as "Additional Instructions". They matter because a bridge-initiated
 * compaction is a MANUAL one upstream: unlike the backend's own mid-turn
 * compaction it keeps NO recent messages verbatim, so the summary — the only
 * thing the next turn sees — has to be told what it must not drop.
 */
export const DEFAULT_COMPACT_INSTRUCTIONS = [
  "The conversation continues from this summary alone; no recent messages are kept.",
  "Make sure the summary carries each of the following, quoting exact wording where given:",
  "1. Unfinished work: every pending task and todo, with its current state.",
  "2. Open decisions: each one, the options considered, and the reasoning so far.",
  "3. Failures: commands and requests that failed, with their exact error output.",
  "4. Key identifiers: file paths, symbols, commands, URLs, ids and version numbers the work depends on.",
  "5. Constraints and preferences the user stated explicitly, in the user's own words.",
  "6. The latest exchange: the user's most recent request and the conclusions and details of the last assistant reply — the next turn will refer to it.",
].join("\n");

/**
 * session/compact busy-retry: the unwind window of a just-cancelled turn. The
 * budget matches the send loop's 30s busy wait — a slower unwind would report
 * a false "compaction failed" (and push it to the phone) for a turn that is
 * merely still finalising.
 */
const COMPACT_BUSY_INTERVAL_MS = 500;
const COMPACT_BUSY_RETRIES = 60;
/** A post-compaction reading that did not drop is re-read once after this gap. */
const COMPACT_VERDICT_SETTLE_MS = 300;

/** Code AND message: -32010 is shared by unrelated "session is busy" errors. */
function isCompactBusyError(
  error: { code?: string | number; message?: string } | undefined,
): boolean {
  return (
    error?.code === -32010 && /cannot compact while a prompt is running/i.test(error.message ?? "")
  );
}

/**
 * session/compact → zcode session/compact + wait for the internal AI turn.
 *
 * The compaction window is reported as BUSY to EVERY client, not just the
 * caller's: without the raise below, a manual /compact (or a direct
 * session/compact call) left the session reading idle for the whole internal
 * AI turn — clients offered Send, the prompt hit the backend's compact lock
 * (-32010), and the busy-retry died as "backend still busy" instead of
 * queueing. Registering the same in-flight flag auto-compact uses also puts
 * manual compactions inside the prompt path's hold (runPrompt's
 * waitForAutoCompactIdle), so even a client that sends anyway gets the
 * queued-notice semantics, never the error.
 *
 * `opts.threshold` is the trigger line the caller compacted on. It is recorded
 * with the landing occupancy so the re-arm guard (config/auto-compact.ts)
 * knows which threshold that band belongs to; omitted, the shared
 * `autoCompact.threshold` stands in (a bare /compact, the ACP method path).
 */
export async function compact(
  server: ZcodeAcpServer,
  params: ExtensionParams,
  cx: acp.AgentContext,
  opts?: { threshold?: number },
): Promise<Result> {
  const acpSid = params.sessionId;
  const { zcodeSid, aliasSaved } = await resolveSessionForRequest(server, acpSid);
  const active = server.compactFlights.get(zcodeSid);
  if (active) {
    const result = await active;
    await aliasSaved;
    return { ...result, __alreadyRunning: true };
  }

  const flight = compactWithTurnState(server, params, cx, acpSid, zcodeSid, opts?.threshold);
  server.compactFlights.set(zcodeSid, flight);
  let result: Result;
  try {
    result = await flight;
  } finally {
    server.compactFlights.delete(zcodeSid);
  }
  await aliasSaved;
  return result;
}

async function compactWithTurnState(
  server: ZcodeAcpServer,
  params: ExtensionParams,
  cx: acp.AgentContext,
  acpSid: string,
  zcodeSid: string,
  threshold: number | undefined,
): Promise<Result> {
  // Detached auto-compact raises autoCompactInFlight before calling compact()
  // and owns its own post-compaction queue nudge once its verdict text lands.
  // A manual /compact owns the flag itself and nudges the v4 queue here (the
  // legacy session/compact RPC calls afterStateMutation upstream, which does
  // not re-evaluate v4 auto-drain on its own).
  const ownedFlag = !server.autoCompactInFlight.has(zcodeSid);
  server.autoCompactInFlight.add(zcodeSid);
  try {
    await emitSessionTurnState(server, acpSid, true);
    return await runCompact(server, params, cx, acpSid, zcodeSid, threshold);
  } finally {
    // Both releases are safe to be last-write-wins: the lock the compaction
    // held is gone by the time we get here, and an auto-compact caller that
    // raised its own flag settles again in its own finally (idempotent
    // running:false; a prompt held at the gate follows with its own
    // running:true within one UI frame). EXCEPT when a bridge prompt turn is
    // still registered for the session (a held/running prompt turn — its own
    // finally owns the running indicator): emitting running:false here would
    // drop the client's spinner mid-prompt.
    server.autoCompactInFlight.delete(zcodeSid);
    const promptTurnRegistered = [...server.pendingTurns.values()].some(
      (t) => t.zcodeSid === zcodeSid,
    );
    if (!promptTurnRegistered) {
      await emitSessionTurnState(server, acpSid, false);
      if (ownedFlag && server.v2?.held(server, acpSid)) {
        void nudgeV4QueueDrain(server, zcodeSid);
      }
    }
  }
}

/** The compact body, separated so the busy raise/settle above cannot be bypassed. */
async function runCompact(
  server: ZcodeAcpServer,
  params: ExtensionParams,
  cx: acp.AgentContext,
  acpSid: string,
  zcodeSid: string,
  threshold: number | undefined,
): Promise<Result> {
  // `/compact <focus>` (or a direct ACP call) forwards the focus text as
  // compact instructions (0.16.9 params: {sessionId, inputId?, instructions?,
  // expectedRevision?}). A caller's own focus narrows the summary on purpose,
  // so it REPLACES the must-keep list; everything else sends the list.
  const custom = typeof params.instructions === "string" ? params.instructions.trim() : "";
  const zcParams: Record<string, unknown> = {
    sessionId: zcodeSid,
    instructions: custom || DEFAULT_COMPACT_INSTRUCTIONS,
  };
  const startedAt = Date.now();
  // Occupancy before the compaction — one half of the verdict reported below.
  const preUsed = await readContextUsed(server, zcodeSid);
  const backend = await server.ensureBackend();
  const trackingEarlierRequest = server.activeCompactions.get(zcodeSid)?.backend === backend;
  const compactionId = beginCompaction(server, acpSid);
  let resp = await backend.request(server.nextId(), "session/compact", zcParams, 30000);
  // The backend refuses a compaction while a prompt is running. A stopped
  // turn finalises AFTER its stop while the bridge's own turn is already
  // gone, so a compaction requested right behind one — a manual /compact
  // typed after a stop — can land inside the unwind window. The rejection is
  // the readiness signal, as in the send loop: wait it out briefly instead
  // of reporting a false failure. With a bridge turn still registered the
  // refusal is legitimate — fail as before.
  const promptTurnRegistered = (): boolean =>
    [...server.pendingTurns.values()].some((t) => t.zcodeSid === zcodeSid);
  for (
    let busy = 0;
    busy < COMPACT_BUSY_RETRIES && !promptTurnRegistered() && isCompactBusyError(resp.error);
    busy++
  ) {
    await new Promise((resolve) => setTimeout(resolve, COMPACT_BUSY_INTERVAL_MS));
    resp = await backend.request(server.nextId(), "session/compact", zcParams, 30000);
  }
  if (resp.error) {
    const message = `compact failed: ${resp.error.message}`;
    // ZCode starts the turn before building its RPC reply. A transport timeout
    // leaves the lifecycle open for the backend outcome or disconnect.
    if (backend.isDead || (!trackingEarlierRequest && resp.transportError !== "timeout")) {
      failCompaction(server, acpSid, compactionId, message);
    }
    throw new Error(message);
  }
  const ack = ((resp.result ?? {}) as { compact?: { state?: string } }).compact?.state;
  const alreadyRunning = ack === "already_running";
  if (alreadyRunning) {
    // Another compaction (e.g. started from the desktop app) is mid-flight;
    // the same lock wait below settles when THAT run ends.
    log("session/compact → already_running (another compaction is mid-flight)");
  }
  // compact's internal AI turn (read history → LLM compress → write back) can
  // take minutes; expectLock=true avoids the startup-delay false-success window.
  // timeout is in MILLISECONDS (Date.now()-based), not seconds — Python's
  // timeout=300 becomes 300000. A bare 300 expires on the first probe sleep,
  // making compact return "✓" while the internal turn lock is still held.
  const released = await waitForTurnIdle(
    server,
    zcodeSid,
    300_000,
    "session/goal",
    true,
    undefined,
    backend,
  );
  // The RPC ack is "accepted", never whether the background turn SUCCEEDED —
  // failures are swallowed into a state.updated notification (source:
  // runCompactTurnInBackground → afterStateMutation). Read the recorded
  // outcome; the lock wait can return a tick before the broadcast lands, so
  // accept outcomes from shortly before our own RPC onward. Optional chaining:
  // test harnesses build partial servers without this map.
  const outcome = server.compactOutcomes?.get(zcodeSid);
  const disconnected = !released && backend.isDead;
  const failed =
    disconnected ||
    (released &&
      outcome !== undefined &&
      outcome.at >= startedAt - 1500 &&
      (outcome.reason === "session_compact_failed" ||
        outcome.reason === "session_compact_cancelled"));
  if (disconnected) {
    warn("session/compact → backend disconnected");
  } else if (failed) {
    warn(`session/compact → backend reported ${outcome?.reason} (context NOT compressed)`);
  } else if (released) {
    log("session/compact → ok (lock released)");
  } else {
    warn("session/compact → ⚠ lock wait timeout (backend may still be compacting)");
  }
  let postUsed: number | undefined;
  if (released && !failed) {
    // Refresh usage so the UI reflects the reduced contextUsed post-compact.
    // Ensure a differ exists (compact may be the first action on a fresh session)
    // and sync its usage baseline so the next turn won't re-emit the same value.
    let differ = server.differs.get(zcodeSid);
    if (!differ) {
      differ = new ProjectionDiffer();
      server.differs.set(zcodeSid, differ);
    }
    await emitInitialUsage(server, cx, acpSid, zcodeSid, differ);
    // The verdict reading. The backend's projection carries the post-compaction
    // estimate, never the summary request's own usage. A reading that did not
    // drop may be the lock release racing the final event into the projection:
    // confirm once before calling the compaction a no-op.
    postUsed = await readContextUsed(server, zcodeSid);
    if (preUsed !== undefined && postUsed !== undefined && postUsed >= preUsed) {
      await new Promise((resolve) => setTimeout(resolve, COMPACT_VERDICT_SETTLE_MS));
      postUsed = await readContextUsed(server, zcodeSid);
    }
    // Feeds the re-arm guard (config/auto-compact.ts): every bridge-initiated
    // compaction records where it landed and under which trigger line,
    // whichever path started it. Optional chaining: test harnesses build
    // partial servers without this map.
    if (postUsed !== undefined) {
      server.autoCompactLast?.set(zcodeSid, {
        postUsed,
        at: Date.now(),
        threshold: threshold ?? autoCompactThreshold(),
      });
    }
  }
  // Surface the outcomes to the callers so they can tell the user (the ACP
  // method path ignores these non-standard flags): the failure markers mirror
  // Python's "⚠ 压缩超时" branch in _handle_slash_command, and the occupancy
  // pair is what the verdict is judged on.
  return {
    ...((resp.result ?? {}) as Result),
    __lockTimeout: !released && !disconnected,
    __compactFailed: failed,
    __alreadyRunning: alreadyRunning,
    __preUsed: preUsed,
    __postUsed: postUsed,
  };
}

/** session/cancelBackgroundTask → zcode session/cancelBackgroundTask. */
export async function cancelBackgroundTask(
  server: ZcodeAcpServer,
  params: ExtensionParams,
): Promise<Result> {
  const { zcodeSid, aliasSaved } = await resolveSessionForRequest(server, params.sessionId);
  const taskId = String(params.taskId ?? "");
  if (!taskId) throw new Error("cancelBackgroundTask requires taskId");
  const resp = await (
    await server.ensureBackend()
  ).request(
    server.nextId(),
    "session/cancelBackgroundTask",
    { sessionId: zcodeSid, taskId },
    15000,
  );
  if (resp.error) throw new Error(`cancelBackgroundTask failed: ${resp.error.message}`);
  // Reflect the cancellation on the ACP tool card (status:failed + cancelled
  // flag) and clear the background listener's local tracking. Best-effort.
  const listener = server.backgroundListeners.get(zcodeSid);
  if (listener) void listener.markCancelled(taskId);
  log(
    `session/cancelBackgroundTask → cancelled=${(resp.result as { cancelled?: boolean })?.cancelled}`,
  );
  await aliasSaved;
  return (resp.result ?? {}) as Result;
}

/** session/setThoughtLevel → zcode session/setThoughtLevel. */
export async function setThoughtLevel(
  server: ZcodeAcpServer,
  params: ExtensionParams,
  cx: acp.AgentContext,
): Promise<Result> {
  const { zcodeSid, aliasSaved } = await resolveSessionForRequest(server, params.sessionId);
  // 3.3.0 marks thoughtLevel optional (omitting it resets to the model's
  // default). Forward it only when present so a reset call isn't rejected.
  const zcParams: Record<string, unknown> = { sessionId: zcodeSid };
  if (params.thoughtLevel !== undefined) zcParams.thoughtLevel = params.thoughtLevel;
  const resp = await (
    await server.ensureBackend()
  ).request(server.nextId(), "session/setThoughtLevel", zcParams, 15000);
  if (resp.error) throw new Error(`setThoughtLevel failed: ${resp.error.message}`);
  log("session/setThoughtLevel → ok");
  // Remember for the post-resume re-assert (the backend's own selection
  // persistence can be lost — see reassertModelChoice in session.ts). A
  // RESET (absent/null level) must be remembered as an EMPTY level: skipping
  // the record would leave the stale level in memory and the re-assert
  // would resurrect it (turn thinking back on) after every resume.
  const level = typeof params.thoughtLevel === "string" ? params.thoughtLevel : undefined;
  const choiceSaved = rememberModelChoice(server, params.sessionId, zcodeSid, {
    thought: level ?? "",
  });
  // Session settings are per-session, not per-connection: a switch from the
  // phone must refresh the CLI window's dropdown (and vice versa) — emit the
  // config_option_update to every attached client, not just the switcher.
  await emitConfigOptionUpdate(server, cx, params.sessionId, zcodeSid, "thought");
  await Promise.all([aliasSaved, choiceSaved]);
  return (resp.result ?? {}) as Result;
}

/** session/setModel → applyModelSwitch (the strict modern shape — 0.16.9
 * rejects the legacy overlay keys outright, so no fallback exists). */
export async function setModel(
  server: ZcodeAcpServer,
  params: ExtensionParams,
  cx: acp.AgentContext,
): Promise<Result> {
  const { zcodeSid, aliasSaved } = await resolveSessionForRequest(server, params.sessionId);
  const modelId = params.modelId as string;
  if (!modelId) throw new Error("setModel requires modelId");
  const ok = await applyModelSwitch(server, zcodeSid, modelId);
  if (!ok) throw new Error(`setModel failed (model switch rejected: ${modelId})`);
  // Record the registry-dialect identity the switch landed on (#403) — the
  // inbound value may be a stale-dialect ref that only resolved via
  // model-resolution.
  const switched = lastSwitchedModelValue(server, zcodeSid) ?? modelId;
  log(`session/setModel → ${switched} (from ${modelId})`);
  // Remember for the post-resume re-assert (see reassertModelChoice in
  // session.ts — the backend's own selection persistence can be lost).
  const choiceSaved = rememberModelChoice(server, params.sessionId, zcodeSid, { model: switched });
  // Broadcast so the other attached clients' dropdowns follow the switch.
  await emitConfigOptionUpdate(server, cx, params.sessionId, zcodeSid, "model");
  await Promise.all([aliasSaved, choiceSaved]);
  return {};
}

/** session/setMode → zcode session/setMode + the ONE mode-switch publish
 *  (emitConfigOptionUpdate with the switch semantics — see options.ts). */
export async function setMode(
  server: ZcodeAcpServer,
  params: ExtensionParams,
  cx: acp.AgentContext,
): Promise<Result> {
  const acpSid = params.sessionId;
  const { zcodeSid, aliasSaved } = await resolveSessionForRequest(server, acpSid);
  // Two spellings reach this handler: the bridge's camelCase extension
  // (`session/setMode` with `mode`) and the spec's `session/set_mode` with
  // `modeId`. Clients like Paseo only send the spec spelling and failed with
  // -32601 when it wasn't routed, so both normalize here.
  const mode = params.mode ?? params.modeId;
  if (!mode) throw new Error("setMode requires mode");
  const backend = await server.ensureBackend();
  const version = server.modeVersionOf(zcodeSid);
  const resp = await backend.request(
    server.nextId(),
    "session/setMode",
    { sessionId: zcodeSid, mode },
    15000,
  );
  if (resp.error) throw new Error(`setMode failed: ${resp.error.message}`);
  log(`session/setMode → ${mode}`);
  // Re-build configOptions from the switch's own snapshot (settings.mode is
  // now updated) and emit config_option_update + current_mode_update to EVERY
  // attached client, so the editor UI reflects it no matter which connection
  // switched. An unconfirmable mode publishes nothing and keeps the previous
  // lastMode — the switch itself stays successful (the unified publish in
  // emitConfigOptionUpdate also applies the plan semantics: "plan" enables
  // the runtime Plan switch, any other mode disables it).
  await emitConfigOptionUpdate(server, cx, acpSid, zcodeSid, "mode", {
    snapshot: { settings: settingsFromResult(resp.result) ?? {}, ...version },
    switchMode: String(mode),
  });
  await aliasSaved;
  return (resp.result ?? {}) as Result;
}

/**
 * Wait for a zcode session's internal AI turn to release its prompt lock.
 *
 * `session/goal(set)` and `session/compact` start an internal AI turn that
 * keeps running after the request() response. projection.status=idle does NOT
 * mean the lock is released (goal set often shows idle quickly while the lock
 * persists 10-25s). The reliable check: retry a probe call (goal show) until it
 * no longer reports "prompt is running".
 *
 * `expectLock` (compact): compact's turn has a startup delay — at this moment
 * the lock isn't held yet, so a probe succeeds immediately (false "released").
 * With expectLock=true, we first require observing "prompt is running" once
 * (proving the turn truly started) before trusting a later success.
 *
 * `graceMs` bounds that lock-watching phase: if the lock is still unseen past
 * the grace, a successful probe counts as released. Without it, a turn that
 * finishes between two probes — or a backend whose lock error message drifted
 * away from "prompt is running" (version drift) — spins the full timeout and
 * reports a false failure.
 */
export async function waitForTurnIdle(
  server: ZcodeAcpServer,
  zcodeSid: string,
  timeoutMs: number,
  probeMethod: string,
  expectLock: boolean,
  graceMs = 30_000,
  backend?: ZcodeBackend,
): Promise<boolean> {
  backend ??= await server.ensureBackend();
  const t0 = Date.now();
  let lockSeen = !expectLock;
  let probeCount = 0;
  log(
    `  [probe] start waitForTurnIdle timeout=${Math.round(timeoutMs / 1000)}s expectLock=${expectLock} probeMethod=${probeMethod}`,
  );
  while (Date.now() - t0 < timeoutMs) {
    probeCount++;
    const elapsed = Math.round((Date.now() - t0) / 100) / 10;
    const resp = await backend.request(
      server.nextId(),
      probeMethod,
      { sessionId: zcodeSid, action: "show" },
      10000,
    );
    const errMsg = resp.error?.message ?? "";
    // A dead backend is NOT a release — the internal turn died with the
    // backend (stdout close, stdin error, or broken-pipe write), and reading
    // it as "released" reported a false "✓ compressed" on backend loss
    // (sandbox allow-restart, crash). Fail honestly; the next end_turn re-arms
    // the compaction on the respawned backend.
    if (resp.error && (backend.isDead || errMsg.includes("backend reader exited"))) {
      log(`  [probe] #${probeCount} @${elapsed}s: backend reader DEAD → not released`);
      return false;
    }
    // 0.16.5 spelled the busy lock "…prompt is running…"; 0.16.9 says
    // "A prompt is already running for this session" — match both (source:
    // server-operations.ts sendPrompt's -32010).
    if (errMsg.includes("prompt is running") || errMsg.includes("already running")) {
      log(
        `  [probe] #${probeCount} @${elapsed}s: LOCK HELD ("${errMsg.slice(0, 60)}") → lockSeen=true`,
      );
      lockSeen = true;
      await sleep(2000);
      continue;
    }
    if (errMsg.toLowerCase().includes("timeout")) {
      log(`  [probe] #${probeCount} @${elapsed}s: probe timeout, continue`);
      await sleep(2000);
      continue;
    }
    if (resp.error) {
      if (lockSeen) {
        log(
          `  [probe] #${probeCount} @${elapsed}s: NON-LOCK error after lock → released (err="${errMsg.slice(0, 50)}")`,
        );
        return true;
      }
      if (Date.now() - t0 >= graceMs) {
        log(
          `  [probe] #${probeCount} @${elapsed}s: NON-LOCK error, grace expired → released (err="${errMsg.slice(0, 50)}")`,
        );
        return true;
      }
      log(
        `  [probe] #${probeCount} @${elapsed}s: NON-LOCK error, lockSeen=false → wait for lock (err="${errMsg.slice(0, 50)}")`,
      );
      await sleep(500);
      continue;
    }
    if (lockSeen) {
      log(`  [probe] #${probeCount} @${elapsed}s: probe success after lock → released`);
      return true;
    }
    if (Date.now() - t0 >= graceMs) {
      log(`  [probe] #${probeCount} @${elapsed}s: probe success, grace expired → released`);
      return true;
    }
    log(
      `  [probe] #${probeCount} @${elapsed}s: probe success, lockSeen=false → wait for lock (still in startup window)`,
    );
    await sleep(500);
  }
  log(`  [probe] wait timed out (${Math.round(timeoutMs / 1000)}s), lock may still be held`);
  return false;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
