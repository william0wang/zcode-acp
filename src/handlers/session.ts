/**
 * Session lifecycle handlers: initialize, new, list, resume, load, prompt, cancel.
 *
 * These map ACP session methods to ZCode app-server calls. `session/new` is
 * lazy: it returns a placeholder id and defers zcode `session/create` to the
 * session's first use (`ensureRealSession`), so an editor startup that never
 * prompts leaves no empty session in the backend or the App's task index.
 * `session/prompt` runs the event-driven turn loop (subscribe-before-send
 * ordering, no-progress timeout, stall reconciliation). ZCode events are
 * translated via EventTranslator and dispatched as ACP `session/update`
 * notifications.
 */

import process from "node:process";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { unlink } from "node:fs/promises";
import type * as acp from "@agentclientprotocol/sdk/unstable";
import { RequestError } from "@agentclientprotocol/sdk/unstable";

import { convertPromptContent, type NativePromptAttachment } from "./prompt-content.js";
import { pendingWorkMeta } from "./pending-background-work.js";

import type { ZcodeBackend } from "../backend/client.js";
import { EventStreamListener, TurnMonitor } from "../backend/listener.js";
import { disallowedToolList } from "../backend/resolve.js";
import { resolveReal } from "../backend/sandbox.js";
import type {
  ZcodeCreateResult,
  ZcodeListResult,
  ZcodeMcpServer,
  ZcodeMessage,
  ZcodeProjection,
  ZcodeSnapshot,
} from "../backend/types.js";
import {
  applyDefaultThoughtLevel,
  baseModeFromSettings,
  buildConfigOptions,
  buildInitialConfigOptions,
  configPublishedWhileSaving,
  defaultModelCandidates,
  formatModelValue,
  isModelUsable,
  loadAllModels,
  modesFromResolution,
  modelRetired,
  pendingModes,
  planFromSettings,
  publishResolvedMode,
  readTrustedSettings,
  rememberModelChoice,
  resolveSessionMode,
  settingsFromResult,
  type TrustedSessionSettings,
} from "../config/options.js";
import { emitInitialUsage } from "../config/model-cache.js";
import { warmStartPlanVerdict } from "../quota/startplan.js";
import { warmTeamPlanVerdict } from "../config/team-plan-verdict.js";
import { noteUserActivity, pushSettled, pushSourceLabel } from "../push/push.js";
import { goalLoopModules } from "../goal-loop/lazy.js";
import { configProviderIdFor, pushAccountProviderConfig } from "../config/account-provider.js";
import { initialSessionMode, pinAdvertisedModel } from "../config/settings.js";
import { probeInitialModelCatalog } from "../config/initial-model-catalog.js";
import {
  applyModelSwitch,
  buildResumeRuntimeModel,
  lastSwitchedModelValue,
} from "../config/runtime-model.js";
import { toWireMcpServers } from "../config/client-mcp-servers.js";
import { mergeUserConfigMcpServers } from "../config/user-mcp-servers.js";
import {
  effectiveWorkflowGate,
  effectiveWorkflowGateNow,
  ensureWorkflowPolicyPushed,
  filterWorkflowCommands,
} from "../config/workflow-gate.js";
import { messages } from "../i18n.js";
import {
  lookupLazySession,
  lookupModelChoiceByZcodeSid,
  recordAdvertisedModel,
  recordMaterializedSession,
  rememberLazySession,
  type LazySessionRecord,
} from "../lazy-sessions.js";
import { isClosedSessionId } from "../closed-sessions.js";
import {
  EventTranslator,
  formatTurnError,
  isBackendLostError,
  isContentBlockedTurnError,
  isContentLiveDelivered,
  isGatewayBlipTurnError,
  isTransientTurnError,
  ProjectionDiffer,
} from "../translators/index.js";
import { TURN_RATE_INTERVAL_MS } from "../turn-rate.js";
import { clientConnectionRoot, log, warn, zcodeHomeDir } from "../utils.js";
import { cancelV2Background, parentOfChild, replayV1Subagents } from "../v2/background.js";
import type { PendingTurn, TurnStartedInfo, ZcodeAcpServer } from "../server.js";
import { dispatchEvent } from "./dispatch.js";
import {
  echoSteeredInputs,
  emitSessionTurnState,
  sendAvailableCommandsDeferred,
  sendSessionUpdate,
  sendTextChunk,
  withReplayBatch,
} from "./io.js";
import type { FetchMessagesOptions, ReplayMeta, ReplaySlice } from "./replay.js";
import {
  fetchMessages,
  fetchMessagesSinceAnchor,
  fullSlice,
  historyReadFailed,
  lastReplayableUserMessageId,
  readLoadIntent,
  readTailLimit,
  REPLY_READ_LIMIT,
  replayMessages,
  sliceTail,
  TURN_READ,
} from "./replay.js";
import { pendingRewindOf } from "../v2/pending-rewind.js";
import { sendFusedRewind } from "./rewind.js";
import {
  extractPermDeniedPath,
  extractSandboxDenial,
  GENERIC_HINT_KEY,
  handleSandboxDenial,
  READ_ONLY_TOOLS,
  waitForSandboxBatchFlush,
} from "./sandbox-allow.js";
import { handleServerRequests } from "./server-requests.js";
import { noteTurnTokenUsage } from "./token-usage.js";
import {
  emitV2State,
  emitV2StateSafe,
  noteV2LiveTurnRate,
  noteV2TurnClocks,
  noteV2TurnEnd,
  type V2Stop,
  type V2Usage,
} from "../v2/state.js";
import { submitV4Prompt, type V4PromptSend } from "../v2/commands.js";
import { isAdoptableTurnStarted, runOrphanTurn } from "../v2/orphan.js";
import { nudgeV4QueueDrain, refreshV4Conversation } from "../v2/queue.js";
import { offerPromptSuggestions } from "../v2/tools.js";
import { userRewindCursor } from "../v2/ops.js";
import { faceOf } from "../remote/client-handle.js";

/**
 * How the backend turn that just ended reads on the V2 face (ADR-0039 §4.3):
 * the reason rides the idle `state_update` that follows. Upstream's own
 * exhaustion result types become `_`-prefixed custom reasons; a content-safety
 * refusal is `refusal` (a resend re-submits the refused request verbatim).
 */
function v2StopOf(translator: EventTranslator): V2Stop {
  if (translator.turnFailed) {
    const message = formatTurnError(translator.turnError ?? {}) || "turn failed";
    return isContentBlockedTurnError(translator.turnError ?? {})
      ? { stopReason: "refusal", error: { message } }
      : { stopReason: "error", error: { message } };
  }
  switch (translator.turnResultType) {
    case "cancelled":
      return { stopReason: "cancelled" };
    case "error_max_turns":
      return { stopReason: "max_turn_requests" };
    case "error_max_budget":
    case "error_max_tool_calls":
      return { stopReason: `_zcode_${translator.turnResultType}` };
    default:
      return { stopReason: "end_turn" };
  }
}

/** The translator's turn usage in V2's `Usage` spelling (same field names). */
function toV2Usage(raw: Record<string, unknown> | null): V2Usage | null {
  return (toAcpTurnUsage(raw) as V2Usage | undefined) ?? null;
}

/** A turn that ended by degrading after a failure reads as an error stop on V2. */
function noteV2Degraded(
  server: ZcodeAcpServer,
  acpSid: string,
  detail: string,
  kind: "failed" | "contentBlocked",
): void {
  noteV2TurnEnd(
    server,
    acpSid,
    kind === "contentBlocked"
      ? { stopReason: "refusal", error: { message: detail } }
      : { stopReason: "error", error: { message: detail } },
    null,
  );
}

/** Workspace descriptor used in session create/resume calls. */
function workspaceFor(cwd?: string): { workspacePath: string; workspaceKey: string } {
  const p = cwd || process.cwd();
  return { workspacePath: p, workspaceKey: p };
}

function initialCatalog(
  server: ZcodeAcpServer,
  cwd: string,
): {
  cached: ZcodeCreateResult | null;
  flight?: Promise<ZcodeCreateResult | null>;
} {
  const cached = server.initialCatalogCache.get(cwd);
  if (cached) return { cached };
  let flight = server.initialCatalogFlights.get(cwd);
  if (!flight) {
    const generation = server.backendGeneration;
    flight = new Promise<ZcodeCreateResult | null>((resolve) => {
      setImmediate(() => {
        if (server.disposed || server.backendGeneration !== generation) {
          resolve(null);
          return;
        }
        void probeInitialModelCatalog(cwd).then(resolve, () => resolve(null));
      });
    })
      .then((result) => {
        const model = result?.settings?.model;
        if (
          server.disposed ||
          generation !== server.backendGeneration ||
          !model?.current?.providerId ||
          !model.current.modelId ||
          !Array.isArray(model.available) ||
          model.available.some((entry) => !entry?.ref?.providerId || !entry.ref.modelId) ||
          !model.available.some(
            (entry) =>
              entry.ref?.providerId === model.current?.providerId &&
              entry.ref?.modelId === model.current?.modelId,
          )
        )
          return null;
        server.initialCatalogCache.set(cwd, result!);
        return result;
      })
      .catch(() => null);
    server.initialCatalogFlights.set(cwd, flight);
    const ownedFlight = flight;
    void flight.finally(() => {
      if (server.initialCatalogFlights.get(cwd) === ownedFlight)
        server.initialCatalogFlights.delete(cwd);
    });
  }
  return { cached: null, flight };
}

/**
 * The model configOption's advertised current value, if the menu carries one.
 *
 * `session/new` has no backend session yet, so the current model there is a
 * projection (`buildConfigOptions` leader / catalog-probe snapshot), not a
 * measurement. Whoever receives it may skip its model switch on equality —
 * the pin at materialization below uses this exact value to keep that
 * projection true.
 */
function advertisedModelFrom(options: acp.SessionConfigOption[]): string | undefined {
  const model = options.find((option) => option.id === "model");
  return model?.type === "select" ? model.currentValue : undefined;
}

/**
 * The catalog a `session/new` response is built from, awaiting the cold probe
 * when it is still in flight (#491): the first response is the only model menu
 * some clients (T3 Code) ever validate — they treat the advertised current as
 * already selected, skip their own switch, and ignore the later
 * `config_option_update`, so a menu built before the probe lands locks the
 * thread to the shorter local list. The probe's own deadline bounds the wait;
 * a null result degrades to the local projection
 * (`canonicalizeInitialModelOption`) as before.
 */
async function initialCatalogForNew(
  server: ZcodeAcpServer,
  cwd: string,
): Promise<ZcodeCreateResult | null> {
  const catalog = initialCatalog(server, cwd);
  if (catalog.cached) return catalog.cached;
  return (await catalog.flight) ?? null;
}

/**
 * Dynamic-workflow session flags (desktop-host parity, src/config/workflow-gate.ts):
 * `{dynamicWorkflowEnabled:true}` rides every session/create·resume when the
 * EFFECTIVE gate (local override first, else the pinned remote verdict) is
 * enabled; otherwise NOTHING is written — the backend's zod schemas are
 * strict, and the flag-absent default is exactly fail-closed. The override is
 * re-read live, so an App settings toggle flip reaches the NEXT create/resume
 * without a bridge restart. Awaiting the remote verdict on the hot path is
 * free (it resolved at backend spawn); the cold-path bound is the gate fetch's
 * 6s timeout, well under a backend boot. Fork and sub-agent sessions copy the
 * flag inside the backend — no bridge-side injection point for those.
 *
 * An onDemand verdict additionally carries `dynamicWorkflowMode` — alwaysOn is
 * the boolean's implied default upstream, so only onDemand needs the field.
 */
async function workflowFlag(
  server: ZcodeAcpServer,
): Promise<
  { dynamicWorkflowEnabled: true; dynamicWorkflowMode?: "onDemand" } | Record<string, never>
> {
  // A local override flipped on since spawn also owes the backend its policy
  // push (once per generation; a boolean check on this hot path).
  ensureWorkflowPolicyPushed(server);
  const gate = await effectiveWorkflowGate(server);
  if (!gate?.enabled) return {};
  if (gate.mode === "onDemand") {
    return { dynamicWorkflowEnabled: true, dynamicWorkflowMode: "onDemand" };
  }
  return { dynamicWorkflowEnabled: true };
}

/**
 * Per-session tool denylist (#340). The app-server command path parses
 * `--disallowed-tools` but never consumes it (upstream cli/src/run.ts hands
 * `toolDisallowlist` to the prompt path only), so the merged
 * ZCODE_DISALLOWED_TOOLS + Cron* default list was silently dropped and every
 * "disallowed" tool still reached the model. session/create AND session/resume
 * take `toolDenylist` and project it onto `runtimeConfig.toolDisallowlist` — a
 * registry-level removal (upstream server-operations.ts createRecord), the
 * right layer for a process-wide policy. Resume must carry it too: a cold-
 * recovered runtime is rebuilt from the resume params alone.
 *
 * Deliberately NOT sent on session/send: that per-turn list is only a
 * provider-visibility hint, and a turn list holding every Cron mutation tool
 * is upstream's "automation turn" signal (isAutomationMutationRestrictedTurn),
 * which ordinary prompts must not spoof. Residual: session/fork has no
 * tool-face field and its `inherit` does not copy the list, so a fork runs
 * without it until its next resume.
 */
function toolDenylistParam(): { toolDenylist: string[] } | Record<string, never> {
  const list = disallowedToolList();
  return list.length > 0 ? { toolDenylist: list } : {};
}

/**
 * Cold-bridge menu catch-up: the `/` menu snapshot sent at session/new is
 * filtered against the workflow gate, and on a COLD bridge (lazy session/new,
 * no backend yet) that snapshot was taken while the gate was still
 * pending/absent — the two workflow commands get dropped for that whole
 * session. By the time a lazy session MATERIALIZES the gate has necessarily
 * settled (create/resume params awaited it), so re-send the menu here.
 * Overwrite semantics + the deferred helper's timer cancellation make this
 * idempotent and correctly ordered (a late settle supersedes the stale send).
 */
export function resendMenuAfterGateSettled(server: ZcodeAcpServer, acpSid: string): void {
  if (!server.allCommands || !effectiveWorkflowGateNow(server)?.enabled) return;
  for (const sid of server.sessionAliases(acpSid)) {
    sendAvailableCommandsDeferred(
      server.clients,
      sid,
      filterWorkflowCommands(server, server.allCommands),
    );
  }
}

/**
 * Shared `session/resume` params builder: {sessionId} + optional
 * session-lifetime mcpServers + the conditional dynamic-workflow flag + the
 * per-session tool denylist. Every resume construction site (session/resume,
 * /resume adoption, session/load, eviction/respawn reload) goes through here
 * so the param shape cannot drift. A non-empty mcpServers list rides with the
 * user's config servers unioned in (mergeUserConfigMcpServers).
 *
 * The workspace is sent ONLY in serve mode: there the bridge owns the one
 * workspace it was incubated for and its pre/post-resume guards
 * (verifyServeWorkspace) compare against it. Everywhere else the bridge
 * serves arbitrary workspaces, and a session the bridge never recorded (a
 * desktop-created session loaded by its raw backend id) must not present the
 * bridge's process cwd as the session's workspace — upstream's lineage
 * validation rejects the mismatch with project.session-lineage-invalid
 * (#420). Omitted, the backend rebuilds the ref from the session's own
 * persisted record and the load succeeds in the session's real directory.
 */
async function resumeParams(
  server: ZcodeAcpServer,
  zcodeSid: string,
  cwd: string,
  mcpServers?: ZcodeMcpServer[],
): Promise<Record<string, unknown>> {
  const params: Record<string, unknown> = {
    sessionId: zcodeSid,
    ...(server.serveMode ? { workspace: workspaceFor(cwd) } : {}),
    ...(await workflowFlag(server)),
    ...toolDenylistParam(),
  };
  const mergedMcp = mergeUserConfigMcpServers(mcpServers);
  if (mergedMcp) {
    params.mcpServers = mergedMcp;
    if (mergedMcp !== mcpServers) {
      log(
        `session/resume carrying ${mergedMcp.length} MCP server(s) ` +
          `(${mergedMcp.length - (mcpServers?.length ?? 0)} from user config)`,
      );
    }
  }
  return params;
}

/**
 * A client-supplied cwd is only ever trusted for `session/new` — creating a
 * session is the editor declaring its worktree. "/" is never a project root:
 * remote clients fall back to it when their instance list is stale, and a
 * session root decides what the /fs file endpoint exposes.
 */
function sanitizeClientCwd(client: string | undefined): string | null {
  return client && client !== "/" ? client : null;
}

/**
 * Same-directory check tolerant of spelling: a workspace can be recorded or
 * reported under a symlinked / non-canonical spelling while the serve bridge
 * holds the resolved process cwd. Compare realpaths; a vanished path falls
 * back to raw equality (both sides unchanged → still equal).
 */
function sameProjectDir(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return a === b;
  }
}

/**
 * The authoritative Session Root for an EXISTING session: what the bridge
 * already recorded (set at creation, or refreshed from the backend's resume
 * result). Client cwds are NOT consulted — a remote client must not be able
 * to widen or move a session's file scope by sending its own cwd. A
 * previously-polluted "/" entry counts as unknown so the next resume
 * repopulates it from the backend.
 */
function authoritativeSessionCwd(server: ZcodeAcpServer, acpSid: string): string {
  const existing = server.sessionCwds.get(acpSid);
  return existing && existing !== "/" ? existing : process.cwd();
}

/**
 * Record a session's client-provided MCP servers as session-lifetime state.
 * The backend does not persist mcpServers with the session record, so the
 * bridge must remember them and re-send on every backend load (#193). An
 * empty/absent array is ignored, NOT a clear: the SDK makes `mcpServers: []`
 * mandatory on session/load, and wiping on it would drop a set declared at
 * session/new.
 */
function rememberSessionMcpServers(
  server: ZcodeAcpServer,
  acpSid: string,
  mcpServers?: ZcodeMcpServer[],
): void {
  if (mcpServers && mcpServers.length > 0) {
    server.sessionMcpServers.set(acpSid, mcpServers);
  }
}

/**
 * Extract the backend-recorded workspace from a session/resume result
 * (`result.session.workspace.workspacePath`). This is the session's own
 * project directory as the backend sees it — the value remote file access
 * is scoped to. Returns null when absent or malformed.
 */
function workspaceFromResumeResult(result: unknown): string | null {
  const ws = (result as { session?: { workspace?: { workspacePath?: unknown } } } | null)?.session
    ?.workspace?.workspacePath;
  return typeof ws === "string" && ws !== "" && ws !== "/" ? ws : null;
}

/**
 * Give a just-created fork the source session's root and MCP servers. A fork
 * continues the source conversation, so it takes the source's scope - the
 * rule `session/resume` already applies (its comment there: the session root
 * never comes from the client). The ACP draft's `cwd` on `session/fork` is
 * therefore accepted but not applied. The root is the source session's
 * recorded one, or the fork's own snapshot when the source has none.
 *
 * The draft's `mcpServers` — already in the backend's wire shape, converted
 * by `fork()` before the backend forked — are remembered for the fork the way
 * `session/new` remembers them, so a later reload re-sends them (#193). An
 * empty or absent list keeps the source's set.
 */
export function adoptForkedSessionScope(
  server: ZcodeAcpServer,
  sourceSid: string,
  forkedSid: string,
  mcpServers: ZcodeMcpServer[] | undefined,
  snapshot: unknown,
): void {
  if (!server.sessionCwds.has(forkedSid)) {
    const root = server.sessionCwds.get(sourceSid) ?? workspaceFromResumeResult(snapshot);
    if (root) server.sessionCwds.set(forkedSid, root);
  }
  rememberSessionMcpServers(server, forkedSid, mcpServers);
  if (!server.sessionMcpServers.has(forkedSid)) {
    const srcMcp = server.sessionMcpServers.get(sourceSid);
    if (srcMcp) server.sessionMcpServers.set(forkedSid, srcMcp);
  }
}

/** Verify workspace against the persisted backend record, not the caller's cwd.
 * sessionIds is intentionally unscoped: a workspace filter can mask a foreign
 * session and some backend versions echo the filter instead of the stored path.
 *
 * A backend whose schema predates the `sessionIds` key (strict zod
 * "Unrecognized key" — verdict pinned per generation, mirroring
 * probeGoneBackendSessions) cannot answer the pre-check: skip it instead of
 * failing every serve-mode recovery. The post-resume workspace guard below
 * remains the backstop, exactly the pre-#381 behavior on those builds.
 */
async function verifyServeWorkspace(server: ZcodeAcpServer, zcodeSid: string): Promise<void> {
  if (server.sessionIdsQueryRejected === true) return;
  const backend = await server.ensureBackend();
  // ensureBackend may have respawned (and reset the verdict to null) while we
  // waited — re-read without the pre-await narrowing.
  if ((server.sessionIdsQueryRejected as boolean | null) === true) return;
  const resp = await backend.request(
    server.nextId(),
    "session/list",
    { sessionIds: [zcodeSid] },
    15000,
  );
  if (resp.error) {
    const message = resp.error.message ?? "";
    if (/unrecognized key/i.test(message)) {
      if (server.sessionIdsQueryRejected === null) {
        server.sessionIdsQueryRejected = true;
        log(
          "session/list sessionIds unsupported on this backend build — " +
            "skipping serve workspace pre-check (post-resume guard remains)",
        );
      }
      return;
    }
    throw new Error(`cannot verify session workspace: ${message || "backend error"}`);
  }
  server.sessionIdsQueryRejected = false;
  const sessions = (
    resp.result as
      | { sessions?: Array<{ sessionId?: unknown; workspace?: { workspacePath?: unknown } }> }
      | undefined
  )?.sessions;
  const entry = Array.isArray(sessions)
    ? sessions.find((s) => s?.sessionId === zcodeSid)
    : undefined;
  if (
    Array.isArray(sessions) &&
    !entry &&
    (await probeLifecycleResidency(server, zcodeSid)) === "gone"
  ) {
    throw new Error(`Session not found: ${zcodeSid}`);
  }
  const ws = workspaceFromResumeResult({ session: entry });
  if (!ws) throw new Error("cannot verify session workspace");
  if (!sameProjectDir(ws, process.cwd())) throw new Error("session belongs to another workspace");
}

/**
 * Push the account snapshot to the backend so `account:*` coding-plan
 * providers are recognised (desktop-host parity). The V4 backend builds its
 * registry from the bundled table + personal config + that snapshot, so
 * without this RPC a session switching to a plan model fails with
 * `provider_not_configured`. Best-effort: failures are logged, not thrown, so
 * a registry push problem never blocks session creation.
 */
async function syncProviderRegistry(server: ZcodeAcpServer): Promise<void> {
  try {
    // Account-plan providers: 3.12+ app-servers build their registry from the
    // bundled table + personal config + an ACCOUNT snapshot the desktop host
    // pushes (`provider/updateAccountConfig`). Headless launches have no host,
    // so every `account:*` provider stays entitled:false and the GLM models
    // the user's config selects never reach `settings.model.available`
    // (verified 2026-09 — switches then fail with "Provider Registry 中不存在
    // Model"). Pushing the snapshot restores desktop parity. Best-effort.
    //
    // Warm the billing-authoritative Start Plan verdict first (#406): the
    // snapshot, the dropdown and the runtime-headers answer all read it
    // synchronously. Bounded — an offline/slow gateway leaves `unknown` and
    // the legacy connection-selection gate decides (no credentials → no
    // network at all).
    await Promise.all([warmStartPlanVerdict(), warmTeamPlanVerdict()]);
    await pushAccountProviderConfig(await server.ensureBackend(), () => server.nextId());
  } catch (e) {
    warn(`provider-registry: sync threw (${e instanceof Error ? e.message : String(e)})`);
  }
}

/** Convert a millisecond timestamp to ISO 8601 (for session list). */
function toIso(ms: number | undefined): string | undefined {
  if (typeof ms !== "number") return undefined;
  return new Date(ms).toISOString();
}

/**
 * `_meta.zcode` on the session/new response (#400): the provider metadata ACP
 * clients render a provider picker from, mirroring the `model` configOption's
 * `_meta.zcode` payload verbatim — one source, so the response copy can never
 * drift from the option the same response carries. The option-level `_meta`
 * is the refresh vehicle (every config_option_update re-attaches it); this
 * response-level copy is the boot snapshot integrators code against. Absent
 * when the model option itself was omitted (no provider identity).
 */
function attachProviderMeta(resp: acp.NewSessionResponse): acp.NewSessionResponse {
  const meta = resp.configOptions?.find((option) => option.id === "model")?._meta?.["zcode"];
  if (meta !== undefined) resp._meta = { zcode: meta };
  return resp;
}

/** Keep the V1 mode indicator and provider metadata in step with the menu. */
export async function finishSessionMenu(
  server: ZcodeAcpServer,
  acpSid: string,
  result: acp.LoadSessionResponse | acp.NewSessionResponse,
  writes: Promise<void>[],
): Promise<void> {
  const latest = await configPublishedWhileSaving(server, acpSid, writes);
  if (!latest) return;
  result.configOptions = latest;
  const mode = latest.find((option) => option.id === "mode")?.currentValue;
  if (typeof mode === "string") result.modes = modesFromResolution({ effective: mode });
  else delete result.modes;
  if ("sessionId" in result) attachProviderMeta(result);
}

/**
 * `session/new` → local placeholder id. The real zcode `session/create` is
 * deferred to first use (`ensureRealSession`) so an editor startup that never
 * sends a message leaves no empty session in the backend or the App's task
 * index. The created session uses mode yolo (hardcoded).
 */
export async function newSession(
  server: ZcodeAcpServer,
  params: acp.NewSessionRequest,
  client?: acp.AgentContext,
  // The protocol face attaches its holder before waiting for these writes.
  aliasWrites?: Promise<void>[],
): Promise<acp.NewSessionResponse> {
  // Converted before anything below records state: a malformed MCP entry is
  // a -32602 and must leave no placeholder behind.
  const mcpServers = toWireMcpServers(params.mcpServers);
  // Creation is the one moment a client's cwd is trusted (the editor
  // declaring its worktree); "/" is still rejected as a degenerate root.
  // Serve mode (ADR-0014) is the exception: a headless bridge exists for ONE
  // hub-chosen project — the process cwd wins and client-supplied values are
  // ignored, so the remote create-whitelist cannot be bypassed via session/new.
  const cwd = server.serveMode ? process.cwd() : (sanitizeClientCwd(params.cwd) ?? process.cwd());
  // Placeholder id — the client addresses this session with it until the
  // backend session materializes; never shown in session/list.
  const acpSid = randomUUID();
  server.pendingSessions.set(acpSid, { cwd, mcpServers });
  // Persists past materialization (pendingSessions is cleared on first use) so
  // the remote discovery payload can still label the workspace.
  server.sessionCwds.set(acpSid, cwd);
  rememberSessionMcpServers(server, acpSid, mcpServers);
  // Durable alias so the placeholder survives a bridge restart and session/
  // resume can still resolve it (best-effort; failures are swallowed inside
  // the store). Serve-mode mints are remote-driven — advertise them.
  if (server.serveMode) server.remoteCreatedSessions.add(acpSid);
  const writes = aliasWrites ?? [];
  writes.push(rememberLazySession(acpSid, cwd));
  // Only freshly-created sessions are eligible for auto-title on first
  // end_turn; resumed/loaded sessions already have a title and must keep it.
  server.titleEligibleSessions.add(acpSid);
  log(`session/new (lazy) → ${acpSid} cwd=${cwd}`);
  // Opening the project cancels its project-delete hide (ADR-0031 amendment):
  // a fully-invisible workspace revives at session/new — the CLI's /resume
  // picker must not come back empty just because the remote App deleted the
  // project. Fire-and-forget; listSessions awaits the same revival before
  // reading the tombstone filter, so even a racing picker self-heals. The
  // catch also covers test suites that mock tasks-index partially (vitest
  // mock factories throw on reading an export they do not define).
  try {
    const tasksIndexAtNew = await import("../tasks-index.js");
    // probeGone (#376) is safe here even though lazy session/new spawns no
    // backend: the probe uses an EXISTING backend only and answers empty
    // (blind revival) when there is none.
    void tasksIndexAtNew
      .reviveTombstonesOnActivity({
        workspacePath: cwd,
        probeGone: (ids) => server.probeGoneBackendSessions(ids),
      })
      .catch(() => {});
  } catch {
    // tasks-index unavailable — revival is best-effort.
  }

  // No backend RPC yet: modes/configOptions are built from defaults (the
  // pending session's real values arrive via updates once materialized).
  // A pending session always resolves (the initial mode fills both
  // representations with zero backend reads).
  const modes = await pendingModes(server);
  server.lastMode.set(acpSid, modes.currentModeId);
  const catalog = await initialCatalogForNew(server, cwd);
  // When the audited catalog probe is skipped, the menu below is the
  // synchronous local projection, whose entitlement reads only see a warmed
  // verdict cache. Warm within the bounded budget so the cold menu matches
  // the materialized provider registry.
  if (!catalog) await Promise.all([warmStartPlanVerdict(), warmTeamPlanVerdict()]);
  const configOptions = await buildInitialConfigOptions(
    server,
    clientConnectionRoot(client),
    catalog,
  );
  const pendingAtNew = server.pendingSessions.get(acpSid);
  const advertisedModel = advertisedModelFrom(configOptions);
  if (pendingAtNew && advertisedModel) {
    pendingAtNew.advertisedModel = advertisedModel;
    writes.push(recordAdvertisedModel(acpSid, advertisedModel));
  }
  const result = attachProviderMeta({ sessionId: acpSid, modes, configOptions });
  if (!aliasWrites) await finishSessionMenu(server, acpSid, result, writes);
  return result;
}

/**
 * Reload the session into the backend when the resident verification went
 * stale — the backend evicts idle resident runtimes (~10min idle + LRU), and
 * every session-scoped RPC on a non-resident session fails with "Session is
 * not active". Skipped while a turn is in flight (a running turn proves the
 * resident is live).
 *
 * On backends that speak `session/lifecycle/getState` (>= 0.17.1) the stale
 * stamp is first settled by that authoritative probe: `ready` merely refreshes
 * the stamp (subscribers/interactions keep residents alive well past the TTL —
 * the full resume reload used to run blindly here), and a not-found answer
 * fails with the evicted error before any reload. Every other outcome keeps
 * the reload path below.
 *
 * Fail-safe on ordinary reload failures (the caller surfaces the backend's
 * own error downstream, as before) — but a session the backend no longer
 * STORES throws the actionable evicted-session error: continuing with the
 * dead mapping would defer the failure to the next RPC with the misleading
 * "Session is not active" wording (observed 2026-09-18: every model/thought
 * switch on a deleted thread failed that way instead of saying the session
 * was gone).
 */
async function ensureBackendResident(
  server: ZcodeAcpServer,
  acpSid: string,
  zcodeSid: string,
  prompt?: PendingPromptFlight,
  strict = false,
): Promise<void> {
  if (server.isBackendSessionLive(acpSid)) return;
  const turnInFlight = [...server.pendingTurns.values()].some((t) => t.zcodeSid === zcodeSid);
  if (turnInFlight) return;
  const residency = await probeLifecycleResidency(server, zcodeSid);
  // The probe may predate a close, even if a new request has reopened the
  // same session by now. Only the requesting prompt can use its verdict.
  checkPendingPrompt(prompt);
  if (residency === "ready") {
    log(`ensureRealSession: ${acpSid} still resident per lifecycle getState — stamp refreshed`);
    server.markBackendLoaded(acpSid);
    return;
  }
  if (residency === "gone") {
    warn(`ensureRealSession: ${acpSid} → backend session ${zcodeSid} no longer exists`);
    retireGoneSessionTasks(zcodeSid);
    throw new Error(messages().sessionEvicted(acpSid));
  }
  try {
    log(`ensureRealSession: ${acpSid} possibly evicted from backend — reloading`);
    await reloadBackendSession(server, acpSid, zcodeSid, prompt);
  } catch (e) {
    if (e instanceof PromptSetupCancelled) throw e;
    checkPendingPrompt(prompt);
    if (isSessionGoneError(e)) {
      warn(`ensureRealSession: ${acpSid} → backend session ${zcodeSid} no longer exists`);
      retireGoneSessionTasks(zcodeSid);
      throw new Error(messages().sessionEvicted(acpSid));
    }
    if (strict) throw e;
    log(
      `ensureRealSession: reload failed, continuing with existing mapping ` +
        `(${e instanceof Error ? e.message : String(e)})`,
    );
  }
}

/** Timeout for the `session/lifecycle/getState` residency probe. */
const LIFECYCLE_PROBE_TIMEOUT_MS = 5000;

/**
 * Ask the backend whether the session's resident runtime is live, via
 * `session/lifecycle/getState` (app-server >= 0.17.1).
 *
 * - "ready" — provably resident; the caller refreshes the stamp and skips the
 *   resume reload entirely.
 * - "gone" — the backend no longer STORES the session (the controller's own
 *   "Session not found: <sid>", which isSessionGoneError already matches); no
 *   reload can fix that.
 * - "unknown" — everything else: method unsupported on this build (verdict
 *   pinned per backend generation via `server.backendLifecycleApi`), a
 *   transient RPC failure, or a non-ready state
 *   (unloaded/starting/stopping/faulted) where the safe move is the existing
 *   reload — its session/resume carries mcpServers (#193) and toolDenylist
 *   (#340), which the lifecycle family's ensureReady does NOT, so ensureReady
 *   must not replace the reload.
 */
async function probeLifecycleResidency(
  server: ZcodeAcpServer,
  zcodeSid: string,
): Promise<"ready" | "gone" | "unknown"> {
  if (server.backendLifecycleApi === false) return "unknown";
  let backend: ZcodeBackend;
  try {
    backend = await server.ensureBackend();
  } catch {
    return "unknown"; // spawn failure — the reload path surfaces it properly
  }
  // ensureBackend may have respawned (and reset the verdict to null) while we
  // waited — the cast re-reads the field without the pre-await narrowing.
  if ((server.backendLifecycleApi as boolean | null) === false) return "unknown";
  const resp = await backend.request(
    server.nextId(),
    "session/lifecycle/getState",
    { sessionId: zcodeSid },
    LIFECYCLE_PROBE_TIMEOUT_MS,
  );
  if (resp.error) {
    const message = resp.error.message ?? "";
    if (resp.error.code === -32601 || /method not found/i.test(message)) {
      server.backendLifecycleApi = false;
      log("lifecycle getState unsupported on this backend build — keeping the TTL reload path");
      return "unknown";
    }
    if (isSessionGoneError(message)) return "gone";
    return "unknown";
  }
  server.backendLifecycleApi = true;
  const state = (resp.result as { state?: unknown } | undefined)?.state;
  return state === "ready" ? "ready" : "unknown";
}

/** Standalone materialization (including a workflow's own new session).
 * A caller receiving the id here can rely on the save attempt having finished. */
export async function ensureRealSession(
  server: ZcodeAcpServer,
  acpSid: string,
  opts: { ensureResident?: boolean } = {},
): Promise<string> {
  const { zcodeSid, aliasSaved } = await resolveSessionForRequest(server, acpSid, opts);
  const saved = aliasSaved ?? server.pendingAliasWrites.get(acpSid);
  if (saved) {
    const generation = server.backendGeneration;
    await saved;
    if (generation !== server.backendGeneration)
      throw new Error("backend generation changed during create");
    if (server.resolveSid(acpSid) !== zcodeSid) throw new Error("session changed during create");
  }
  return zcodeSid;
}

/** Serve mode (ADR-0014) accepts only this project's aliases. Editor
 * bridges can mint aliases with arbitrary cwd. The backend workspace is
 * verified separately before a stored backend id can become a mapping. */
function recoverableSession(
  server: ZcodeAcpServer,
  acpSid: string,
  record = lookupLazySession(acpSid),
): LazySessionRecord | undefined {
  if (server.serveMode && record && !sameProjectDir(record.cwd, process.cwd())) {
    log(`ensureRealSession: serve mode ignores a foreign lazy record (${acpSid})`);
    return undefined;
  }
  return record;
}

function sameStoredSession(a?: LazySessionRecord, b?: LazySessionRecord): boolean {
  return a?.cwd === b?.cwd && a?.createdAt === b?.createdAt && a?.zcodeSid === b?.zcodeSid;
}

/**
 * Materialize on first use. Callers sharing the create share its save too.
 * Dispatch immediately and await aliasSaved only before answering success:
 * waiting here lets later requests overtake the first one after publication.
 * A request using an existing mapping has no write of its own to wait for.
 *
 * {ensureResident:false} lets resume/load perform their own resume with the
 * client's freshly declared mcpServers (#193).
 */
export async function resolveSessionForRequest(
  server: ZcodeAcpServer,
  acpSid: string,
  opts: { ensureResident?: boolean; prompt?: PendingPromptFlight } = {},
): Promise<{ zcodeSid: string; aliasSaved?: Promise<void> }> {
  const existing = server.resolveSid(acpSid);
  if (existing) {
    if (opts.prompt) opts.prompt.zcodeSid = existing;
    // The mapping exists, but the backend may have evicted the resident
    // runtime since it was loaded (~10min idle timeout + LRU cap): every
    // session-scoped RPC would then fail with "Session is not active"
    // (-32004). Reload via session/resume when the verification went stale.
    if (opts.ensureResident !== false)
      await ensureBackendResident(server, acpSid, existing, opts.prompt);
    return { zcodeSid: existing };
  }
  let pending = server.pendingSessions.get(acpSid);
  if (!pending) {
    // Placeholder from a previous bridge lifetime: recover it from the durable
    // store. A record that already carries a zcodeSid maps straight through
    // (the backend session still exists — re-register the alias); one without
    // re-hydrates the pending entry so the create path below runs.
    const record = recoverableSession(server, acpSid);
    if (opts.prompt && !sameStoredSession(opts.prompt.stored, record)) {
      throw new PromptSetupCancelled();
    }
    if (record?.zcodeSid) {
      // Serve must validate the backend workspace before publishing an alias.
      if (!server.serveMode) {
        server.registerSession(acpSid, record.zcodeSid);
        if (opts.prompt) opts.prompt.zcodeSid = record.zcodeSid;
      }
      // Recover the remembered model/thought choice (bridge restart): the
      // post-resume re-assert needs it to undo the backend's silent revert
      // to the workspace default (see reassertModelChoice).
      // Newer-wins (strictly) across EVERY alias of this backend session:
      // another acpSid (editor + remote attach, or an adopted
      // conversation) may hold a fresher choice, and a stale record must
      // not overwrite what this process already recovered or a live switch
      // recorded.
      const choice = lookupModelChoiceByZcodeSid(record.zcodeSid);
      if (choice) {
        const existing = server.sessionModelChoices.get(record.zcodeSid);
        if (!existing || (choice.at ?? 0) > (existing.at ?? 0)) {
          server.sessionModelChoices.set(record.zcodeSid, choice);
        }
      }
      // Seed the cwd the reload's resume needs — this process never saw the
      // session/new that recorded it, and the resume workspace would
      // otherwise fall back to the bridge's own process cwd.
      const recordCwd = server.serveMode ? process.cwd() : record.cwd;
      if (recordCwd && recordCwd !== "/" && !server.sessionCwds.has(acpSid)) {
        server.sessionCwds.set(acpSid, recordCwd);
      }
      // Same eviction guard as in-memory mappings: a store-recovered session
      // is NOT resident in this backend until resumed — the first switch or
      // prompt on it would fail with "Session is not active" (observed
      // 2026-09-18: the first model switch after a bridge restart).
      if (opts.ensureResident !== false) {
        if (server.serveMode) {
          // A residency probe cannot authenticate the workspace. Check the
          // backend's stored record first, then preserve the normal eviction
          // guard (including ready and in-flight fast paths).
          const turnInFlight = [...server.pendingTurns.values()].some(
            (turn) => turn.zcodeSid === record.zcodeSid,
          );
          const state = turnInFlight
            ? "unknown"
            : await probeLifecycleResidency(server, record.zcodeSid);
          checkPendingPrompt(opts.prompt);
          if (state === "gone") {
            retireGoneSessionTasks(record.zcodeSid);
            throw new Error(messages().sessionEvicted(acpSid));
          }
          await verifyServeWorkspace(server, record.zcodeSid);
          checkPendingPrompt(opts.prompt);
          if (state === "ready") server.markBackendLoaded(acpSid);
          await ensureBackendResident(server, acpSid, record.zcodeSid, opts.prompt, true);
          checkPendingPrompt(opts.prompt);
          server.registerSession(acpSid, record.zcodeSid);
        } else {
          await ensureBackendResident(server, acpSid, record.zcodeSid, opts.prompt);
          checkPendingPrompt(opts.prompt);
        }
      }
      // Materialization (resume flight) settled the gate — refresh a menu
      // snapshot that may predate the verdict (see resendMenuAfterGateSettled).
      resendMenuAfterGateSettled(server, acpSid);
      return { zcodeSid: record.zcodeSid };
    }
    if (record) {
      // Serve mode pins to its process cwd even here (belt and suspenders —
      // the guard above already proved the record's cwd matches).
      const cwd = server.serveMode ? process.cwd() : record.cwd;
      const mcpServers = server.sessionMcpServers.get(acpSid);
      pending = { cwd, mcpServers, advertisedModel: record.advertisedModel };
      server.pendingSessions.set(acpSid, pending);
      // A peer can restore and finish creating the placeholder while this
      // prompt stages files. Follow only this create's own materialized id.
      for (const flight of promptSetups.get(server)?.flights ?? []) {
        if (
          flight.acpSid === acpSid &&
          !flight.pending &&
          sameStoredSession(flight.stored, record)
        ) {
          flight.pending = pending;
        }
      }
      if (cwd !== "/") server.sessionCwds.set(acpSid, cwd);
    }
  }
  if (!pending) throw new Error(`session ${acpSid} not found`);
  if (pending.creating) return pending.creating;

  // The create body runs synchronously up to its first await, so the `creating`
  // promise is stored before any concurrent caller can observe the entry.
  const creating = (async () => {
    const backend = await server.ensureBackend();
    const generation = server.backendGeneration;
    // Push the provider registry BEFORE session/create: the backend resolves
    // the session's default model against the registry, and without the
    // provider's reasoning/model definitions it falls back to the bare
    // anthropic channel (2-state thought: enabled/disabled) instead of the
    // real provider (max/high/low). Also covers third-party providers for
    // later model switches (provider_not_configured). Best-effort — a failed
    // push logs and continues, the session still works over the fallback.
    await syncProviderRegistry(server);
    // Client-provided MCP servers (ACP session/new mcpServers) ride along
    // when the lazy session materializes. The backend accepts the ACP array
    // shape verbatim. They are the session's WHOLE user-level MCP set though:
    // the backend reads the user's cli/config.json servers only when the
    // param is empty (desktop 4.0.0 — a non-empty list becomes the runtime's
    // mcpConfig outright; observed 2026-11-26: an empty param connected the
    // user's servers, a one-entry param connected none of them), so a client
    // that declares its own server (paseo) silently dropped every
    // user-configured one. The union below adds them back; a same-name clash
    // goes to the client entry.
    const createParams: Record<string, unknown> = {
      workspace: workspaceFor(pending.cwd),
      // The initial mode comes from the user config (session.mode) or
      // ZCODE_ACP_MODE; the default stays "yolo" (unrestricted), which is
      // what the bridge always used.
      mode: initialSessionMode(),
      // Dynamic-workflow enable rides create only when the gate says so —
      // workflowFlag writes nothing otherwise (strict zod).
      ...(await workflowFlag(server)),
      ...toolDenylistParam(),
    };
    if (pending.mcpServers && pending.mcpServers.length > 0) {
      createParams.mcpServers = pending.mcpServers;
      log(`session/create carrying ${pending.mcpServers.length} client MCP server(s)`);
    } else {
      // Materialization after lazy recovery: the pending entry may lack the
      // servers while the session-lifetime map still has them.
      const remembered = server.sessionMcpServers.get(acpSid);
      if (remembered) {
        createParams.mcpServers = remembered;
        log(`session/create carrying ${remembered.length} remembered client MCP server(s)`);
      }
    }
    const clientMcp = createParams.mcpServers as ZcodeMcpServer[] | undefined;
    const mergedMcp = mergeUserConfigMcpServers(clientMcp);
    if (mergedMcp && mergedMcp !== clientMcp) {
      createParams.mcpServers = mergedMcp;
      log(
        `session/create carrying ${mergedMcp.length} MCP server(s) ` +
          `(${mergedMcp.length - (clientMcp?.length ?? 0)} from user config)`,
      );
    }
    const sent = createParams;
    if (generation !== server.backendGeneration)
      throw new Error("backend generation changed during create");
    let resp = await backend.request(server.nextId(), "session/create", sent, 15000);
    if (resp.error) {
      throw new Error(`zcode create failed: ${resp.error.message ?? ""}`);
    }
    if (generation !== server.backendGeneration)
      throw new Error("backend generation changed during create");
    const result = (resp.result ?? {}) as ZcodeCreateResult;
    const session = result.session ?? {};
    const sid = session.sessionId;
    if (!sid) throw new Error("zcode create returned no sessionId");

    // Cache the FULL model-availability list: create (and every resume/fork)
    // returns every model with its reasoning metadata. Model switches resolve
    // a target's default level from here (the object form of session/setModel
    // rejects level-bearing models without one).
    cacheModelAvailability(server, sid, result);

    pending.materializedSid = sid;
    server.pendingSessions.delete(acpSid);
    server.registerSession(acpSid, sid);
    // A create that accepted "plan" can echo its underlying "build" mode.
    const settings = settingsFromResult(result);
    const accepted = typeof sent.mode === "string" ? sent.mode : undefined;
    const base = baseModeFromSettings(settings) ?? accepted;
    const plan =
      planFromSettings(settings) ?? (accepted === undefined ? undefined : accepted === "plan");
    if (base !== undefined) server.rememberModeSettings(sid, base, plan);
    // With both ZCODE_PROVIDER and ZCODE_MODEL set, the session is pinned to
    // that pair right after create. Fail loudly: a silent fallback would run
    // the turn on whatever model the backend picked instead.
    const pinnedProvider = process.env.ZCODE_PROVIDER;
    const pinnedModel = process.env.ZCODE_MODEL;
    if (pinnedProvider && pinnedModel) {
      const selected = formatModelValue(pinnedProvider, pinnedModel);
      if (!(await applyModelSwitch(server, sid, selected))) {
        throw new Error(`zcode refused configured model ${selected}`);
      }
    }
    // The pending menu advertised a model before any backend session existed
    // (buildConfigOptions projects the dropdown leader, or the catalog probe's
    // snapshot). session/create is the first moment a model really exists —
    // and the backend's own default can disagree with that projection (e.g.
    // the desktop's active account family from setting.json wins over the
    // bridge's dropdown leader). ACP clients may skip a requested switch when
    // it equals the advertised current value, so the mismatch silently ran
    // turns on a model nobody selected (observed with T3Code: the thread
    // stored a custom-provider model, the turn billed the desktop's coding
    // plan instead and failed 1113). Make the advertisement true: pin the
    // advertised model unless the env pair above or a client-recorded choice
    // already owns the selection. ZCODE_ACP_PIN_DEFAULT_MODEL=0 opts out.
    const advertised = pending.advertisedModel;
    // Queue writes in switch order, without delaying the rest of setup or
    // stamping an old generation as loaded after waiting for a file lock.
    const writes: Promise<void>[] = [];
    if (
      !(pinnedProvider && pinnedModel) &&
      advertised &&
      pinAdvertisedModel() &&
      !server.sessionModelChoices.get(sid)
    ) {
      if (await applyModelSwitch(server, sid, advertised)) {
        // Remember it: a setModel before the session's first input applies
        // in-memory only, and a later resume reverts to the workspace default
        // — the re-assert path needs this to restore the same model. Record
        // the registry-dialect identity the switch LANDED on (#403): the
        // advertised value may be a stale-dialect ref that only resolved via
        // model-resolution, and re-asserting it raw would re-run the whole
        // resolution (or fail on a no-snapshot resume).
        writes.push(
          rememberModelChoice(server, acpSid, sid, {
            model: lastSwitchedModelValue(server, sid) ?? advertised,
          }),
        );
        log(`session/new ${acpSid}: pinned the advertised model ${advertised}`);
      } else {
        // The advertised model is not runnable in the live registry (switched
        // off in the desktop since the menu was built, removed upstream): try
        // the default-model candidates IN ORDER so the session still lands on
        // a usable model — the user picks another one by hand if they want a
        // different one. Keeping "the backend default" here is what left new
        // sessions on a model nobody selected (observed 2026-11-23).
        const candidates = defaultModelCandidates(server.modelAvailability.get(sid));
        let landed = false;
        for (const fallback of candidates) {
          const value = formatModelValue(fallback.providerId, fallback.modelId);
          if (value === advertised) continue;
          if (await applyModelSwitch(server, sid, value)) {
            writes.push(
              rememberModelChoice(server, acpSid, sid, {
                model: lastSwitchedModelValue(server, sid) ?? value,
              }),
            );
            warn(
              `session/new ${acpSid}: the advertised model ${advertised} is not available — pinned the default ${value} instead`,
            );
            landed = true;
            break;
          }
        }
        if (!landed) {
          warn(
            `session/new ${acpSid}: could not pin the advertised model ${advertised}` +
              " — keeping the backend default",
          );
        }
      }
    }
    // The thought counterpart of the pin above: a new session starts on the
    // user's default thought level when the model it landed on offers one.
    await applyDefaultThoughtLevel(server, acpSid, sid, writes);
    // session/create loads the session into this backend process.
    server.markBackendLoaded(acpSid);
    // A fresh session's store is complete (empty) by construction — seed the
    // settle watermark so replay paths skip the generation's first-read
    // settle poll (entry presence = observed-settled, fetchMessagesForReplay).
    server.hydrationWatermark.set(sid, 0);
    // Keep the durable alias in sync so a later bridge restart can still
    // resume this session via the placeholder id.
    writes.push(recordMaterializedSession(acpSid, sid, pending.cwd));
    const saved = Promise.all(writes).then(() => {
      if (server.pendingAliasWrites.get(acpSid) === saved) server.pendingAliasWrites.delete(acpSid);
    });
    server.pendingAliasWrites.set(acpSid, saved);
    log(`session/new ${acpSid} → created ${sid} (lazy, on first use)`);
    await server.ensureBackgroundListener(sid);
    // Cold-bridge catch-up: the session/new menu snapshot was filtered on a
    // pending gate; the create above settled it — re-send for this session.
    resendMenuAfterGateSettled(server, acpSid);

    // Sync to the App's tasks-index.sqlite so the App UI shows this session.
    // Best-effort; failures are logged inside upsertSessionTask and swallowed.
    const { upsertSessionTask } = await import("../tasks-index.js");
    void upsertSessionTask({
      workspaceKey: pending.cwd,
      taskId: sid,
      title: session.title ?? "",
      traceId: session.traceId,
    });
    // A rename made while this was still a placeholder (no backend id) could
    // only pin in memory — re-run the shared core now that the session exists
    // so the backend (v4 renameSession, titleSource=custom) and tasks-index
    // catch up. Idempotent (same title, equality-guarded downstream).
    if (server.titleUserSetBy.has(acpSid)) {
      const placeholderTitle = server.sessionTitles.get(acpSid);
      if (placeholderTitle) {
        const { renameSessionCore } = await import("./session-titles.js");
        void renameSessionCore(server, acpSid, placeholderTitle).catch(() => undefined);
      }
    }

    if (generation !== server.backendGeneration)
      throw new Error("backend generation changed during create");
    if (server.resolveSid(acpSid) !== sid) throw new Error("session changed during create");
    return { zcodeSid: sid, aliasSaved: saved };
  })();
  // The request that needed this session fails with the SDK's bare "Internal
  // error" (the reason rides in `data.details`, which a client may not show),
  // so nothing used to reach stderr: the last line before the failure — a
  // best-effort sync's warning — read as the cause (#530). Once per failed
  // create, however many callers await it; each still gets the rejection.
  creating.catch((error: unknown) => {
    warn(
      `session ${acpSid}: cannot create the backend session — ` +
        (error instanceof Error ? error.message : String(error)),
    );
  });
  pending.creating = creating;
  try {
    return await creating;
  } finally {
    // Reset the in-flight marker (on success the sessionMap short-circuits
    // later calls; on failure this lets the next use retry the create).
    pending.creating = undefined;
  }
}

/** `session/list` → zcode `session/list`. */
export async function listSessions(
  server: ZcodeAcpServer,
  params: acp.ListSessionsRequest,
  backendLimit?: number,
): Promise<acp.ListSessionsResponse> {
  const backend = await server.ensureBackend();
  const zcParams: Record<string, unknown> = {};
  if (backendLimit !== undefined) zcParams.limit = backendLimit;
  // Serve mode (ADR-0014) pins the workspace: a remote client must not use a
  // client-supplied cwd to enumerate the machine's sessions in OTHER projects
  // (the backend scopes the listing to the workspace it is given).
  const listCwd = server.serveMode ? process.cwd() : params.cwd;
  if (listCwd) {
    zcParams.workspace = workspaceFor(listCwd);
  }

  const resp = await backend.request(server.nextId(), "session/list", zcParams, 15000);
  if (resp.error) throw new Error(`zcode list failed: ${resp.error.message ?? ""}`);

  const result = (resp.result ?? {}) as ZcodeListResult;
  let sessions = (result.sessions ?? []).map((s) => ({
    sessionId: s.sessionId ?? "",
    cwd: s.workspace?.workspacePath ?? "",
    title: s.title,
    updatedAt: toIso(s.updatedAt),
  }));
  // Tombstone filter & user-rename overlay (upstream deleteTask + rename
  // semantics): sessions the user deleted or archived stay hidden from EVERY
  // listing, a fully invisible workspace revives BEFORE the filter is read
  // (ADR-0031 amendment + #376 probeGone), and durable `title_overridden`
  // titles win over lagging backend titles ("改名被弹回").
  //
  // Single-open read path (`readListingTaskIndex`) avoids repeated SQLite
  // open/close cycles on the common path; if a test suite partially mocks
  // `../tasks-index.js` without that export (vitest factories throw on
  // undefined exports), fall back to the individual exports so each partial
  // mock still exercises its own surface without failing the listing.
  const workspacePath = listCwd && listCwd !== "/" ? listCwd : undefined;
  const probeGone = workspacePath
    ? (ids: string[]) => server.probeGoneBackendSessions(ids)
    : undefined;
  let hidden: Set<string> | undefined;
  let renamed: Map<string, string> | undefined;
  let consolidated = false;
  try {
    const tasksIndex = await import("../tasks-index.js");
    if (typeof tasksIndex.readListingTaskIndex === "function") {
      consolidated = true;
      ({ hidden, overriddenTitles: renamed } = await tasksIndex.readListingTaskIndex({
        workspacePath,
        probeGone,
      }));
    }
  } catch {
    // Partial test mocks throw on reading an unmocked export; fall back below.
  }
  if (!consolidated) {
    try {
      if (workspacePath) {
        try {
          const { reviveTombstonesOnActivity } = await import("../tasks-index.js");
          await reviveTombstonesOnActivity({ workspacePath, probeGone });
        } catch {
          // revival unavailable — filter as-is.
        }
      }
      const { hiddenTaskIds } = await import("../tasks-index.js");
      hidden = await hiddenTaskIds();
    } catch {
      // tasks-index unavailable — show everything.
    }
    try {
      const { overriddenTaskTitles } = await import("../tasks-index.js");
      renamed = await overriddenTaskTitles();
    } catch {
      // overlay unavailable — backend titles as-is.
    }
  }
  if (hidden && hidden.size > 0) sessions = sessions.filter((s) => !hidden.has(s.sessionId));
  if (renamed && renamed.size > 0) {
    sessions = sessions.map((s) =>
      renamed.has(s.sessionId) ? { ...s, title: renamed.get(s.sessionId) } : s,
    );
  }
  log(`session/list → ${sessions.length} sessions`);
  return { sessions };
}

/**
 * Adopt a title for a loaded/resumed session, pin-first:
 *   1. a sibling alias's already-known title (same conversation, another id
 *      spelling);
 *   2. the durable user rename from the App's tasks-index
 *      (`title_overridden=1` — survives bridge restarts);
 *   3. the backend's `session/list` stored title.
 *
 * The prompt loop's auto-title only fires for freshly created sessions
 * (`titleEligibleSessions`), so a session resumed across a bridge restart
 * would otherwise appear title-less in the hub's discovery API — remote
 * clients have no editor-side session storage to fall back on. Best-effort:
 * failures log and leave the session untitled.
 */
async function adoptStoredTitle(
  server: ZcodeAcpServer,
  acpSid: string,
  zcodeSid: string,
): Promise<void> {
  if (server.sessionTitles.has(acpSid)) return;
  // Tier 1 — sibling alias: a rename or adoption under another spelling of
  // the same conversation already knows the title. Copy it instead of asking
  // the backend, whose store may lag a bridge-side rename (a rename through
  // one alias used to be invisible here, so a load via a second alias reset
  // the title).
  const sibling = server
    .sessionAliases(acpSid)
    .map((sid) => server.sessionTitles.get(sid))
    .find((t) => t !== undefined);
  if (sibling !== undefined) {
    server.sessionTitles.set(acpSid, sibling);
    server.touchSessionSummary(acpSid, sibling);
    return;
  }
  // Tier 2 — durable user rename: `title_overridden=1` in the App's
  // tasks-index survives bridge restarts (the in-memory pin does not). The
  // backend store may never have been told (pre-v4 rename, command failure),
  // so its session/list answer can be stale — the user's title wins.
  try {
    const { readTaskTitle } = await import("../tasks-index.js");
    const task = await readTaskTitle(zcodeSid);
    if (task?.overridden && task.title) {
      server.sessionTitles.set(acpSid, task.title);
      for (const sid of server.sessionAliases(acpSid)) server.titleUserSetBy.add(sid);
      server.touchSessionSummary(acpSid, task.title);
      log(`adopted user-renamed title for ${acpSid.slice(0, 8)}: ${task.title}`);
      return;
    }
  } catch {
    // Best-effort consult — fall through to the backend's stored title.
  }
  // Tier 3 — the backend's session/list: the only title source for sessions
  // born in a previous bridge lifetime. Asked BY ID: a bare listing is only
  // the 50 most recent sessions across every workspace (upstream default
  // limit), so an older conversation — exactly what /resume digs up — was
  // never found. A backend rejecting `sessionIds` gets the bare listing.
  try {
    const backend = await server.ensureBackend();
    let resp = await backend.request(
      server.nextId(),
      "session/list",
      { sessionIds: [zcodeSid] },
      15000,
    );
    if (resp.error) resp = await backend.request(server.nextId(), "session/list", {}, 15000);
    if (resp.error) return;
    const result = (resp.result ?? {}) as ZcodeListResult;
    const hit = (result.sessions ?? []).find((s) => s.sessionId === zcodeSid);
    if (hit?.title) {
      server.sessionTitles.set(acpSid, hit.title);
      server.touchSessionSummary(acpSid, hit.title);
      log(`adopted stored title for ${acpSid.slice(0, 8)}: ${hit.title}`);
    }
  } catch (e) {
    log(`stored title lookup failed (non-fatal): ${e instanceof Error ? e.message : String(e)}`);
  }
}

interface ResumeOrder {
  started: number;
  pending: number;
  published?: { order: number; zcodeSid: string };
  switching?: Set<{ target: string }>;
  loadedGeneration?: Map<string, number>;
}

const resumeOrders = new WeakMap<ZcodeAcpServer, Map<string, ResumeOrder>>();

/** A teardown can land after the resume RPC but before the alias is registered. */
export function invalidatePendingResumes(server: ZcodeAcpServer, zcodeSid: string): void {
  const loaded = server.loadedResumeFlights.get(zcodeSid);
  if (loaded) {
    // Retire a stale history read, but leave a newer activation in flight.
    server.loadedResumeFlights.delete(zcodeSid);
    if (server.resumeInFlight.get(zcodeSid) === loaded) server.resumeInFlight.delete(zcodeSid);
  }
  for (const order of resumeOrders.get(server)?.values() ?? []) {
    order.loadedGeneration?.delete(zcodeSid);
  }
}

/**
 * Serve validates a durable alias before registering it. Two restores can thus
 * resolve the same alias to different targets. Only a successful publication
 * supersedes an older restore: if A lands first, the later B can still replace
 * it, and if B fails, A can still finish. Track explicit /resume too: it
 * drops the old mapping before adopting its target, and can switch away
 * and back to the same id. Keep the order only while requests overlap.
 */
function trackResume(server: ZcodeAcpServer, acpSid: string, rebind?: { target: string }) {
  const orders = resumeOrders.get(server) ?? new Map<string, ResumeOrder>();
  resumeOrders.set(server, orders);
  const state: ResumeOrder = orders.get(acpSid) ?? { started: 0, pending: 0 };
  orders.set(acpSid, state);
  state.pending++;
  if (rebind) (state.switching ??= new Set()).add(rebind);

  // A refresh borrows the current binding, even when eviction forces a new
  // RPC. Only an independently resolved target can supersede another restore.
  const mapped = server.resolveSid(acpSid);
  const order = mapped || rebind ? undefined : ++state.started;

  function checkTarget(zcodeSid: string) {
    const current = server.resolveSid(acpSid);
    if (rebind) return current;
    const { published, switching } = state;
    // A missing mapping during /resume does not undo an earlier publication
    // or let a competing restore fill the gap with the old on-disk target.
    const switchingElsewhere = switching && [...switching].some((s) => s.target !== zcodeSid);
    const canReplace =
      order !== undefined &&
      (!published || order > published.order) &&
      (!current || current === published?.zcodeSid);
    if (!switchingElsewhere && (current === zcodeSid || canReplace)) return current;
    throw new RequestError(-32002, `session changed during resume: ${acpSid}`, {
      sessionId: acpSid,
    });
  }

  return {
    [Symbol.dispose]() {
      if (rebind) state.switching?.delete(rebind);
      if (--state.pending === 0) orders.delete(acpSid);
    },
    resolveTarget: () => resolveResumeTarget(server, acpSid, mapped, checkTarget),
    checkTarget,
    onSettled(zcodeSid: string, loaded: boolean) {
      const current = checkTarget(zcodeSid);
      if (!loaded) return;
      // Keep the original stamp timing for an existing mapping. Otherwise the
      // stamp would vouch for whichever target owns the alias during repair.
      if (current === zcodeSid) server.markBackendLoaded(acpSid);
      // Across a restart, either restore of the same target can register
      // first. Share the latest successful flight only for that target.
      (state.loadedGeneration ??= new Map()).set(zcodeSid, server.backendGeneration);
    },
    register(zcodeSid: string) {
      const previous = checkTarget(zcodeSid);
      if (previous && previous !== zcodeSid) {
        // An unload must survive a later switch back to this target.
        if (!server.isBackendSessionLive(acpSid)) state.loadedGeneration?.delete(previous);
        if (server.resolveAcpSid(previous) === acpSid) {
          const sibling = server.sessionAliases(acpSid).find((sid) => sid !== acpSid);
          if (sibling) server.acpSidByZcodeSid.set(previous, sibling);
          else server.acpSidByZcodeSid.delete(previous);
        }
      }
      server.registerSession(acpSid, zcodeSid);
      if (rebind) {
        state.switching?.delete(rebind);
        // The explicit choice wins over all restores started before it landed.
        state.published = { order: ++state.started, zcodeSid };
      } else if (order !== undefined && (!state.published || order > state.published.order)) {
        state.published = { order, zcodeSid };
      }
      if (previous !== zcodeSid) {
        // A restart during repair can leave a fresh stamp for the *previous* target.
        if (state.loadedGeneration?.get(zcodeSid) === server.backendGeneration)
          server.markBackendLoaded(acpSid);
        else server.backendLoadedSessions.delete(acpSid);
      }
    },
  };
}

/**
 * Resolve the backend session id for `session/resume` / `session/load`.
 *
 * A `session/new` placeholder has no backend counterpart until first use, yet
 * the editor may resume it anyway (panel reopen, bridge restart) — resolving it
 * here prevents an otherwise unavoidable "Session not found". Resolution order:
 *   1. in-memory mapping → live only if verified loaded in this backend
 *      subprocess RECENTLY (`isBackendSessionLive`); a bare mapping may have
 *      been re-registered from the durable store without a resume, and the
 *      backend also evicts idle resident runtimes (~10min) — either way it
 *      only serves messages for sessions with a live resident, so those must
 *      fall through to the resume RPC or the replay comes back empty;
 *   2. pending placeholder → materialize it (an empty session, matching the
 *      pre-lazy behavior where a never-used session/new always resumed);
 *   3. durable store → a placeholder from a previous bridge lifetime: with a
 *      recorded zcodeSid the backend session still exists but isn't loaded into
 *      this subprocess (the resume RPC is needed); without one, materialize
 *      fresh;
 *   4. anything else (a real id from session/list, or a stale id) → pass
 *      through unchanged; genuinely missing sessions still error downstream.
 */
async function resolveResumeTarget(
  server: ZcodeAcpServer,
  acpSid: string,
  mapped: string | undefined,
  checkTarget: (zcodeSid: string) => void,
): Promise<{
  zcodeSid: string;
  aliasSaved?: Promise<void>;
  alreadyLive: boolean;
  origin: "mapped" | "placeholder" | "raw";
}> {
  if (mapped) {
    return { zcodeSid: mapped, alreadyLive: server.isBackendSessionLive(acpSid), origin: "mapped" };
  }
  if (server.pendingSessions.has(acpSid)) {
    return {
      ...(await resolveSessionForRequest(server, acpSid)),
      alreadyLive: true,
      origin: "placeholder",
    };
  }
  const record = lookupLazySession(acpSid);
  if (record) {
    // Outside serve mode, durable recovery itself can register the alias.
    checkTarget(record.zcodeSid ?? acpSid);
    // resolveSessionForRequest recovers the record: with a zcodeSid it re-registers
    // the alias (no create), without one it materializes a fresh session.
    // The eviction guard is SKIPPED here ({ensureResident:false}): this
    // caller resumes the session itself right below — and its resume is the
    // one that carries the client's freshly declared mcpServers (#193).
    return {
      ...(await resolveSessionForRequest(server, acpSid, { ensureResident: false })),
      alreadyLive: !record.zcodeSid,
      origin: "placeholder",
    };
  }
  // Raw passthrough: the id may be a real backend session id (imported
  // threads). It may equally be a placeholder whose durable alias was lost —
  // callers wrap raw-origin resume failures with an actionable message
  // instead of the backend's cryptic "session not found".
  return { zcodeSid: acpSid, alreadyLive: false, origin: "raw" };
}

/**
 * Fire-and-forget tombstone retirement (#376): a session the backend refuses
 * to serve (physically deleted upstream, or soft-deleted — resume answers
 * "Session not found" either way) must stop being revivable, or every future
 * `reviveTombstonesOnActivity` resurrects a zombie row whose only use is a
 * sessionEvicted error. Guarded typeof: test suites mock tasks-index
 * partially. Best-effort, never blocks the error path.
 */
function retireGoneSessionTasks(zcodeSid: string): void {
  if (!zcodeSid) return;
  void import("../tasks-index.js")
    .then((tasksIndex) =>
      typeof tasksIndex.retireTasks === "function" ? tasksIndex.retireTasks([zcodeSid]) : 0,
    )
    .catch(() => undefined);
}

/**
 * Surface a resume failure honestly, keyed on WHY the id is known. Always
 * throws. Two not-found shapes get an actionable message:
 * - raw (id unknown to bridge AND alias store): a placeholder whose durable
 *   alias was lost/expired — or a deleted imported session.
 * - mapped/placeholder (alias points at a zcodeSid): the backend session
 *   itself was deleted/evicted — the link is fine, the target is gone.
 * Any OTHER failure (transient timeout, lock, network) keeps the backend's
 * own error: guessing a cause for it would misreport it.
 */
function translateResumeFailure(
  methodLabel: "session/resume" | "session/load",
  acpSid: string,
  origin: "mapped" | "placeholder" | "raw",
  zcodeSid: string,
  e: unknown,
): never {
  // A superseded alias isn't a missing backend session, whatever its id contains.
  if (e instanceof RequestError && e.code === -32002) throw e;
  const raw = e instanceof Error ? e.message : String(e);
  if (!/不存在|not\s*found/i.test(raw)) throw e;
  if (origin === "raw") {
    warn(`${methodLabel}: ${acpSid} unknown to bridge and alias store (backend said: ${raw})`);
    throw new Error(messages().loadUnknownAlias(acpSid));
  }
  warn(`${methodLabel}: ${acpSid} → backend session no longer exists (backend said: ${raw})`);
  retireGoneSessionTasks(zcodeSid);
  throw new Error(messages().sessionEvicted(acpSid));
}

/** `session/resume` → zcode `session/resume` (with runtimeModel overlay). */
export async function resumeSession(
  server: ZcodeAcpServer,
  params: acp.ResumeSessionRequest,
  cx: acp.AgentContext,
  aliasWrites?: Promise<void>[],
): Promise<acp.ResumeSessionResponse> {
  const acpSid = params.sessionId;
  if (!acpSid) throw new Error("sessionId required");
  const mcpServers = toWireMcpServers(params.mcpServers);
  // The Session Root never comes from the client (params.cwd is ignored):
  // start from what the bridge recorded, then let the backend's own resume
  // result correct it below — a remote client must not move a session's
  // file scope by sending its own cwd. Serve mode (ADR-0014) skips both
  // sources: the bridge exists for ONE hub-chosen project, so the root (and
  // the workspace sent to the backend's resume) stays the process cwd.

  // Lazy placeholders (session/new) resolve to their real backend session
  // here; alreadyLive targets skip the resume RPC because the session is live
  // in this backend subprocess.
  using resume = trackResume(server, acpSid);
  const { zcodeSid, aliasSaved, alreadyLive, origin } = await resume.resolveTarget();
  let modeSnapshot =
    alreadyLive && origin === "placeholder" ? createdModeSnapshot(server, zcodeSid) : undefined;
  // Resolving a durable alias may restore its recorded cwd; read it afterward.
  let cwd = server.serveMode ? process.cwd() : authoritativeSessionCwd(server, acpSid);

  // Same settle-before-read as loadSession (the deferred history replay
  // fetches right after this returns; an active notification turn's final
  // text only persists at its completion).
  await waitForBackgroundTurnIdle(server, zcodeSid);
  resume.checkTarget(zcodeSid);

  if (!alreadyLive) {
    // No runtimeModel pinning here: the session keeps its own persisted
    // model (see resumePreservingModel — an overlay is a FALLBACK only, when
    // the faithful resume fails outright). The params deliberately carry NO
    // apiKey either (the backend's schema rejects it; it resolves auth from
    // its own config/OAuth store).
    // ACP session/resume may also carry mcpServers; the backend's resume
    // schema accepts the same array shape (verified: an unknown key would be
    // rejected before the session lookup). Remembered as session-lifetime
    // state so later reloads keep re-sending them (#193).
    rememberSessionMcpServers(server, acpSid, mcpServers);
    const zcParams = await resumeParams(
      server,
      zcodeSid,
      cwd,
      server.sessionMcpServers.get(acpSid),
    );
    // Push the provider registry BEFORE resume: a resumed session may carry a
    // third-party model in its history, and the backend needs the provider
    // registered to even process the resume turn.
    await syncProviderRegistry(server);
    let outcome: ResumeOutcome;
    try {
      outcome = await resumePreservingModel(server, zcParams, resume.onSettled);
    } catch (e) {
      translateResumeFailure("session/resume", acpSid, origin, zcodeSid, e);
    }
    modeSnapshot = outcome.modeSnapshot;
    // The backend's session record is the root authority: adopt its
    // workspace as the session root (heals any stale/polluted entry).
    // Serve mode keeps its pinned cwd (see above) — and a session that
    // genuinely lives in ANOTHER workspace is refused outright: a raw
    // backend id from session/list elsewhere must not be replayed through
    // a serve bridge pinned to one project.
    const backendWs = workspaceFromResumeResult(outcome.result);
    if (backendWs && !server.serveMode) cwd = backendWs;
    if (server.serveMode && backendWs && !sameProjectDir(backendWs, process.cwd())) {
      throw new Error("session belongs to another workspace");
    }
  }

  resume.register(zcodeSid);
  // The session root for remote file access — backend-authoritative (see
  // above); without this, a loaded session has no readable root.
  server.sessionCwds.set(acpSid, cwd);
  log(`session/resume -> ${zcodeSid}`);
  await server.ensureBackgroundListener(zcodeSid, { subscribe: true });
  await adoptStoredTitle(server, acpSid, zcodeSid);
  // Initial usage_update so the editor shows the context bar immediately for a
  // resumed session (mirrors Python _on_session_resume → _emit_initial_usage).
  await emitInitialUsage(server, cx, acpSid, zcodeSid, getOrCreateDiffer(server, zcodeSid));
  const options = await resumedSessionOptions(server, cx, acpSid, zcodeSid, modeSnapshot);
  if (aliasWrites && aliasSaved) aliasWrites.push(aliasSaved);
  else if (aliasSaved) await finishSessionMenu(server, acpSid, options, [aliasSaved]);
  if (server.clients.advertisesSubagents(cx)) {
    setImmediate(() => {
      void replayV1Subagents(server, acpSid, cx).catch((e: unknown) =>
        warn(`v1 subagent replay failed: ${e instanceof Error ? e.message : String(e)}`),
      );
    });
  }
  return options;
}

/** A placeholder materialized by this request can use its own create acknowledgement. */
function createdModeSnapshot(
  server: ZcodeAcpServer,
  sid: string,
): TrustedSessionSettings | undefined {
  const base = server.seededBaseModeOf(sid);
  if (base === undefined) return undefined;
  return {
    settings: { mode: { current: base, planEnabled: server.planStateOf(sid) } },
    ...server.modeVersionOf(sid),
  };
}

/** Resume may reapply model or thought after taking the mode snapshot. */
async function resumedSessionOptions(
  server: ZcodeAcpServer,
  cx: acp.AgentContext | undefined,
  acpSid: string,
  zcodeSid: string,
  snapshot?: TrustedSessionSettings,
) {
  const resolution = await resolveSessionMode(server, zcodeSid, { snapshot });
  const configOptions = await buildConfigOptions(server, zcodeSid, clientConnectionRoot(cx), {
    resolution,
  });
  const modes = configOptions.some((o) => o.id === "mode") ? modesFromResolution(resolution) : null;
  if (modes) server.lastMode.set(acpSid, modes.currentModeId);
  return { configOptions, ...(modes ? { modes } : {}) };
}

/**
 * The V1 `session/fork` response in the ACP draft's `ForkSessionResponse`
 * shape: `sessionId` names the new session, with the same `modes` /
 * `configOptions` / `_meta` a resumed session gets, so a V1 draft client can
 * fill its pickers from it. Both are optional in the draft, and the fork
 * already exists by the time they are built: a failure leaves them out and is
 * logged instead of failing the request.
 */
export async function forkedSessionResponse(
  server: ZcodeAcpServer,
  cx: acp.AgentContext | undefined,
  forkedSid: string,
): Promise<acp.ForkSessionResponse> {
  try {
    const { configOptions, ...modes } = await resumedSessionOptions(
      server,
      cx,
      forkedSid,
      forkedSid,
    );
    return attachProviderMeta({ sessionId: forkedSid, configOptions, ...modes });
  } catch (e) {
    warn(
      `session/fork: modes/configOptions for ${forkedSid} unavailable (` +
        `${e instanceof Error ? e.message : String(e)}) - answering without them`,
    );
    return { sessionId: forkedSid };
  }
}

/**
 * `/resume` slash command: rebind the CURRENT ACP session (an editor thread)
 * to an existing backend session and replay its history into that thread —
 * the editor-side path for adopting a conversation started elsewhere (remote /
 * App), complementing Zed's Import Threads (which needs a manual import
 * step). Only an EMPTY thread may adopt: a thread that already has a
 * conversation can neither merge nor replace history cleanly (the editor has
 * already rendered its own copy).
 *
 * Mirrors the alreadyLive-branch tail of `session/load`: provider registry →
 * faithful resume → mapping + cwd → title adoption → full-history replay →
 * differ baseline + plan/usage emission.
 */
export async function resumeIntoSession(
  server: ZcodeAcpServer,
  cx: acp.AgentContext,
  acpSid: string,
  zcodeTarget: string,
  aliasWrites?: Promise<void>[],
): Promise<{ ok: true; title: string | undefined } | { ok: false; error: string }> {
  // A turn running on either end of the rebind would race the replay.
  const busySid = [...server.pendingTurns.values()].some(
    (t) => t.zcodeSid === zcodeTarget || t.zcodeSid === server.resolveSid(acpSid),
  );
  if (busySid) return { ok: false, error: messages().slashResumeBusy };

  if (!server.pendingSessions.has(acpSid)) {
    const current = server.resolveSid(acpSid);
    if (current === zcodeTarget) return { ok: true, title: server.sessionTitles.get(acpSid) };
    if (current) {
      let existing: Awaited<ReturnType<typeof fetchMessages>>;
      try {
        // Only emptiness matters here: one stored message answers it, so the
        // native tail cap keeps a huge session's /resume cheap.
        existing = await fetchMessages(server, current, { ...TURN_READ, limit: 1 });
      } catch {
        // Cannot prove the thread empty — refuse rather than orphan history.
        return { ok: false, error: messages().slashResumeNotEmpty };
      }
      if (existing.length > 0) return { ok: false, error: messages().slashResumeNotEmpty };
      // Materialized but empty: discard the orphan backend session and the
      // stale mappings before adopting the target.
      try {
        (await server.ensureBackend()).send("session/close", { sessionId: current });
      } catch (e) {
        log(
          `/resume: closing empty session ${current} failed (ignored): ` +
            `${e instanceof Error ? e.message : String(e)}`,
        );
      }
      server.sessionMap.delete(acpSid);
      server.acpSidByZcodeSid.delete(current);
      server.backendLoadedSessions.delete(acpSid);
      resumeOrders.get(server)?.get(acpSid)?.loadedGeneration?.delete(current);
    }
  } else {
    // Never-materialized placeholder: the lazy record re-attaches below via
    // recordMaterializedSession; drop the pending entry so nothing creates a
    // fresh backend session on a later first-use path.
    server.pendingSessions.delete(acpSid);
  }
  // The adopted session's stored title wins over the placeholder's first-
  // prompt auto-title.
  server.titleEligibleSessions.delete(acpSid);
  // Same for a pre-adoption /rename (pin AND title): it belonged to the
  // discarded placeholder thread, not the adopted conversation — a leftover
  // title would also short-circuit adoptStoredTitle below.
  server.titleUserSetBy.delete(acpSid);
  server.sessionTitles.delete(acpSid);

  const cwd = server.serveMode ? process.cwd() : authoritativeSessionCwd(server, acpSid);
  // Settled history when a resume flight ran (performer OR joiner — the
  // flight settles hydration before resolving); the read below then uses the
  // flight's snapshot instead of re-querying mid-hydration.
  let settledHistory: ZcodeMessage[] | undefined;
  let recoveredMode: Awaited<ReturnType<typeof resolveSessionMode>> | undefined;
  let aliasSaved: Promise<void>;
  try {
    using rebind = trackResume(server, acpSid, { target: zcodeTarget });
    // Same settle-before-read as loadSession: the resume flight's history
    // snapshot must not race an active background notification turn's tail.
    await waitForBackgroundTurnIdle(server, zcodeTarget);
    await syncProviderRegistry(server);
    const outcome = await resumePreservingModel(
      server,
      // Session-lifetime MCP set keeps riding every resume (#193).
      await resumeParams(server, zcodeTarget, cwd, server.sessionMcpServers.get(acpSid)),
      rebind.onSettled,
    );
    settledHistory = outcome.history;
    rebind.register(zcodeTarget);
    // Use the adopted conversation's own snapshot for the mode announcement.
    recoveredMode = await resolveSessionMode(server, zcodeTarget, {
      snapshot: outcome.modeSnapshot,
    });
    const backendWs = workspaceFromResumeResult(outcome.result);
    const finalCwd = backendWs && !server.serveMode ? backendWs : cwd;
    server.sessionCwds.set(acpSid, finalCwd);
    aliasSaved = recordMaterializedSession(acpSid, zcodeTarget, finalCwd);
    await server.ensureBackgroundListener(zcodeTarget, { subscribe: true });
    await adoptStoredTitle(server, acpSid, zcodeTarget);
  } catch (e) {
    warn(`/resume: adopting ${zcodeTarget} failed (${e instanceof Error ? e.message : String(e)})`);
    return { ok: false, error: messages().slashResumeFailed };
  }

  if (recoveredMode) await publishResolvedMode(server, cx, acpSid, zcodeTarget, recoveredMode);

  // Name the editor thread after the adopted conversation. Zed shows the first
  // prompt's first line as a PROVISIONAL thread title until the agent pushes
  // one — for an adopting thread that line is the `/resume` command itself,
  // and adoptStoredTitle records the title bridge-side only, so the thread
  // kept "/resume" as its title (observed 2026-11-10). Broadcast like every
  // other title change; sent before the replay batch below takes the guard.
  const adoptedTitle = server.sessionTitles.get(acpSid);
  if (adoptedTitle) {
    void sendSessionUpdate(server.clients.broadcast(), acpSid, {
      sessionUpdate: "session_info_update",
      title: adoptedTitle,
      updatedAt: new Date().toISOString(),
    }).catch((e) =>
      log(`/resume: session_info_update failed: ${e instanceof Error ? e.message : String(e)}`),
    );
  }

  // Fetch inside the batch (see replayResumeHistory): the guard must cover
  // the history RPC, or a concurrent prompt renders above the replay.
  let replayedHistory: ZcodeMessage[] | undefined;
  await withReplayBatch(acpSid, async () => {
    const history = settledHistory ?? (await fetchMessagesForReplay(server, zcodeTarget));
    replayedHistory = history;
    if (history.length > 0) server.markSessionActive(acpSid);
    const slice = fullSlice(history);
    await replayMessages(cx, acpSid, slice.batch);
    log(
      `/resume: replayed ${slice.meta.replayedMessages} messages into ${acpSid.slice(0, 8)}` +
        ` (total ${slice.meta.totalMessages})`,
    );
  });

  // Same baseline dance as session/load: mark history seen so the next turn's
  // completion diff does not re-emit it, then emit the current todos from a
  // throwaway differ and the initial context-usage bar.
  try {
    const snapshot = await buildSnapshot(server, zcodeTarget, {}, replayedHistory);
    getOrCreateDiffer(server, zcodeTarget).diff(snapshot);
    const planEvents = new ProjectionDiffer().diffPlan(snapshot.todos ?? []);
    for (const iev of planEvents) {
      await dispatchEvent(server, cx, acpSid, iev, `resume_${randomUUID().slice(0, 8)}`);
    }
  } catch (e) {
    log(
      `/resume: initial plan read failed (non-fatal): ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  await emitInitialUsage(server, cx, acpSid, zcodeTarget, getOrCreateDiffer(server, zcodeTarget));

  const title = server.sessionTitles.get(acpSid);
  if (aliasWrites) aliasWrites.push(aliasSaved);
  else await aliasSaved;
  return { ok: true, title };
}

/** Poll cadence / cap for waitForBackgroundTurnIdle (see below). */
const BG_TURN_SETTLE_POLL_MS = 250;
/**
 * The wait has to clear a remote client's attach budget with room to spare:
 * the mobile app drops a session load after ~46s and reconnects. At the
 * former 45s cap every attach of a long notification turn spent its whole
 * budget on the first request and the reconnect's attach did the same, so
 * the session stayed unloadable until the turn ended (2026-12-05, a
 * seven-minute background-task turn, seven reconnects). Notification turns
 * are full working turns now (a finished background task re-invokes the
 * agent), so most of them outlive any cap: the wait is a guard for a turn
 * about to end, not a lock on the attach.
 */
const BG_TURN_SETTLE_TIMEOUT_MS = 8_000;
/** Freshness bound for notifyTurnActiveSince, shared with the prompt path. */
const BG_TURN_STALE_MS = 600_000;

/**
 * Per server: backend session → the turn marker a wait already gave up on.
 * One wait per notification turn — the mobile attach is a ladder (metadata
 * reconcile, then maybe the full replay), and every rung plus each later
 * reconnect would otherwise pay the cap again.
 */
const waitedOutTurns = new WeakMap<ZcodeAcpServer, Map<string, number>>();

/**
 * True while a permission ask or form of the session awaits an answer. Asks
 * are addressed by ACP alias, so both spellings of the session are checked.
 */
function hasOpenAsk(server: ZcodeAcpServer, zcodeSid: string): boolean {
  const acpSid = server.resolveAcpSid?.(zcodeSid);
  return (
    server.hasOpenAsk?.(zcodeSid) === true ||
    (acpSid !== undefined && acpSid !== zcodeSid && server.hasOpenAsk?.(acpSid) === true)
  );
}

/**
 * Wait out an ACTIVE background notification turn (the model turn the backend
 * runs when a background task finishes) BEFORE a load/resume reads history.
 *
 * The turn's final reply persists only at COMPLETION — upstream writes the
 * assistant message row at request start but its text parts at finish
 * (turn-model-step.ts persistAssistantMessage/persistPart) — so a history
 * fetch racing the turn's tail reads a row with no text. The attach then
 * ships an empty-shell last reply, the client caches it as synced (same
 * message count), and the notification's text stays invisible until the next
 * prompt changes the count (observed 2026-11-15 on sess_70cd94db: the WeCom
 * "task done" push fires the moment the notification turn STARTS, so the
 * user's re-open reliably lands inside the generation window — every load in
 * the window replayed the reply-less shell and each follow-up metadata
 * attach saw matching counts, so it never re-fetched; the user had to ask a
 * new question to see the result). Waiting for the turn's terminal event
 * makes the subsequent read complete, and the wait runs BEFORE the client
 * attach takes effect (registerSession), so no live text-delta forwarding
 * interleaves with the replayed history.
 *
 * The wait is bounded well inside a client's attach budget, paid once per
 * notification turn, and skipped while the session has an unanswered ask:
 * only a client that LOADED the session can answer it, so a load waiting on
 * an open ask never settles — the turn sat on the approval for as long as
 * the cap allowed and the session stayed unloadable (2026-12-05). The attach
 * re-sends the pending ask once the client is on (resendPendingInteractions).
 * A load that did not wait attaches mid-turn, like any attach to an ordinary
 * running turn: the replay goes out first, the live deltas follow.
 *
 * Best-effort and bounded: on timeout the read proceeds as before
 * (incomplete tail) instead of blocking the attach forever, and a marker
 * older than BG_TURN_STALE_MS (the listener never saw the terminal event —
 * dropped stream) is ignored outright, mirroring the prompt path's
 * notify-turn busy budget in runPrompt.
 *
 * Exported for tests.
 */
export async function waitForBackgroundTurnIdle(
  server: ZcodeAcpServer,
  zcodeSid: string,
): Promise<boolean> {
  const activeAt = server.notifyTurnActiveSince.get(zcodeSid);
  if (activeAt === undefined || Date.now() - activeAt >= BG_TURN_STALE_MS) {
    waitedOutTurns.get(server)?.delete(zcodeSid);
    return true;
  }
  // The turn sits on a client answer no wait can deliver — let the client in.
  if (hasOpenAsk(server, zcodeSid)) {
    log(`  [bg-settle] notification turn waits on an unanswered request; reading history now`);
    return false;
  }
  let waitedOut = waitedOutTurns.get(server);
  if (waitedOut?.get(zcodeSid) === activeAt) return false;
  const startedAt = Date.now();
  log(
    `  [bg-settle] background notification turn active; waiting up to ` +
      `${Math.round(BG_TURN_SETTLE_TIMEOUT_MS / 1000)}s before reading history`,
  );
  while (Date.now() - startedAt < BG_TURN_SETTLE_TIMEOUT_MS) {
    await new Promise((resolve) => setTimeout(resolve, BG_TURN_SETTLE_POLL_MS));
    const since = server.notifyTurnActiveSince.get(zcodeSid);
    if (since === undefined) {
      log(`  [bg-settle] notification turn settled after ${Date.now() - startedAt}ms`);
      return true;
    }
    // A marker that went stale mid-wait (terminal lost) stops waiting; a
    // FRESH replacement marker (a second notification turn started) keeps
    // the wait alive under the same overall cap.
    if (Date.now() - since >= BG_TURN_STALE_MS) break;
    // An ask that opened during the wait ends it for the same reason as above.
    if (hasOpenAsk(server, zcodeSid)) {
      log(`  [bg-settle] notification turn now waits on an unanswered request; reading history`);
      return false;
    }
  }
  const current = server.notifyTurnActiveSince.get(zcodeSid);
  if (current !== undefined) {
    waitedOut ??= new Map();
    waitedOut.set(zcodeSid, current);
    waitedOutTurns.set(server, waitedOut);
  }
  warn(
    `  [bg-settle] notification turn still active after ` +
      `${Math.round((Date.now() - startedAt) / 1000)}s; reading history anyway ` +
      `(the last reply may attach incomplete)`,
  );
  return false;
}

/**
 * `session/load` → zcode `session/resume` + stream conversation history back as
 * `session/update` notifications (text/reasoning/简化 tool_call).
 */
export async function loadSession(
  server: ZcodeAcpServer,
  params: acp.LoadSessionRequest,
  cx: acp.AgentContext,
  opts: {
    /** Runs inside the replay batch. Send directly, never enqueue on its FIFO. */
    onReplayComplete?: (meta: ReplayMeta) => Promise<void>;
    /** Let the face finish attaching before it waits for the mapping. */
    aliasWrites?: Promise<void>[];
    /** V2 attaches before its loading notification, which can yield to a rebind. */
    resumeView?: OpeningView;
  } = {},
): Promise<acp.LoadSessionResponse & { replayMeta: ReplayMeta }> {
  const acpSid = params.sessionId;
  if (!acpSid) throw new Error("sessionId required");
  const mcpServers = toWireMcpServers(params.mcpServers);
  // The Session Root never comes from the client (params.cwd is ignored):
  // start from what the bridge recorded, then let the backend's own resume
  // result correct it below — a remote client must not move a session's
  // file scope by sending its own cwd. Serve mode (ADR-0014) pins the root
  // (and the workspace sent to resume) to the process cwd throughout.

  // Same placeholder resolution as resumeSession; alreadyLive targets skip the
  // backend resume RPC (the session is live in this subprocess).
  using resume = trackResume(server, acpSid);
  const { zcodeSid, aliasSaved, alreadyLive, origin } = await resume.resolveTarget();
  if (opts.resumeView) opts.resumeView.selectedSid = zcodeSid;
  let modeSnapshot =
    alreadyLive && origin === "placeholder" ? createdModeSnapshot(server, zcodeSid) : undefined;
  // BEFORE the resume flight and the history read: an active background
  // notification turn persists its final text only at completion, so a fetch
  // racing its tail ships an empty-shell last reply (see waitForBackgroundTurnIdle).
  await waitForBackgroundTurnIdle(server, zcodeSid);
  resume.checkTarget(zcodeSid);
  // Resolving a durable alias may restore its recorded cwd; read it afterward.
  let cwd = server.serveMode ? process.cwd() : authoritativeSessionCwd(server, acpSid);
  // Settled history from a resume flight THIS call took part in (performer or
  // joiner — the flight settles hydration before resolving, so using its
  // snapshot is the mid-hydration guard; undefined = alreadyLive).
  let settledHistory: ZcodeMessage[] | undefined;

  // Tail replay (Proposal 0001): a `_meta.zcode.limit` replays only the last
  // N messages aligned to turn boundaries — the full replay stays the default
  // for editors that send no `_meta` (Zed path unchanged). limit 0 is the
  // remote client's metadata-only reconcile attach: nothing is replayed, so
  // nothing needs the history to be COMPLETE — the settle can be skipped on
  // the resume flight and the read below stays a plain (possibly prefix)
  // read. A prefix only makes the reconcile conservative (ids/counts mismatch
  // → the client falls back to a full attach, which is where the settle then
  // runs — once, not once per attach). This is the cold-reattach fast path:
  // settling every metadata-only attach burned a full settle-poll cap (30s on
  // big sessions) before the client even knew whether anything had changed,
  // and a capped settle left the re-settle marker for the follow-up full
  // attach to pay AGAIN (observed 2026-10: minute-long "session never loads"
  // on wake-reconnect).
  const limit = readTailLimit(params);
  const metadataOnly = limit === 0;

  // Load intent (ADR-0006 follow-up, hub intent-gate parity): "auto" marks a
  // CLIENT-AUTOMATIC replay — a reconnect ladder re-attaching its own tab
  // after it missed the remote-close broadcast (deep sleep, disconnect,
  // killed process; the close side effects are invisible to it). Such a load
  // of a RETIRED conversation replays history as asked but must not re-arm
  // discovery: ADR-0006's re-arm exists for a HUMAN picking the session, and
  // an auto re-arm would re-advertise the sid → the heartbeat reports it →
  // the hub clears the close tombstone group → the conversation resurrects
  // on every surface and the auto-409 gate disarms with it. The response
  // discloses the suppression via `_meta.zcode.sessionClosed: true` on the V2
  // answer so the client can retire its tab locally. "user" (the default —
  // old clients)
  // keeps the manual-reopen re-arm exactly as before. Retirement is checked
  // BOTH in memory AND in the durable close record: a serve-origin bridge
  // EXITS on last close, so the hub-incubated successor process has no
  // in-memory stamp — without the durable lookup a reconnect ladder's auto
  // load resurrected the closed conversation on the fresh bridge (observed
  // 2026-10-28: closed 00:48, auto-loaded back to life 01:07).
  const retiredForAuto =
    readLoadIntent(params) === "auto" &&
    (server.isDiscoveryRetired(acpSid) || isClosedSessionId(acpSid) || isClosedSessionId(zcodeSid));

  if (!alreadyLive) {
    // Same mcpServers contract as resume: the client may re-declare them on
    // load; a stored set keeps riding along when it doesn't (#193).
    rememberSessionMcpServers(server, acpSid, mcpServers);
    const zcParams = await resumeParams(
      server,
      zcodeSid,
      cwd,
      server.sessionMcpServers.get(acpSid),
    );
    // Push the provider registry BEFORE resume: a loaded session may carry a
    // third-party model in its history, and the backend needs the provider
    // registered to process the resume turn.
    await syncProviderRegistry(server);
    let outcome: ResumeOutcome;
    try {
      outcome = await resumePreservingModel(server, zcParams, resume.onSettled, {
        skipSettle: metadataOnly,
      });
    } catch (e) {
      translateResumeFailure("session/load", acpSid, origin, zcodeSid, e);
    }
    modeSnapshot = outcome.modeSnapshot;
    settledHistory = outcome.history;
    // The backend's session record is the root authority: adopt its
    // workspace as the session root (heals any stale/polluted entry).
    // Serve mode keeps its pinned cwd (see above) — and refuses sessions
    // from another workspace outright (same rule as resumeSession).
    const backendWs = workspaceFromResumeResult(outcome.result);
    if (backendWs && !server.serveMode) cwd = backendWs;
    if (server.serveMode && backendWs && !sameProjectDir(backendWs, process.cwd())) {
      throw new Error("session belongs to another workspace");
    }
    // The flight retired the Plan record; the V2 face reads it back before
    // the answer's option list is built (a V1 load keeps its v3-only path).
    if (faceOf(cx) === "v2") {
      await seedPlanAfterFlight(
        server,
        zcodeSid,
        baseModeFromSettings(settingsFromResult(outcome.result)),
      ).catch((e: unknown) =>
        log(
          `session/load ${acpSid}: Plan seed skipped (${e instanceof Error ? e.message : String(e)})`,
        ),
      );
    }
  }
  resume.register(zcodeSid);
  // Same as resumeSession: backend-authoritative session root for file access.
  server.sessionCwds.set(acpSid, cwd);
  log(`session/load → ${zcodeSid}`);
  await server.ensureBackgroundListener(zcodeSid, { subscribe: true });
  await adoptStoredTitle(server, acpSid, zcodeSid);
  const { onReplayComplete } = opts;

  // Goal-loop restart recovery (ADR-0022 §6): surface a recovery hint at most
  // once per bridge process per session — never auto-resume a spend-incurring
  // loop the user may have meant to stop. A LIVE driver means a second client
  // attached mid-loop: no hint at all. Only a persisted "running" status
  // (running without a driver = the bridge died mid-loop) gets the
  // interrupted wording; user-visible paused states get a neutral line.
  const sendGoalLoopLoadHint = async (): Promise<void> => {
    const { GoalLoopDriver, readGoalState } = await goalLoopModules();
    if (!GoalLoopDriver.live(server, zcodeSid) && !server.goalLoopLoadHints.has(zcodeSid)) {
      const prior = readGoalState(cwd, zcodeSid);
      const interrupted = prior?.status === "running";
      if (prior && (interrupted || prior.status.startsWith("paused"))) {
        server.goalLoopLoadHints.add(zcodeSid);
        await sendTextChunk(
          cx,
          acpSid,
          interrupted ? messages().goalHintInterrupted(prior.objective) : messages().goalHintPaused,
          `goalhint_${randomUUID().slice(0, 8)}`,
        ).catch(() => undefined);
      }
    }
  };
  if (!onReplayComplete) await sendGoalLoopLoadHint();

  // Include editor turns, backend-owned turns, and compaction in the state
  // a re-attaching client restores. V1 still samples at response time.
  const describeReplay = (slice: ReplaySlice): ReplayMeta => ({
    ...slice.meta,
    turnActive:
      [...server.pendingTurns.values()].some((t) => t.zcodeSid === zcodeSid) ||
      server.foreignActiveTurns.has(zcodeSid) ||
      server.autoCompactInFlight.has(zcodeSid),
  });

  // Named `history` — a local `messages` would shadow the i18n `messages()`
  // helper (TDZ crash from a catch block). A resume flight's SETTLED snapshot
  // is the mid-hydration guard; only an already-live session (no flight) falls
  // back to a plain read — which fetchMessagesForReplay upgrades to a settle
  // poll when the last flight capped out mid-hydration. A metadata-only
  // attach reads PLAIN even then: its meta is a conservative reconcile
  // signal, and completeness is the full attach's job (see metadataOnly).
  const replayHistoryFor = (): Promise<ZcodeMessage[]> =>
    metadataOnly ? fetchMessages(server, zcodeSid) : fetchMessagesForReplay(server, zcodeSid);
  // Hoisted for the buildSnapshot reuse below — the load just paid for this
  // history (settle poll included), the differ baseline must not pay again.
  let replayedHistory: ZcodeMessage[] | undefined;
  // The whole fetch+replay runs INSIDE the batch (see replayResumeHistory): a
  // prompt landing while the history RPC is in flight must queue behind the
  // batch, not dispatch above the replayed history.
  const slice: ReplaySlice = await withReplayBatch(acpSid, async () => {
    const history = settledHistory ?? (await replayHistoryFor());
    if (onReplayComplete && historyReadFailed(history)) {
      throw new RequestError(-32603, "Unable to read session history for replay");
    }
    replayedHistory = history;
    if (history.length > 0 && !retiredForAuto) server.markSessionActive(acpSid);
    const batchSlice = limit === null ? fullSlice(history) : sliceTail(history, limit);
    const replayed = await replayMessages(cx, acpSid, batchSlice.batch);
    // A V2 attach closes with the newest user row's rewind cursor — on the
    // batch's own channel, like the rows before it, and to the connections
    // that declared `capabilities.session.rewind` (projectNotify gates it).
    // A state-only attach replays no row, so the cursor is read off the same
    // history: a client that kept its view (a tail-unchanged reconcile)
    // learns it again instead of offering no rewind until its next turn.
    const rewindTarget = onReplayComplete
      ? replayed.lastUserMessageId
      : metadataOnly && faceOf(cx) === "v2"
        ? lastReplayableUserMessageId(history)
        : null;
    if (rewindTarget) {
      await cx.notify("session/update", {
        sessionId: acpSid,
        update: userRewindCursor(rewindTarget) as unknown as acp.SessionUpdate,
      });
    }
    // total M always logged: a first-entry total below the session's real size
    // is the signature of a mid-hydration read (see fetchMessagesSettled).
    log(
      `session/load: replayed ${batchSlice.meta.replayedMessages} messages` +
        ` (total ${batchSlice.meta.totalMessages}${limit === null ? "" : `, tail limit ${limit}`})`,
    );
    if (onReplayComplete) await onReplayComplete(describeReplay(batchSlice));
    return batchSlice;
  });

  // This is a live notice, not a historical message from the replay.
  if (onReplayComplete) {
    await sendGoalLoopLoadHint().catch((e: unknown) =>
      log(
        `session/load: goal recovery hint skipped (${e instanceof Error ? e.message : String(e)})`,
      ),
    );
  }

  // Replay the existing todo list as an initial plan so a loaded session shows
  // its todos immediately.
  try {
    const snapshot = await buildSnapshot(server, zcodeSid, {}, replayedHistory);
    const loadDiffer = getOrCreateDiffer(server, zcodeSid);
    // Keep the shared differ's full diff for its mark-seen side effect on the
    // replayed history (next turn-completion diff must not re-emit it).
    loadDiffer.diff(snapshot);
    // Emit the CURRENT todos on every load: the shared differ only fires on
    // CHANGE since its lastPlanSig already matches after any prior client's
    // diff — a re-attaching client (the mobile app always re-attaches) would
    // otherwise never learn a plan a previous client already saw. A throwaway
    // differ starts at the "__none__" sentinel, so diffPlan always emits.
    const planEvents = new ProjectionDiffer().diffPlan(snapshot.todos ?? []);
    for (const iev of planEvents) {
      await dispatchEvent(server, cx, acpSid, iev, `load_${randomUUID().slice(0, 8)}`);
    }
  } catch (e) {
    log(
      `session/load: initial plan read failed (non-fatal): ${e instanceof Error ? e.message : String(e)}`,
    );
  }

  // Initial usage_update so the editor shows the context bar immediately.
  await emitInitialUsage(server, cx, acpSid, zcodeSid, getOrCreateDiffer(server, zcodeSid));

  const sessionOptions = await resumedSessionOptions(server, cx, acpSid, zcodeSid, modeSnapshot);
  if (opts.aliasWrites && aliasSaved) opts.aliasWrites.push(aliasSaved);
  else if (aliasSaved) await finishSessionMenu(server, acpSid, sessionOptions, [aliasSaved]);
  const result = {
    ...sessionOptions,
    // Additive replay metadata — the anchor for load_earlier pagination.
    replayMeta: describeReplay(slice),
    // The auto-load retirement disclosure (see retiredForAuto above) is V2's:
    // the product clients' reconnect ladder reads it to retire the tab
    // instead of re-attaching next wake. The V1 face serves the official ACP
    // surface alone, so its answers carry no private `_meta` field for this.
    ...(retiredForAuto && faceOf(cx) === "v2" ? { _meta: { zcode: { sessionClosed: true } } } : {}),
  };
  if (server.clients.advertisesSubagents(cx)) {
    // Replay live subagents AFTER the load response resolves: during
    // pre-response replay, Zed strips `state` and `capabilities` from
    // `subagent_update`.
    setImmediate(() => {
      void replayV1Subagents(server, acpSid, cx).catch((e: unknown) =>
        warn(`v1 subagent replay failed: ${e instanceof Error ? e.message : String(e)}`),
      );
    });
  }
  return result;
}

/**
 * `session/prompt` → subscribe-before-send, run the event-driven turn loop.
 *
 * Sandbox allow-restart chaining (ADR-0011): when a turn unwinds as cancelled
 * because the user approved a new writable root (the backend was killed to be
 * respawned under the widened profile), the continuation prompt runs INSIDE
 * this same request via runPrompt. The editor's spinner then spans the
 * respawn+reload window and the resumed work renders as the same turn. A
 * detached follow-up prompt (the previous design) has no pending editor
 * request behind it, so the editor showed no running state for it at all —
 * the window read as "it just stopped", any message typed there preempted
 * the continuation for real, and only the session/load replay later surfaced
 * the orphaned continuation bubble.
 *
 * A DECLINED ask continues the same way but on the same backend: nothing
 * restarted, so that hand-off must not read as a turn ending — the frozen
 * round publishes no idle/cancelled state while it waits for the chained
 * round (ZcodeAcpServer.sandboxHandoffs).
 */
/**
 * Per-prompt options beyond the V1 request (ADR-0039). Unset = the V1 face's
 * behavior, untouched.
 */
export interface PromptRunOptions {
  /** A V2 submission already tracked while attaching its conversation. */
  flight?: PendingPromptFlight;
  /** A V2 turn goes idle between chain members and reports its message id. */
  face?: "v1" | "v2";
  /**
   * Submit through the v4 `sendText` command instead of the legacy
   * `session/send` — for a session whose queue is held (the held-queue
   * disposition only exists on the v4 command). Everything around the send
   * (listener, baseline, attribution, cancel) is the same turn path.
   */
  v4Send?: V4PromptSend;
  /** Keyed V2 prompts verify their session identity before materializing it. */
  checkSession?: () => void;
  /** Client submission identity carried through to `turn.started.inputId` on V2. */
  inputId?: string;
  /** The v4 delivery outcome (a queued or guided input starts no turn here). */
  onDelivery?: (
    delivery: "started" | "queued" | "guided",
    info?: { commandId?: string; queueItemId?: string },
  ) => void;
  /** This prompt was cancelled without a backend accepting its input. */
  onCancelledBeforeSend?: () => void;
  /** Called once the turn's own `turn.started` passed the attribution gate. */
  onTurnStarted?: (started: TurnStartedInfo) => void;
}

export async function prompt(
  server: ZcodeAcpServer,
  params: acp.PromptRequest,
  cx: acp.AgentContext,
  requestId: number | string,
  client?: acp.AgentContext,
  opts: PromptRunOptions = {},
): Promise<acp.PromptResponse> {
  // USER entry point: stamp presence for the push quiet window. The sandbox
  // continuation loop below must NOT re-stamp (bridge-internal rounds are not
  // the user being at the desk).
  noteUserActivity(server);
  const aliasWrites: Promise<void>[] = [];
  let cancelledBeforeSend = false;
  const runOpts: PromptRunOptions = {
    ...opts,
    onCancelledBeforeSend: () => {
      cancelledBeforeSend = true;
      opts.onCancelledBeforeSend?.();
    },
  };
  let result: acp.PromptResponse;
  try {
    result = await runPrompt(
      server,
      params,
      cx,
      requestId,
      aliasWrites,
      undefined,
      client,
      runOpts,
    );
  } catch (e) {
    // A round that queued a same-backend hand-off before it failed must not
    // leave the session reading busy with no round left to clear it.
    server.sandboxHandoffs.delete(server.resolveSid(params.sessionId) ?? params.sessionId);
    throw e;
  }
  // Sandbox-allow continuation chaining, BOUNDED: each batched restart
  // cancels the in-flight round and queues a continuation for prompt() to
  // consume. A LATER batch (the user approving a second popup seconds after
  // the first window flushed) cancels the continuation round itself and
  // queues its own continuation — with single-shot consumption that entry
  // would be orphaned and later hijack an UNRELATED cancelled prompt (ESC,
  // preempt). Loop so each cancelled round adopts the newest
  // continuation; the bound keeps a pathological cycle from chaining
  // forever.
  const zcodeSid = server.resolveSid(params.sessionId) ?? params.sessionId;
  for (let hop = 0; hop < 3; hop++) {
    const continuation = server.sandboxContinuations.get(params.sessionId);
    if (!continuation || result.stopReason !== "cancelled" || cancelledBeforeSend) break;
    server.sandboxContinuations.delete(params.sessionId);
    // A declined ask continues on the SAME backend: nothing restarted, so no
    // "restarted" status line — and the frozen round above never went idle.
    const denied = server.sandboxHandoffs.has(zcodeSid);
    // Same request, fresh round: runPrompt re-enters the whole machinery
    // (ensureBackend respawns; ensureRealSession/subscribe-recovery reloads
    // the session into it). The user's preempt/ESC during the continuation
    // still cancels it — the round registers itself in pendingTurns.
    try {
      result = await runPrompt(
        server,
        { sessionId: params.sessionId, prompt: [{ type: "text", text: continuation }] },
        cx,
        `sandbox-cont-${randomUUID()}`,
        aliasWrites,
        denied ? "denied" : "restarted",
        client,
        {
          face: opts.face,
          onTurnStarted: opts.onTurnStarted,
          onCancelledBeforeSend: () => {
            cancelledBeforeSend = true;
          },
        },
      );
    } catch (e) {
      // The chained round runs right after a sandbox-allow respawn, inside
      // the fresh backend's warm-up window. A failure here used to propagate
      // as an RPC error and leave the session dead-silent with the
      // continuation lost — the user had to blindly resend to recover
      // (observed in production logs: "历史任务使用的模型已不可用" rejected
      // the automatic send, a manual resend a minute later went through).
      // Tell the user what happened and how to resume instead.
      const err = e instanceof Error ? e.message : String(e);
      warn(`sandbox: continuation prompt failed: ${err}`);
      await sendTextChunk(
        cx,
        params.sessionId,
        denied
          ? messages().sandboxDeniedContinuationFailed(err)
          : messages().sandboxContinuationFailed(err),
        randomUUID(),
      ).catch(() => undefined);
      // The frozen round's END transition was withheld for this hand-off.
      server.sandboxHandoffs.delete(zcodeSid);
      await emitSessionTurnState(server, params.sessionId, false, cx);
      // A leftover continuation for THIS cancelled round is now orphaned —
      // drop it rather than let a later cancelled prompt adopt it.
      server.sandboxContinuations.delete(params.sessionId);
      return { stopReason: "cancelled" };
    }
  }
  // prompt() is returning: nothing may consume this session's continuation
  // afterwards, so unconditionally drop any entry that slipped in late
  // (e.g. a flush timer firing inside the end_turn epilogue window, before
  // the finally deletes the pendingTurns entry) — leaving it would let an
  // unrelated cancelled prompt adopt it later.
  server.sandboxContinuations.delete(params.sessionId);
  // A hand-off no round took (the loop's bound, or a round that ended another
  // way) withheld its frozen round's END transition — publish it now.
  if (server.sandboxHandoffs.delete(zcodeSid)) {
    await emitSessionTurnState(server, params.sessionId, false, cx);
  }
  // A slash command's end notification must precede the next turn's start.
  // V2 waits for the mapping at insertion, separately from this turn loop.
  if (opts.face !== "v2") {
    const saved = server.pendingAliasWrites.get(params.sessionId);
    if (saved) aliasWrites.push(saved);
  }
  if (aliasWrites.length) await Promise.all(aliasWrites);
  return result;
}

/** Kind of a sandbox continuation round (see RunOneTurnOptions.continuationRound). */
export type SandboxContinuationRound = "restarted" | "denied";

/**
 * Options for {@link runOneTurn}: everything the round machinery needs that
 * is not derivable from the server/session pair. `turn` MUST already be
 * registered in `server.pendingTurns` under `requestId` by the caller (the
 * prompt path does it inside withPreemptLock; the goal-loop driver likewise).
 */
export interface RunOneTurnOptions {
  backend: ZcodeBackend;
  cx: acp.AgentContext;
  acpSid: string;
  zcodeSid: string;
  requestId: number | string;
  turn: PendingTurn;
  /** True when this send cancelled another in-flight prompt (gates attribution). */
  preempted: boolean;
  /** Wire text for the backend send (slash-neutralized on the prompt path). */
  sendText: string;
  attachments?: NativePromptAttachment[];
  /**
   * A sandbox continuation round — prompt() re-enters runPrompt after a frozen
   * round unwound. `restarted`: the user allowed a grant and the backend was
   * respawned under the widened profile (emits the resumed status line).
   * `denied`: the user declined and the round runs on the SAME backend.
   */
  continuationRound?: SandboxContinuationRound;
  /** Run the env-gated maybeAutoCompact after an end_turn. Default true. */
  autoCompact?: boolean;
  /** V2: submit through v4 `sendText` (held queue) instead of legacy `session/send`. */
  v4Send?: V4PromptSend;
  /** V2: the v4 delivery outcome of `v4Send`. */
  onDelivery?: (
    delivery: "started" | "queued" | "guided",
    info?: { commandId?: string; queueItemId?: string },
  ) => void;
}

/**
 * One backend round, shared by the prompt path and the goal-loop driver
 * (ADR-0022): listener + differ baseline, subscribe with -32004 eviction
 * recovery, send-busy retry, the
 * event-driven turn loop with transient-failure retry, and the finally
 * cleanup (pendingTurns deregistration, discovery/quota refresh, idle state).
 * Every line here encodes an observed production failure — never reimplement
 * a second send/subscribe/retry path.
 */
export async function runOneTurn(
  server: ZcodeAcpServer,
  opts: RunOneTurnOptions,
): Promise<acp.PromptResponse> {
  const { cx, acpSid, zcodeSid, requestId, turn, preempted, sendText } = opts;
  // `backend`/`listener`/`monitor` are reassigned by the backend-lost recovery
  // below (respawn swaps the process they are bound to).
  let backend = opts.backend;
  const attachments = opts.attachments ?? [];
  // Out-of-band V2 state transition (see emitSessionTurnState): V2 holders of
  // every alias get a fresh snapshot so a client holding this conversation
  // under another ACP id follows its live turn too. The END transition carries
  // the turn's usage + wall time so they can paint cache/speed readouts for
  // turns driven from elsewhere. Best-effort: a dead client must not fail the
  // turn.
  const emitTurnState = (
    running: boolean,
    extras?: { usage?: acp.Usage; turnMs?: number; llmMs?: number },
  ) => emitSessionTurnState(server, acpSid, running, undefined, extras);
  const turnStartedAt = Date.now();
  let lastUsage: acp.Usage | undefined;
  // The turn's LLM-only clock (generation rate denominator), read off the
  // result's internal figures (turnFiguresOf) — same value every consumer sees.
  let lastLlmMs: number | undefined;
  // Report "running" only while no other turn for the session took over
  // (preempt): the preempting turn's own running:true must survive. A
  // foreign turn (background-subagent wake / subagent_message — tracked in
  // server.foreignActiveTurns) that started mid-loop also keeps the flag
  // up: an END transition must not clear a turn it doesn't own. Shared by
  // the subscribe-failure catch and the finally so the two cannot drift.
  const sessionStillBusy = (): boolean =>
    [...server.pendingTurns.values()].some((t) => t.zcodeSid === zcodeSid) ||
    server.foreignActiveTurns.has(zcodeSid) ||
    // A declined sandbox ask hands off to a same-backend continuation: this
    // round's END transition is that continuation's to send (it never went
    // idle from the client's side).
    server.sandboxHandoffs.has(zcodeSid);

  let listener = new EventStreamListener(backend, zcodeSid);
  let monitor = new TurnMonitor(backend, zcodeSid, () => server.nextId());
  // The backend instance this turn PROVED residency on — a successful
  // session/subscribe (it fails with "Session is not active" for a
  // non-resident session). The finally's backend-loaded stamp is written only
  // while this is still the live instance: a backend lost mid-turn whose
  // recovery FAILED must not leave a fresh stamp vouching for a session the
  // respawned backend never loaded (ghost stamp → load skips the resume RPC →
  // empty replay for the whole TTL window).
  let residentBackend: ZcodeBackend | undefined;
  // Per-session ProjectionDiffer (persists across turns). The baseline mark_seen
  // prevents the differ from re-emitting history at turn completion.
  const differ = getOrCreateDiffer(server, zcodeSid);
  // Marker-guarded read: a prefix baseline during armed hydration would make
  // the completion diff re-emit the messages hydration later appends. The
  // generation first-read guard is OFF here: every production path to a
  // no-watermark baseline reloaded/resumed the session first (respawn stamps
  // are void, create/fork seed 0, store recovery settles), so the guard would
  // only add a settle poll's latency to the turn path.
  const baselineMsgs = await fetchMessagesForReplay(server, zcodeSid, {
    guardFirstRead: false,
  });
  differ.markSeen(baselineMsgs);

  // Subscribe BEFORE send so we don't lose early turn.completed on short turns.
  // subscribe() throws on failure, surfacing the backend's real error (reader
  // dead, timeout, pipe broken, method-not-found on old CLI, session error) so
  // the cause is distinguishable. Clean up the pending turn before propagating.
  let snapshot: ZcodeSnapshot;
  try {
    try {
      snapshot = await listener.subscribe(() => server.nextId());
    } catch (e) {
      // The backend evicts idle resident runtimes (~10min) and can drop them
      // under its LRU cap even sooner — an evicted session fails every
      // session-scoped RPC with code -32004 "Session is not active" although
      // the session file is intact. Recover by reloading it (session/resume
      // is idempotent) and retrying the subscribe once; any other error, or
      // a second failure, propagates to the editor.
      const msg = e instanceof Error ? e.message : String(e);
      if (!/session is not active/i.test(msg)) throw e;
      log(`turn: session ${zcodeSid} no longer active in backend — reloading via session/resume`);
      await reloadBackendSession(server, acpSid, zcodeSid);
      // The pre-subscribe fetchMessages ran against the evicted session and
      // came back empty — re-baseline the differ so turn completion doesn't
      // diff-replay the whole history as new output. The reload revives the
      // same store, so the anchor still points at real history and the read
      // stays scoped to what arrived since.
      differ.markSeen(await fetchMessagesSinceAnchor(server, zcodeSid, differ.historyAnchor));
      snapshot = await listener.subscribe(() => server.nextId());
    }
    server.markSessionSubscribed?.(backend, zcodeSid);
    // A successful subscribe proves the resident runtime is live — refresh
    // the verification so concurrent/later entry points skip a reload.
    residentBackend = backend;
    server.markBackendLoaded(acpSid);
  } catch (e) {
    server.pendingTurns.delete(requestId);
    // Same stillBusy rule as the finally below: a second turn for the session
    // (it registered and preempted this one during the pre-subscribe fetch)
    // or a foreign turn must keep the running indicator up — a bare false
    // here broadcast a fake END transition over a live successor turn.
    await emitTurnState(sessionStillBusy());
    throw e;
  }
  // subscribe() requests includeSnapshot:false (it only needs the eventSeq
  // watermark to arm the event stream), so `snapshot` is an empty fallback.
  // The real projection baseline comes from fetchMessages + differ.markSeen
  // above. Kept as a binding only so the call fits the Promise-returning shape.
  void snapshot;
  backend.registerEventListener(zcodeSid, listener);
  // Armed (not run) on a successful end_turn — the finally starts the detached
  // compaction AFTER this turn's cleanup (see runAutoCompactDetached).
  let autoCompactDue = false;

  try {
    // Transient turn failures (e.g. provider network blips surfaced as
    // turn.failed with cause code model_request_failed) are retried by
    // re-sending the prompt and re-running the event loop, instead of
    // surfacing a hard error that stops the session. A rejected SEND
    // propagates immediately (the prompt never ran). A non-transient TURN
    // failure and a transient one that exhausted its retries degrade
    // gracefully instead: emit a user-visible message and return end_turn so
    // the session stays usable (see settleFailedTurn for why the error alone
    // is not enough).
    // 1 initial attempt + 5 retries. Backoff grows exponentially then caps so
    // later retries don't keep stretching: 1s, 2s, 4s, 4s, 4s.
    const MAX_TURN_ATTEMPTS = 6;
    const MAX_BACKOFF_MS = 4000;
    const backoffMs = (attempt: number): number =>
      Math.min(1000 * 2 ** (attempt - 1), MAX_BACKOFF_MS);
    let lastTurnError: Record<string, unknown> | null = null;
    // Backend-lost (process died / storage closed mid-turn) gets its own cap:
    // each recovery respawns the subprocess, so an unbounded retry would churn.
    const MAX_BACKEND_LOST_RETRIES = 2;
    let backendLostRetries = 0;
    let suppressRetryNotice = false;

    for (let attempt = 1; attempt <= MAX_TURN_ATTEMPTS; attempt++) {
      if (attempt > 1) {
        // A prior transient turn ended the backend turn; before re-sending,
        // reconcile the differ baseline so the retried turn's new messages
        // aren't treated as already-seen, surface a retry hint, then back off.
        if (turn.cancelled) {
          void stopBackendTurn(server, zcodeSid, turn);
          return { stopReason: "cancelled" };
        }
        differ.markSeen(await fetchMessagesSinceAnchor(server, zcodeSid, differ.historyAnchor));
        if (!suppressRetryNotice) {
          await sendTextChunk(
            cx,
            acpSid,
            messages().networkRetry(attempt - 1, MAX_TURN_ATTEMPTS - 1),
            randomUUID(),
          );
        }
        suppressRetryNotice = false;
        log(
          `  [retry] transient turn failed, re-sending (attempt ${attempt}/${MAX_TURN_ATTEMPTS})`,
        );
        await sleep(backoffMs(attempt - 1));
      }

      const chunkMsgId = randomUUID();

      // Send the prompt, retrying while the backend reports it's still busy.
      // The backend's prompt lock is the single authoritative readiness signal:
      // a rejected send (-32010 "A prompt is already running for this
      // session", sendPrompt's activeAbortController guard spanning the WHOLE
      // turn) means a previous turn (cancelled, preempted, or still
      // finalising) hasn't released the lock yet. Rather than guessing when
      // the backend is ready — or blocking on a local shadow flag — we retry
      // with a fixed delay until the backend accepts. This covers the preempt
      // path (new prompt interrupting an in-flight one) and the
      // stop-recovery window after a manual cancel.
      const SEND_RETRY_INTERVAL_MS = 500;
      const SEND_RETRY_TIMEOUT_MS = 30_000;
      // Cold-start rejections recover in seconds (observed); a longer budget
      // would spin pointlessly when the model is PERMANENTLY unavailable.
      const WARMUP_RETRY_TIMEOUT_MS = 10_000;
      // After the warmup budget, a send the backend still refuses with the
      // stale-history-model wording gets ONE model repair + resend: the
      // pre-send repair deliberately spares a merely-unlisted model (the
      // registry may still be loading), so the backend's own refusal is the
      // confirmation that the model is really gone.
      const SEND_MODEL_REPAIRS = 1;
      let sendRepairs = 0;
      const sendParams = {
        sessionId: zcodeSid,
        content: sendText,
        ...(turn.face === "v2" && turn.inputId ? { inputId: turn.inputId } : {}),
        ...(attachments.length > 0 ? { attachments } : {}),
      };
      const sendT0 = Date.now();
      let sendAttempt = 0;
      let queuedNoticeSent = false;
      // V2 with a held queue: the v4 command carries the disposition the
      // legacy send has no field for (ADR-0039 B5). Admission is atomic
      // upstream, so the busy ladder below does not apply — the input started
      // a turn, joined the queue, or was guided into the running one. The
      // start bookkeeping (backlog cut, sendAccepted) is the same.
      let sentViaV4 = false;
      // A pending standard rewind rides on this prompt (handlers/rewind.ts):
      // upstream has no cut without new input, so the text goes as the edit
      // that replaces the rewound user message, and the replacement turn is
      // the one this loop then runs — no listener claim, unlike the private
      // edit methods. It takes the v4 send's place: both are the command
      // channel, and a session holding a queue is not plainly idle either way.
      const fusedRewind =
        turn.face === "v2" && attachments.length === 0
          ? pendingRewindOf(server, zcodeSid)
          : undefined;
      if (fusedRewind) {
        if (turn.cancelled) {
          void stopBackendTurn(server, zcodeSid, turn);
          return { stopReason: "cancelled" };
        }
        await sendFusedRewind(server, zcodeSid, fusedRewind, sendText);
        const droppedBacklog = listener.dropBacklogBeforeOwnTurn();
        if (droppedBacklog > 0) {
          log(`  [send] dropped ${droppedBacklog} backlog events of a finished follow-up turn`);
        }
        turn.sendAccepted = true;
        sentViaV4 = true;
      } else if (opts.v4Send) {
        if (turn.cancelled) {
          void stopBackendTurn(server, zcodeSid, turn);
          return { stopReason: "cancelled" };
        }
        const outcome = await submitV4Prompt(
          server,
          zcodeSid,
          sendText,
          opts.v4Send,
          turn.face === "v2" ? turn.inputId : undefined,
        );
        if (outcome.kind !== "started") {
          // The V2 face answers at insertion and builds its own delivery meta
          // (v2/session.ts); the shared pipeline reports the outcome through
          // the callback alone — no private `_meta` rides the V1 answer.
          opts.onDelivery?.(outcome.kind, {
            commandId: outcome.commandId,
            ...(outcome.kind === "queued" ? { queueItemId: outcome.queueItemId } : {}),
          });
          return { stopReason: "end_turn" };
        }
        opts.onDelivery?.("started");
        const droppedBacklog = listener.dropBacklogBeforeOwnTurn();
        if (droppedBacklog > 0) {
          log(`  [send] dropped ${droppedBacklog} backlog events of a finished follow-up turn`);
        }
        turn.sendAccepted = true;
        sentViaV4 = true;
      }
      while (!sentViaV4) {
        if (turn.cancelled) {
          void stopBackendTurn(server, zcodeSid, turn);
          return { stopReason: "cancelled" };
        }
        sendAttempt++;
        // Wait before sending when a retry is due — a rejected send is cheap
        // and retried, so only a retry pays the delay.
        const expectBusy = sendAttempt > 1;
        if (expectBusy) {
          await sleep(SEND_RETRY_INTERVAL_MS);
          if (turn.cancelled) {
            void stopBackendTurn(server, zcodeSid, turn);
            return { stopReason: "cancelled" };
          }
        }
        const sendResp = await backend.request(server.nextId(), "session/send", sendParams, 15000);
        if (!sendResp.error) {
          const accepted = (sendResp.result ?? {}) as { accepted?: boolean };
          if (accepted.accepted) {
            // A retried send means another turn (typically the cancelled
            // one) was still unwinding during our attempts and commits its
            // residue AFTER this turn's pre-send baseline. So does a FIRST
            // attempt sent behind a recent cancel: the legacy prompt lock
            // covers legacy-sent turns alone, and a turn the v4 face started
            // (a drained queue item, a held chain's follow-up) is accepted at
            // once while the stopped turn's finalisation still lands.
            // Re-baseline here or the completion diff replays that residue as
            // this turn's output. The residue is appended after the anchor, so
            // the native cursor scopes the read to exactly what must be marked
            // seen.
            const recentCancel = server.lastCancelledAt.get(zcodeSid);
            if (
              sendAttempt > 1 ||
              (recentCancel !== undefined && Date.now() - recentCancel < CANCEL_RESIDUE_WINDOW_MS)
            ) {
              differ.markSeen(
                await fetchMessagesSinceAnchor(server, zcodeSid, differ.historyAnchor),
              );
            }
            // A backend-owned follow-up turn (a finished background task's
            // notification turn) can END while this send was busy-retrying:
            // with no preempt/cancel the attribution gate below is unarmed,
            // so the finished turn's queued tail would be translated as THIS
            // prompt's output (its turn.completed flipping turnDone). Cut the
            // queue through that turn's terminal. Self-limiting, hence run on
            // EVERY accepted send — it also closes the narrow window where a
            // follow-up turn ends between the subscribe and a first-attempt
            // accept.
            const droppedBacklog = listener.dropBacklogBeforeOwnTurn();
            if (droppedBacklog > 0) {
              log(`  [send] dropped ${droppedBacklog} backlog events of a finished follow-up turn`);
            }
            // From this moment the turn may own a running generation —
            // stopBackendTurn's compaction guard no longer spares it.
            turn.sendAccepted = true;
            break; // backend took it → turn starts
          }
          throw new Error("zcode send not accepted");
        }
        const sendErrCode = sendResp.error.code;
        const sendErrMsg = (sendResp.error.message ?? "").toLowerCase();
        const isBusy =
          sendErrCode === 1308 ||
          sendErrMsg.includes("prompt is running") ||
          sendErrMsg.includes("already running");
        const isWarming = isTransientSendError(sendResp.error.message ?? "");
        if (!isBusy && !isWarming) {
          // Permanent error (auth, malformed, …) — don't retry, surface it.
          // The stale-history-model form is repaired BEFORE the send when the
          // evidence was conclusive (repairUnavailableModel on every resume
          // path); reaching here means it was not, so repair now — once — and
          // resend. A repaired session must not exhaust the warmup budget
          // spinning on the same refusal.
          if (sendRepairs < SEND_MODEL_REPAIRS && sendErrMsg.includes("模型已不可用")) {
            sendRepairs++;
            warn(
              `  [send] backend refused the session's model (${sendResp.error.message ?? ""}) — repairing`,
            );
            await repairUnavailableModel(server, zcodeSid);
            continue;
          }
          throw new Error(`zcode send failed: ${sendResp.error.message ?? ""}`);
        }
        // A background NOTIFICATION turn (the model summarising a finished
        // background task) holds the prompt lock and easily outlives the normal
        // busy budget — it is a real model turn, and the send WILL be accepted
        // once it drains (observed live 2026-09-18: -32010 "A prompt is already
        // running for this session" while the notify turn ran). Extend the
        // budget instead of failing the user's prompt. The window is bounded by
        // freshness: if the listener never saw the notification turn's terminal
        // event (dropped stream), the stale marker must not extend busy waits
        // forever — a marker older than 10 minutes is ignored.
        const NOTIFY_TURN_BUSY_TIMEOUT_MS = 180_000;
        const NOTIFY_TURN_STALE_MS = 600_000;
        const notifySince = server.notifyTurnActiveSince.get(zcodeSid);
        const notifyActive =
          notifySince !== undefined && Date.now() - notifySince < NOTIFY_TURN_STALE_MS;
        // A detached auto-compact is the opposite case: REJECT instead of
        // waiting. This turn's listener is already subscribed, so the
        // compaction's internal AI turn is streaming its residue into our
        // queue right now; queueing behind the lock until it releases would
        // dispatch that residue as THIS prompt's output (its turn.completed
        // ends the turn before the real reply even starts). Reject at once:
        // the notice asks the user to resend, the queued residue dies with
        // this turn's listener unregister in the finally, and
        // turn.compactRejected lets the goal-loop driver (no user to resend)
        // wait the compaction out and retry the round.
        //
        // This is the RACE fallback, not the normal path: runPrompt holds a
        // prompt that meets a compaction already running, so reaching here
        // means the compaction armed between the hold and this send (or
        // outlived the hold's settle cap).
        if (isBusy && server.autoCompactInFlight.has(zcodeSid)) {
          // Goal rounds get no user-directed notice: the driver retries them
          // automatically — a "resend" instruction would point at an internal
          // dispatch prompt the user never typed (the driver announces its
          // own wait note instead).
          if (!turn.goalLoop) {
            await sendTextChunk(cx, acpSid, messages().autoCompactBusy, randomUUID());
          }
          turn.compactRejected = true;
          return { stopReason: "max_turn_requests" };
        }
        const busyBudget = Math.max(
          notifyActive ? NOTIFY_TURN_BUSY_TIMEOUT_MS : 0,
          SEND_RETRY_TIMEOUT_MS,
        );
        const budget = isBusy ? busyBudget : WARMUP_RETRY_TIMEOUT_MS;
        if (Date.now() - sendT0 > budget) {
          throw new Error(
            `zcode send failed: ${isBusy ? "backend still busy" : "send keeps being rejected"} after ${Math.round(budget / 1000)}s (${sendResp.error.message ?? ""})`,
          );
        }
        // This busy wait is the first thing telling the user their prompt
        // queues behind a turn (the send loop's busy-retry is the readiness
        // authority — there is no pre-send poll).
        if (isBusy && !queuedNoticeSent && !turn.goalLoop) {
          queuedNoticeSent = true;
          await sendTextChunk(cx, acpSid, messages().promptQueuedBehindTurn, randomUUID());
        }
        log(
          `  [send] backend ${isBusy ? "busy" : "cold-start reject"} (${sendResp.error.message ?? ""}), retrying in ${SEND_RETRY_INTERVAL_MS}ms`,
        );
      }

      // Continuation round status line: the respawn+reload window (~seconds)
      // shows only the editor spinner before the model's first output — a
      // bare thinking block with no context. Announce the resumed turn at
      // send-accept so every phase of the allow→restart→continue flow is
      // visibly accounted for (the allow-time hint covers the restart start).
      // A declined ask continues on the same backend: nothing restarted, so
      // the line would be false.
      if (opts.continuationRound === "restarted") {
        await sendTextChunk(cx, acpSid, messages().sandboxResumedStatus, randomUUID());
      }

      try {
        // Event-driven turn loop: translate events via EventTranslator + dispatch.
        // Arm the attribution gate also on a recent cancel: the abandoned turn
        // is still finalising in the backend (the stop kills the generation
        // but finalisation trails it), and its leftover deltas stream past the
        // subscribe of this new prompt (see the gate comment in runEventTurn).
        const gateArmed =
          preempted ||
          Date.now() - (server.lastCancelledAt.get(zcodeSid) ?? 0) < CANCEL_RESIDUE_WINDOW_MS;
        const result = await runEventTurn(
          server,
          listener,
          monitor,
          differ,
          cx,
          acpSid,
          chunkMsgId,
          turn,
          gateArmed,
        );

        // Auto-compact: if context usage exceeds the threshold, compact before
        // the NEXT prompt needs the room. Configured via
        // ZCODE_ACP_AUTO_COMPACT_THRESHOLD (absolute token count; 0/unset =
        // disabled). On end_turn ONLY. A turn the user stopped goes idle as
        // soon as it unwinds and arms nothing (it used to arm too — "a
        // cancelled long turn leaves the context at its largest"): the
        // compaction reports the session busy for as long as it runs, minutes
        // on a full context, so stopping a long turn left the client spinning
        // and a second stop landed on a compaction it must not kill (observed
        // 2026-12-08, reported as "the stop does not work"). The context
        // stays as it is; the next turn that runs to its end arms it. Every
        // other cancel (a preempt has a new prompt already on its way, which
        // would meet the compaction at the send gate) and max_turn_requests
        // skip compaction, as does a stall-recovered end_turn (the completion
        // was inferred by the stall heuristic, not confirmed by
        // turn.completed — compressing an in-flight task's work would destroy
        // it).
        // ARMED here, RUN detached from the finally: awaiting it inside the
        // turn kept the finished turn in pendingTurns for the whole
        // compaction, so any cancel/follow-up preempt killed the compaction's
        // internal turn (stop) while waitForTurnIdle
        // still reported a false "✓ compressed". Detached, the response
        // returns at once and the running indicator settles before the
        // compaction too.
        autoCompactDue =
          opts.autoCompact !== false && result.stopReason === "end_turn" && !turn.stallRecovered;
        lastUsage = result.usage ?? undefined;
        lastLlmMs = turnFiguresOf(result)?.llmMs;

        return result;
      } catch (e) {
        // Held prompt chain: the ORIGINAL prompt was already delivered and
        // its reply is in the context (primaryDone = the first backend turn
        // of this prompt reached its terminal). A failure of an ADOPTED
        // follow-up turn — or a backend loss while holding — must NOT
        // respawn+resend and must NOT re-enter the send ladder: upstream
        // does not re-deliver a failed follow-up either. One notice, then a
        // normal end_turn. Goal-loop rounds keep throwing so the driver
        // pauses as today; a cancelled turn keeps propagating as today.
        if (turn.primaryDone && !turn.cancelled && e instanceof TurnFailedError) {
          if (turn.goalLoop) throw turnFailureRequestError(e);
          warn(
            `held prompt: adopted follow-up turn failed (${formatTurnError(
              e.turnError,
            )}); keeping the session usable`,
          );
          // A refused follow-up is not continued by sending a message — the
          // refusal answers the next one just the same.
          const heldDetail = turnFailureDetail(e);
          await sendTextChunk(
            cx,
            acpSid,
            isContentBlockedTurnError(e.turnError)
              ? messages().contentBlocked(heldDetail)
              : messages().heldFollowUpFailed,
            randomUUID(),
          );
          return { stopReason: "end_turn" };
        }
        // Backend lost (process died / storage closed mid-turn): recover by
        // respawning the backend and reloading the session, then retry the
        // turn. The session file is intact — only the process is gone.
        if (e instanceof TurnFailedError && !turn.cancelled && isBackendLostError(e.turnError)) {
          if (backendLostRetries >= MAX_BACKEND_LOST_RETRIES) {
            const detail = turnFailureDetail(e);
            if (await settleFailedTurn(cx, acpSid, turn, opts, e, "backendLost")) {
              noteV2Degraded(server, acpSid, detail, "failed");
              return degradedEndTurn(detail);
            }
            throw turnFailureRequestError(e);
          }
          backendLostRetries++;
          const lostDetail = formatTurnError(e.turnError);
          log(
            `  [recover] backend lost (${lostDetail}) — respawning and reloading session ${zcodeSid} (recovery ${backendLostRetries}/${MAX_BACKEND_LOST_RETRIES})`,
          );
          // The backend is process-wide: every other session's in-flight turn
          // on it is dead too — cancel them so their loops unwind instead of
          // hanging on the dead reader. goalLoop turns are skipped: they have
          // their OWN backend-lost recovery (driver-level respawn + reload);
          // marking them cancelled here would end their loop as "paused" and
          // defeat the recovery this commit exists for. Skipped loops hit the
          // dead-reader fast-fail below and recover on their own. This turn
          // may still be marked (non-goal-loop caller); restore its flags so
          // the retry below is not mistaken for a user cancel.
          server.cancelAllPendingTurns(true);
          turn.cancelled = false;
          turn.stopSent = false;
          // Kill the broken instance unless it already died — and only null
          // the server's reference when it still points at OUR instance, so a
          // concurrent respawn by someone else is never murdered.
          if (!backend.isDead) {
            if (server.backend === backend) server.backend = null;
            void backend
              .close()
              .catch((err: unknown) =>
                warn(
                  `recover: backend kill failed: ${err instanceof Error ? err.message : String(err)}`,
                ),
              );
          }
          try {
            backend = await server.ensureBackend();
            listener = new EventStreamListener(backend, zcodeSid);
            monitor = new TurnMonitor(backend, zcodeSid, () => server.nextId());
            await reloadBackendSession(server, acpSid, zcodeSid);
            await listener.subscribe(() => server.nextId());
            residentBackend = backend;
            backend.registerEventListener(zcodeSid, listener);
          } catch (recoverErr) {
            warn(
              `recover: backend respawn/reload failed: ${recoverErr instanceof Error ? recoverErr.message : String(recoverErr)}`,
            );
            const detail = turnFailureDetail(e);
            if (await settleFailedTurn(cx, acpSid, turn, opts, e, "backendLost")) {
              noteV2Degraded(server, acpSid, detail, "failed");
              return degradedEndTurn(detail);
            }
            throw turnFailureRequestError(e);
          }
          differ.markSeen(await fetchMessagesSinceAnchor(server, zcodeSid, differ.historyAnchor));
          await sendTextChunk(
            cx,
            acpSid,
            messages().backendRecovered(backendLostRetries, MAX_BACKEND_LOST_RETRIES),
            randomUUID(),
          );
          // The retry notice at the top of the next attempt would duplicate
          // the recovery announcement above.
          suppressRetryNotice = true;
          continue;
        }
        // Transient failures and one-shot gateway blips are retried; a
        // terminal turn error degrades on an ordinary prompt (settleFailedTurn)
        // and propagates for the rounds whose owner handles it (goal loop,
        // sandbox continuation) or a cancelled turn. Send failures propagate
        // to the caller.
        if (e instanceof TurnFailedError) {
          // A content-safety refusal judges the CONTENT, so it is terminal
          // even when a transient-looking wrapper or a gateway-blip cause
          // code says otherwise: a resend re-submits the refused request
          // verbatim and can only be refused again.
          const contentBlocked = isContentBlockedTurnError(e.turnError);
          const transient = !contentBlocked && isTransientTurnError(e.turnError);
          // A relay gateway's transient fault arrives as a request-failure
          // cause code the upstream classifier marked non-retryable — its
          // verdict judges the request shape, not the gateway's health
          // (observed 2026-10-28: intermittent 400 invalid_request_error from
          // a forwarding gateway, resend succeeded). Give those a bounded
          // resend too; quota/context-exceeded/model-not-found stay terminal.
          const gatewayBlip = !transient && !contentBlocked && isGatewayBlipTurnError(e.turnError);
          if (attempt < MAX_TURN_ATTEMPTS && !turn.cancelled && (transient || gatewayBlip)) {
            lastTurnError = e.turnError;
            continue;
          }
          if (!transient && !gatewayBlip) {
            const detail = turnFailureDetail(e);
            if (
              await settleFailedTurn(
                cx,
                acpSid,
                turn,
                opts,
                e,
                contentBlocked ? "contentBlocked" : "failed",
              )
            ) {
              noteV2Degraded(server, acpSid, detail, contentBlocked ? "contentBlocked" : "failed");
              return degradedEndTurn(detail);
            }
            throw turnFailureRequestError(e);
          }
          // Retries exhausted on a transient/gateway-blip failure: degrade
          // gracefully below (user-visible notice + end_turn, goal-loop
          // pauses via its structured throw) instead of a hard error that
          // stops the session. A cancelled turn keeps the raw propagate.
          if (turn.cancelled) throw e;
          lastTurnError = e.turnError;
          break;
        }
        throw e;
      }
    }

    // All retries exhausted on a transient error → degrade gracefully. Keep the
    // session usable so the user can resend the message instead of the editor
    // surfacing a hard error and stopping. Skip auto-compact here: compaction
    // after a failed turn is more likely to confuse state than help.
    // Goal-loop turns are the exception: returning end_turn here would let the
    // driver parse the PREVIOUS round's assistant text as this round's verdict
    // and mis-mark the ticket done — throw so the loop pauses cleanly instead.
    if (turn.goalLoop) {
      throw turnFailureRequestError(new TurnFailedError(lastTurnError ?? {}));
    }
    const errMsg = formatTurnError(lastTurnError) || "turn failed after retries";
    await sendTextChunk(cx, acpSid, messages().requestFailed(errMsg), randomUUID());
    noteV2Degraded(server, acpSid, errMsg, "failed");
    return degradedEndTurn(errMsg);
  } finally {
    backend.unregisterEventListener(zcodeSid, listener);
    server.pendingTurns.delete(requestId);
    // V2: if upstream already auto-drained a queued turn while runEventTurn was
    // finishing its completion diff (before `turn.primaryDone` flipped),
    // BackgroundTaskListener skipped adoption because this loop still owned the
    // session. Hand that buffered `turn.started` (and any trailing events) to
    // runOrphanTurn synchronously so it registers in pendingTurns BEFORE the
    // `stillBusy` check below — no false idle, no racing compaction, no dropped
    // turn.
    if (
      turn.face === "v2" &&
      !turn.cancelled &&
      !backend.isDead &&
      server.v2?.held(server, acpSid) &&
      ![...server.pendingTurns.values()].some((t) => t.zcodeSid === zcodeSid)
    ) {
      const chained = listener.takeQueuedTurnStarted?.();
      if (chained && isAdoptableTurnStarted(server, zcodeSid, chained.started)) {
        void runOrphanTurn(server, acpSid, zcodeSid, chained.started, chained.rest).catch(
          (e: unknown) =>
            warn(
              `  [v2] chained turn hand-off failed: ${e instanceof Error ? e.message : String(e)}`,
            ),
        );
      }
    }
    // Turn end = session activity — refresh the discovery summary and mark the
    // session discoverable regardless of outcome (end_turn, cancelled, retries
    // exhausted). EXCEPT when a remote close retired the conversation while
    // this turn was running (ADR-0006 force close): the close deletes the
    // summary and only waits a bounded ~3s for the turn, so a turn settling
    // after that would re-advertise a conversation the user ended — the
    // desktop's row that vanished, resurrected, then lingered (2026-10-22).
    // A turn STARTED after the retirement is genuine new use and re-arms.
    if (!server.wasDiscoveryRetiredSince(acpSid, turnStartedAt)) {
      server.markSessionActive(acpSid);
    }
    // Refresh the backend-loaded verification — but only on an instance this
    // turn proved resident (a successful subscribe) that is STILL the live
    // backend: an unconditional stamp let a failed backend-lost recovery
    // vouch for a session the respawned backend never loaded (empty replays
    // for the whole TTL window — same family as the respawn-stamp bug, found
    // in review 2026-10).
    if (residentBackend && residentBackend === server.backend && !residentBackend.isDead) {
      server.markBackendLoaded(acpSid);
    }
    // Report "running" only while no other turn for the session took over
    // (see sessionStillBusy). The usage extras ride along only when the turn
    // reported usage — a bare end keeps the exact pre-extras payload shape.
    const stillBusy = sessionStillBusy();
    // The idle snapshot keeps the last turn's readouts: a turn that reported
    // no usage (a cancel) clears the clocks instead of leaving its
    // predecessor's on the next snapshot.
    noteV2TurnClocks(
      server,
      acpSid,
      lastUsage ? { turnMs: Date.now() - turnStartedAt, llmMs: lastLlmMs } : {},
    );
    await emitTurnState(
      stillBusy,
      lastUsage
        ? {
            usage: lastUsage,
            turnMs: Date.now() - turnStartedAt,
            ...(lastLlmMs != null ? { llmMs: lastLlmMs } : {}),
          }
        : undefined,
    );
    // Start the armed auto-compact ONLY now, after deregistration and the
    // idle state transition: from here on a cancel or follow-up prompt finds
    // no turn to preempt (the compaction is untouchable housekeeping), and a
    // prompt racing it is rejected outright instead of killing it.
    // Armed only when nothing took over the session: the chained hand-off
    // above registered its turn BEFORE the stillBusy check, and that turn is
    // already on its way — a compaction armed now would meet it at the send
    // gate and bounce it. Its own end arms the next one.
    let compaction: Promise<void> | undefined;
    if (autoCompactDue && !stillBusy) {
      try {
        const { runAutoCompactDetached } = await import("../config/auto-compact.js");
        compaction = runAutoCompactDetached(server, cx, acpSid, zcodeSid);
      } catch (e) {
        // Never let the arming failure mask the completed turn's result.
        warn(`auto-compact arming failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    // V2: upstream re-evaluates queue auto-drain only after a v4-started turn;
    // this turn was not one when it came through the legacy send. Wait for any
    // armed detached compaction (including a below-threshold check) before
    // nudging the queue or offering idle suggestions: otherwise the nudge races
    // `autoCompactInFlight` and promotes the queued prompt during compaction.
    // A cancelled turn bypasses the tracker-phase guard: the stop pair already
    // killed the generation, but upstream publishes no phase change for a
    // stop-terminated turn, so the guard would skip the nudge forever and the
    // queued item would strand (observed live 2026-12-11).
    if (turn.face === "v2" && !stillBusy) {
      void (compaction ?? Promise.resolve())
        .then(async () => {
          await nudgeV4QueueDrain(server, zcodeSid, { ignoreForeground: turn.cancelled });
          await offerPromptSuggestions(server, acpSid);
        })
        .catch(() => undefined);
    }
  }
}

interface PendingPromptFlight {
  acpSid: string;
  owner: unknown;
  /** A successful resume replaces a selection, but only close ends the submitting view. */
  senderClosed?: boolean;
  /** The views that kept this delivery alive across an explicit close. */
  retainedBy?: OpeningView[];
  zcodeSid?: string;
  pending?: { materializedSid?: string };
  stored?: LazySessionRecord;
  cancelled: boolean;
  cancel(): void;
  stillBound(): boolean;
  finish(): void;
}

class PromptSetupCancelled extends Error {}

function checkPendingPrompt(flight?: PendingPromptFlight, checkSession?: () => void): void {
  if (!flight) return;
  if (flight.cancelled) throw new PromptSetupCancelled();
  // Before resolution, keyed V2 reports its protocol error for a changed binding.
  checkSession?.();
  if (!flight.stillBound()) throw new PromptSetupCancelled();
}

export interface OpeningView {
  acpSid: string;
  /** Stable across the SDK's per-request wrappers on this connection. */
  owner: unknown;
  selectedSid?: string;
}

interface PromptSetup {
  /** Delivery follows the input even after its window detaches or changes views. */
  flights: Set<PendingPromptFlight>;
  /** Each connection has one view per spelling, possibly opened several times. */
  openings: Map<unknown, Set<OpeningView | PendingPromptFlight>>;
  closes: Set<{ zcodeSid: string; settled: Promise<void> }>;
  pendingMenus: Set<string>;
}

const promptSetups = new WeakMap<ZcodeAcpServer, PromptSetup>();

function promptSetup(server: ZcodeAcpServer): PromptSetup {
  let setup = promptSetups.get(server);
  if (!setup) {
    setup = { flights: new Set(), openings: new Map(), closes: new Set(), pendingMenus: new Set() };
    promptSetups.set(server, setup);
  }
  return setup;
}

/** Keep earlier selections underneath a tentative one. A failed request
 * reveals its predecessor. A published selection replaces it, even after
 * the new input has handed off to a registered turn. */
function trackOpening(setup: PromptSetup, request: OpeningView | PendingPromptFlight) {
  const { owner, acpSid } = request;
  const requests = setup.openings.get(owner) ?? new Set<OpeningView | PendingPromptFlight>();
  setup.openings.set(owner, requests);
  requests.add(request);
  return (published: boolean) => {
    if (!requests.has(request)) return; // Already closed or superseded.
    if (published) {
      for (const earlier of requests) {
        if (earlier === request) break;
        if (earlier.acpSid === acpSid) requests.delete(earlier);
      }
    }
    requests.delete(request);
    if (!requests.size) setup.openings.delete(owner);
  };
}

export function trackResumingAlias(server: ZcodeAcpServer, resume: OpeningView) {
  const release = trackOpening(promptSetup(server), resume);
  return (published: boolean) => {
    release(published);
    if (!published) recheckRetainedInputs(server, resume.owner, [resume.acpSid]);
  };
}

/** Reopening a closed view must not inherit its outstanding requests. */
export function forgetOpeningView(server: ZcodeAcpServer, acpSid: string, client: unknown): void {
  const openings = promptSetups.get(server)?.openings;
  const owner = clientConnectionRoot(client) ?? client;
  const requests = openings?.get(owner);
  if (!requests) return;
  for (const request of requests) {
    if (request.acpSid === acpSid) requests.delete(request);
  }
  if (!requests.size) openings?.delete(owner);
}

/** A peer may materialize this very placeholder or restore the original
 * backend id. A local /resume to another conversation loses the input. */
function matchesLocalBinding(server: ZcodeAcpServer, flight: PendingPromptFlight): boolean {
  const current = server.resolveSid(flight.acpSid) ?? server.pendingSessions.get(flight.acpSid);
  const target = flight.zcodeSid ?? flight.pending?.materializedSid ?? flight.pending;
  if (target !== undefined) return current === target;
  return current === undefined || current === flight.stored?.zcodeSid;
}

function promptTarget(flight: PendingPromptFlight): string | undefined {
  return flight.zcodeSid ?? flight.pending?.materializedSid ?? flight.stored?.zcodeSid;
}

/** An unverified input can still fail. Keep the original view until this
 * connection's prompt actually has a published binding for the alias. */
function hasPublishedTarget(server: ZcodeAcpServer, flight: PendingPromptFlight): boolean {
  const target = promptTarget(flight);
  return target !== undefined && server.resolveSid(flight.acpSid) === target;
}

/** Track the prompt through async setup, including V2's initial conversation attach. */
export function registerPromptFlight(
  server: ZcodeAcpServer,
  acpSid: string,
  client: unknown,
): PendingPromptFlight {
  const setup = promptSetup(server);
  const owner = clientConnectionRoot(client) ?? client;
  const zcodeSid = server.resolveSid(acpSid);
  const pending = zcodeSid === undefined ? server.pendingSessions.get(acpSid) : undefined;
  const flight: PendingPromptFlight = {
    acpSid,
    owner,
    zcodeSid,
    pending,
    cancelled: false,
    cancel: () => {
      flight.cancelled = true;
      // A slow workspace check can outlive the cancel. Give the view back
      // now, without waiting for the cancelled request to unwind.
      releaseView(hasPublishedTarget(server, flight));
    },
    stillBound: () => {
      // A different bridge can rebind a cold alias even while this bridge
      // is verifying or resuming it. Only a shared placeholder may acquire
      // its own new id during setup.
      if (!matchesLocalBinding(server, flight)) return false;
      if (!flight.stored || flight.pending) return true;
      return sameStoredSession(flight.stored, recoverableSession(server, acpSid));
    },
    finish: () => {
      if (setup.flights.delete(flight)) releaseView(hasPublishedTarget(server, flight));
    },
  };
  setup.flights.add(flight);
  const releaseView = trackOpening(setup, flight);
  return flight;
}

/** Each force-close owns its own signal, even when two closes overlap. */
export function pausePromptRegistration(server: ZcodeAcpServer, zcodeSid: string): () => void {
  const { closes } = promptSetup(server);
  let release!: () => void;
  const settled = new Promise<void>((resolve) => {
    release = resolve;
  });
  const close = { zcodeSid, settled };
  closes.add(close);
  return () => {
    closes.delete(close);
    release();
  };
}

export function pendingSessionClose(
  server: ZcodeAcpServer,
  zcodeSid: string,
): Promise<void> | undefined {
  for (const close of promptSetup(server).closes) {
    if (close.zcodeSid === zcodeSid) return close.settled;
  }
  return undefined;
}

/** Resolve one current selection per connection and spelling. A published
 * selection needs no override: the live attachment already identifies it.
 * Never let one connection's selection replace another's. */
function attachingViews(server: ZcodeAcpServer, setup = promptSetups.get(server)): OpeningView[] {
  const views: OpeningView[] = [];
  for (const [owner, requests] of setup?.openings ?? []) {
    const current = new Map<string, OpeningView>();
    for (const request of requests) {
      const { acpSid } = request;
      if (server.pendingSessions.has(acpSid)) continue;
      const mapped = server.resolveSid(acpSid);
      if ("stillBound" in request) {
        if (hasPublishedTarget(server, request)) {
          current.delete(acpSid);
        } else if (request.stored && !request.pending) {
          // A peer can publish a different binding while this input is staged.
          // Only a current record can select a target before validation.
          if (sameStoredSession(request.stored, recoverableSession(server, acpSid))) {
            current.set(acpSid, { owner, acpSid, selectedSid: request.stored.zcodeSid });
          } else if (!mapped && !current.has(acpSid)) {
            current.set(acpSid, { owner, acpSid });
          }
        }
      } else if (request.selectedSid !== undefined) {
        // A raw-id resume has also selected a target. Until publication,
        // another bridge can repoint that spelling on disk without changing
        // the request already sent to the backend.
        if (request.selectedSid === mapped) current.delete(acpSid);
        else current.set(acpSid, request);
      } else if (!mapped) {
        const record = lookupLazySession(acpSid);
        if (record?.zcodeSid && record.zcodeSid !== acpSid) {
          current.set(acpSid, {
            owner,
            acpSid,
            selectedSid: recoverableSession(server, acpSid, record)?.zcodeSid,
          });
        }
      }
    }
    views.push(...current.values());
  }
  return views;
}

/** A caller without a selection can only use an unpublished alias when
 * both its current record and the in-flight selections agree. */
function sharedTarget(
  server: ZcodeAcpServer,
  alias: string,
  views: OpeningView[],
): string | undefined {
  let shared: string | undefined;
  for (const { selectedSid } of views) {
    if (selectedSid === undefined) continue;
    if (selectedSid === alias || (shared !== undefined && shared !== selectedSid)) return undefined;
    shared = selectedSid;
  }
  return shared && recoverableSession(server, alias)?.zcodeSid === shared ? shared : undefined;
}

function isRawSession(server: ZcodeAcpServer, opening: OpeningView[], sid: string) {
  if (server.sessionMap?.has(sid) || server.pendingSessions?.has(sid)) return false;
  // Cancelling a staged input releases its view immediately. Its stored
  // alias still names that input until cleanup, even if a different
  // conversation happens to use the same string as its backend id.
  for (const flight of promptSetups.get(server)?.flights ?? []) {
    if (flight.acpSid === sid && flight.stored) return false;
  }
  if (opening.some((view) => view.acpSid === sid && view.selectedSid !== sid)) return false;
  // The alias survives a failed or cancelled workspace check. Its record
  // rules out an unrelated raw id, but cannot authorize a stop on its own.
  const stored = lookupLazySession(sid);
  return !stored || stored.zcodeSid === sid;
}

/** Match an input's original conversation against the views that still hold it.
 * This lookup never grants authority to stop or retire a backend session. */
function conversationViews(
  server: ZcodeAcpServer,
  opening: OpeningView[],
  sessionId: string,
  inputSid: string | undefined,
  rawInput = inputSid !== undefined && isRawSession(server, opening, inputSid),
) {
  const live: string[] = [];
  if (inputSid !== undefined) {
    for (const [alias, target] of server.sessionMap ?? []) {
      if (target === inputSid) live.push(alias);
    }
  }
  const hasMapping = live.length > 0;
  if (inputSid !== undefined && rawInput) live.push(inputSid);

  // Intersect per-request targets with the registry's live attachments.
  const candidates = new Set(inputSid === undefined ? [sessionId] : live);
  for (const view of opening) {
    if (inputSid !== undefined && view.selectedSid === inputSid) candidates.add(view.acpSid);
  }
  const matchesView = (sid: string, root: unknown) => {
    const view = opening.find((entry) => entry.acpSid === sid && entry.owner === root);
    if (view) return view.selectedSid === inputSid;
    return inputSid === undefined || live.includes(sid);
  };
  const holderIds = [...candidates];
  const holders = (): OpeningView[] => {
    const held: OpeningView[] = [];
    for (const acpSid of holderIds) {
      for (const cx of server.clients.holdersOf([acpSid])) {
        const owner = clientConnectionRoot(cx) ?? cx;
        if (matchesView(acpSid, owner)) held.push({ acpSid, owner });
      }
    }
    return held;
  };
  return { live, hasMapping, holderIds, matchesView, holders };
}

function refreshInputHolders(
  server: ZcodeAcpServer,
  flight: PendingPromptFlight,
  opening = attachingViews(server),
) {
  const views = conversationViews(server, opening, flight.acpSid, promptTarget(flight));
  flight.retainedBy = views.holders();
  if (!flight.retainedBy.length) flight.cancel();
}

/** An attachment belongs to the conversation chosen when it was submitted.
 * A later resume on the same connection can select a different conversation
 * under the very same alias. Check each affected input against its own views. */
function recheckRetainedInputs(
  server: ZcodeAcpServer,
  owner: unknown,
  aliases: string[],
  closing?: ReadonlySet<PendingPromptFlight>,
) {
  const setup = promptSetups.get(server);
  if (!setup) return;
  let opening: OpeningView[] | undefined;
  const affected = (view: OpeningView) => view.owner === owner && aliases.includes(view.acpSid);
  for (const flight of setup.flights) {
    const senderClosing = closing && affected(flight);
    if (senderClosing) flight.senderClosed = true;
    // The primary conversation gets its own check after any forced stop settles.
    if (flight.cancelled || closing?.has(flight)) continue;
    if (!senderClosing && !flight.retainedBy?.some(affected)) continue;
    opening ??= attachingViews(server, setup);
    refreshInputHolders(server, flight, opening);
  }
}

/** Resolve delivery, view ownership and backend authority separately. */
export function resolveSessionForStop(
  server: ZcodeAcpServer,
  sessionId: string,
  {
    stoppedSid,
    client,
    operation = "close",
  }: {
    stoppedSid?: string;
    client?: unknown;
    operation?: "cancel" | "close";
  } = {},
) {
  const setup = promptSetups.get(server);
  const opening = attachingViews(server, setup);
  const owner = clientConnectionRoot(client) ?? client;
  const quoted = opening.filter((view) => view.acpSid === sessionId);
  const own = quoted.find((view) => view.owner === owner);
  const mapped = server.resolveSid(sessionId);
  const raw = isRawSession(server, opening, sessionId);
  const fallback = mapped ?? (raw ? sessionId : sharedTarget(server, sessionId, quoted));
  // A stop already sent pins the target across the force-settle wait.
  const inputSid = stoppedSid ?? (own ? own.selectedSid : fallback);
  const { live, hasMapping, holderIds, matchesView, holders } = conversationViews(
    server,
    opening,
    sessionId,
    inputSid,
    inputSid === sessionId ? raw : undefined,
  );
  // Only a published mapping (including one confirming a raw id) can
  // authorize backend effects. Never stamp an unpublished alias as retired.
  // A raw selection belongs to its own connection. It does not let a
  // different caller bypass a stored alias with the same spelling.
  const selectedRaw = own?.selectedSid === sessionId;
  const published = mapped ?? ((raw || selectedRaw) && hasMapping ? sessionId : undefined);
  const zcodeSid = stoppedSid ?? (published === inputSid ? published : undefined);
  // On a conflict the published summary belongs to a different request.
  // The caller can drop its view, but none of those ids may be retired.
  const aliases = zcodeSid !== undefined ? live : published ? [] : [sessionId];
  const viewIds =
    zcodeSid === undefined ? [sessionId] : holderIds.filter((sid) => matchesView(sid, owner));

  // Match the input itself, even between two other requests publishing
  // different mappings. A publication can authorize retirement only while
  // it agrees with the input. Drafts without a target match by alias alone.
  const pending = new Set<PendingPromptFlight>();
  let hasBoundInput = false;
  for (const flight of setup?.flights ?? []) {
    if (flight.cancelled) continue;
    const { acpSid, stored } = flight;
    const selected = promptTarget(flight);
    const bound = server.resolveSid(acpSid);
    // /resume can remove and replace a mapping before restoring it. The
    // sender's cancel and a bridge close still address the submitted id.
    // Once that view closes, only the original conversation can withdraw
    // its retained input. Reopening the id does not inherit the old request.
    const direct =
      !stoppedSid &&
      !flight.senderClosed &&
      acpSid === sessionId &&
      (client === undefined || (operation === "cancel" && flight.owner === owner));
    if (!direct && selected !== inputSid) continue;
    if (selected === undefined && (acpSid !== sessionId || (!flight.pending && !stored))) continue;
    if ((bound || flight.pending) && matchesLocalBinding(server, flight)) hasBoundInput = true;
    pending.add(flight);
  }
  return {
    zcodeSid,
    aliases,
    viewIds,
    recheckRetained(detached: string[]) {
      recheckRetainedInputs(server, owner, detached, pending);
    },
    keepForHolders() {
      if (!pending.size && !opening.length) return server.clients.holdersOf(holderIds).length > 0;
      const remaining = holders();
      if (!remaining.length) return false;
      for (const flight of pending) flight.retainedBy = remaining;
      return true;
    },
    hasBoundInput,
    hasPending: pending.size > 0,
    cancelPending() {
      for (const flight of pending) flight.cancel();
    },
  };
}

/** One prompt round: subscribe-before-send, run the event-driven turn loop. */
async function runPrompt(
  server: ZcodeAcpServer,
  params: acp.PromptRequest,
  cx: acp.AgentContext,
  requestId: number | string,
  aliasWrites: Promise<void>[],
  continuationRound: SandboxContinuationRound | undefined = undefined,
  client?: acp.AgentContext,
  opts: PromptRunOptions = {},
): Promise<acp.PromptResponse> {
  const flight = opts.flight ?? registerPromptFlight(server, params.sessionId, client ?? cx);
  // Staged files have no GC. Until the turn commits, a cancel, rejected
  // gate or intercepted command must discard the files this prompt owns.
  let attachments: NativePromptAttachment[] = [];
  const discardStagedFiles = (): void => {
    for (const a of attachments) {
      if (a.localPath) void unlink(a.localPath).catch(() => undefined);
    }
    attachments = [];
  };
  const cancelBeforeSend = (): acp.PromptResponse => {
    discardStagedFiles();
    opts.onCancelledBeforeSend?.();
    return { stopReason: "cancelled" };
  };
  let backend: ZcodeBackend;
  let text: string;
  let zcodeSid: string;
  let turn: PendingTurn;
  // Only a preempted prompt can see listener residue from a prior turn.
  // Otherwise events before turn.started belong to a backend-owned turn.
  let preempted = false;
  let parked: Promise<acp.PromptResponse> | undefined;
  let compactBusy = false;

  try {
    // Snapshot only cold aliases. Do not publish a mapping or placeholder
    // until after content validation and the normal workspace checks.
    if (flight.zcodeSid === undefined && !flight.pending) {
      flight.stored = recoverableSession(server, params.sessionId);
    }
    // Global sandbox flip: `sandbox.enabled` turned on in the user config (or
    // ZCODE_ACP_SANDBOX=1 exported) after the backend spawned unsandboxed must
    // arm on THIS prompt, not on the next bridge restart — kill the old
    // process; the ensureBackend() below respawns under the profile and the
    // subscribe-recovery path reloads the session. No-op unless the switch
    // flipped mid-run.
    await server.applySandboxFlip();
    checkPendingPrompt(flight, opts.checkSession);
    backend = await server.ensureBackend();
    checkPendingPrompt(flight, opts.checkSession);

    ({ text, attachments } = await convertPromptContent(
      params.prompt,
      path.join(zcodeHomeDir(), "v2", "acp-attachments"),
    ));
    checkPendingPrompt(flight, opts.checkSession);
    // Materialize a lazy session/new placeholder on first use. Placed after the
    // empty-prompt check so an invalid request doesn't create a backend session.
    const wasPending = !server.resolveSid(params.sessionId);
    zcodeSid = (await resolveSessionForRequest(server, params.sessionId, { prompt: flight }))
      .zcodeSid;
    flight.zcodeSid = zcodeSid;
    const shouldCancel = () => flight.cancelled || !flight.stillBound();
    // Creation installs the mapping even when this prompt was cancelled.
    // Keep the first live menu due until a prompt actually publishes it.
    const { pendingMenus } = promptSetup(server);
    if (wasPending) pendingMenus.add(zcodeSid);
    if (shouldCancel()) return cancelBeforeSend();
    if (pendingMenus.has(zcodeSid)) {
      const { emitConfigOptionUpdate } = await import("../config/options.js");
      if (shouldCancel()) return cancelBeforeSend();
      const published = await emitConfigOptionUpdate(
        server,
        cx,
        params.sessionId,
        zcodeSid,
        "model",
      ).catch(() => undefined);
      // A closed connection silently drops updates even when the publish
      // resolves. Keep the first menu due if cancellation won during the read.
      if (shouldCancel()) return cancelBeforeSend();
      if (published) pendingMenus.delete(zcodeSid);
    }
    // Re-arm the session's out-of-band listeners (background tasks, backend
    // titles): a mid-session backend respawn (sandbox flip, dynamic allow
    // batches, dead-reader recovery) replaces the instance the listeners were
    // registered on — ensureBackgroundListener re-registers on the current one.
    await server.ensureBackgroundListener(zcodeSid);
    if (shouldCancel()) return cancelBeforeSend();

    // Slash-command interception: dispatches directly to ZCode methods and
    // returns end_turn without entering the turn loop. Known passthrough
    // commands and unknown /x both return null for the normal turn loop.
    const { handleSlashCommand } = await import("./slash.js");
    if (shouldCancel()) return cancelBeforeSend();
    // `client` (the requesting connection) rides along so replay-shaped slash
    // dispatch — /resume's history replay above all — targets that connection
    // instead of the broadcast cx (see resumeIntoSession).
    const intercepted = !params.prompt.every((block) => block.type === "text")
      ? null
      : await handleSlashCommand(server, cx, params.sessionId, zcodeSid, text, client, aliasWrites);
    if (intercepted) {
      discardStagedFiles();
      await emitSessionTurnState(server, params.sessionId, false, cx);
      return intercepted;
    }
    if (shouldCancel()) return cancelBeforeSend();

    // Register self + preempt others under a per-session lock. The lock
    // serializes the critical section so that two concurrent prompts (B, C) for
    // the same session can't both miss each other and register at once: C waits
    // for B's section, by which point B is in pendingTurns, so C's preempt finds
    // and cancels B. Registering INSIDE the lock is what makes the new turn
    // visible to the next prompt's preempt scan.
    turn = {
      zcodeSid,
      acpSid: params.sessionId,
      cancelled: false,
      ...(opts.face ? { face: opts.face } : {}),
      ...(opts.inputId ? { inputId: opts.inputId } : {}),
      ...(opts.onTurnStarted
        ? {
            onTurnStarted: (started: TurnStartedInfo) => {
              // A backend-owned turn can start between this prompt's send and
              // its own turn. Adopt a persisted id only when the reported input
              // matches the text this pipeline actually submitted.
              if (opts.face === "v2") {
                if (started.inputSource && started.inputSource !== "user_prompt") return;
                if (turn.inputId && started.inputId !== undefined) {
                  if (started.inputId !== turn.inputId) return;
                } else {
                  if (started.input === undefined) {
                    opts.onTurnStarted?.({ ...started, messageId: undefined });
                    return;
                  }
                  if (started.input !== text) return;
                }
              }
              opts.onTurnStarted?.(started);
            },
          }
        : {}),
    };

    // Compaction hold. A detached auto-compact holds the backend prompt lock for
    // minutes; queueing BEHIND the lock is fatal for a subscribed listener (the
    // compaction's internal-turn stream would be dispatched as THIS prompt's
    // output, its turn.completed ending the turn before the real reply starts).
    // So the wait happens HERE — before the turn registers, before the listener
    // subscribes — where it is residue-free by construction: the prompt then
    // proceeds through the normal send path, and the send-retry loop absorbs the
    // tail of the lock window if the compaction is still winding down. This is
    // the same pre-subscribe shape the goal-loop driver and the sandbox
    // continuations already use; a user-facing prompt now gets it too instead of
    // being rejected with "resend after the ✓ line" — the message the user typed
    // is delivered, the session keeps showing as executing, and there is nothing
    // to resend. Never wait while holding the preempt lock: a long wait would
    // block other sessions' register/preempt critical sections.
    if (server.autoCompactInFlight.has(zcodeSid)) {
      // Tell the user BEFORE the wait, not after: the wait can run for minutes,
      // and silence for that long is exactly what made the old rejection read as
      // "my message vanished". Announced here the client shows the hold notice
      // while the spinner stays live (the turn is not registered yet, so the
      // notice is the only feedback during the window).
      await sendTextChunk(cx, params.sessionId, messages().autoCompactHeld, randomUUID());
      if (shouldCancel()) return cancelBeforeSend();
      const { waitForAutoCompactIdle } = await import("../config/auto-compact.js");
      if (shouldCancel()) return cancelBeforeSend();
      const settled = await waitForAutoCompactIdle(server, zcodeSid);
      if (shouldCancel()) return cancelBeforeSend();
      if (!settled) {
        // The compaction outlived AUTO_COMPACT_SETTLE_MS. Sending anyway would
        // hit the busy-reject inside runOneTurn and land in the same trap; reject
        // so the user can resend against a known-settled session.
        compactBusy = true;
      } else {
        log("session/prompt: held for a detached auto-compact, now sending");
      }
    }
    if (continuationRound && server.autoCompactInFlight.has(zcodeSid)) {
      // A second compaction armed while this continuation waited out the first:
      // wait again (still pre-subscribe, still residue-free).
      const { waitForAutoCompactIdle } = await import("../config/auto-compact.js");
      if (shouldCancel()) return cancelBeforeSend();
      await waitForAutoCompactIdle(server, zcodeSid);
      if (shouldCancel()) return cancelBeforeSend();
    }
    // Check inside the registration critical section, but wait OUTSIDE it.
    // A holder can veto the close while the stopped turn is settling. Retry
    // under the lock in case another close or prompt arrived in the meantime.
    for (;;) {
      let closing: Promise<void> | undefined;
      await withPreemptLock(server, zcodeSid, async () => {
        if (shouldCancel()) {
          flight.cancel();
          return;
        }
        closing = pendingSessionClose(server, zcodeSid);
        if (closing) return;
        // After the sender closed, a provisional holder can disappear or
        // switch targets. Transport loss alone does not withdraw an input.
        if (flight.senderClosed && flight.retainedBy) {
          refreshInputHolders(server, flight);
          if (flight.cancelled) return;
        }
        // The goal driver registers through this lock too (ADR-0022 §3).
        // Park conversational input for its next round without preempting it.
        const goalLoop = server.goalLoops?.get(zcodeSid);
        if (goalLoop) {
          if (attachments.length) {
            throw new RequestError(-32602, "Pause the goal loop before sending attachments");
          }
          parked = goalLoop.parkPrompt(text);
          flight.finish();
          return;
        }
        server.pendingTurns.set(requestId, turn);
        flight.finish();
        // A declined sandbox ask read busy from its frozen round's unwind until
        // HERE: from this registration the continuation turn carries the session.
        server.sandboxHandoffs.delete(zcodeSid);
        preempted = preemptInFlightTurn(server, zcodeSid, requestId);
      });
      if (closing && !flight.cancelled) await closing;
      if (flight.cancelled) return cancelBeforeSend();
      if (!closing) break;
    }
  } catch (error) {
    if (error instanceof PromptSetupCancelled) return cancelBeforeSend();
    discardStagedFiles();
    throw error;
  } finally {
    flight.finish();
  }
  if (parked) return parked;
  if (compactBusy) {
    // Only reachable when the compaction outlived AUTO_COMPACT_SETTLE_MS: the
    // hold above refused to wait indefinitely. The message was never queued, so
    // the user resends against a session the compaction has (by now) settled.
    discardStagedFiles();
    await sendTextChunk(cx, params.sessionId, messages().autoCompactBusy, randomUUID());
    log("session/prompt: rejected — a detached auto-compact outlived its settle cap");
    await emitSessionTurnState(server, params.sessionId, false, cx);
    return { stopReason: "max_turn_requests" };
  }
  // Discovery: the session is live the moment its turn STARTS — mark it active
  // here instead of only at turn end, so a freshly created conversation shows
  // up in remote lists within one heartbeat even while its first (possibly
  // minutes-long) turn is still running. Until the backend's auto-title lands
  // at end_turn, seed a provisional title from the prompt text (auto-title
  // stays authoritative — its set-once gate is the separate sessionTitles).
  server.markSessionActive(params.sessionId);
  // Session title: set EXACTLY ONCE, here, from the first prompt of a
  // freshly created session — immediately, not at end_turn (a preempted
  // first turn ends "cancelled" and would never be titled; and the
  // completing prompt must not steal the title). After this, no automatic
  // path may change the title again: sessionTitles is set-once and a manual
  // rename is the only later modifier. Resumed/loaded sessions are not
  // title-eligible — their stored title was adopted on load, or left unset.
  if (
    server.titleEligibleSessions.has(params.sessionId) &&
    text &&
    !server.sessionTitles.has(params.sessionId)
  ) {
    // Title = first non-empty line of the prompt, truncated to 80 chars.
    // Multi-line prompts must not leak newlines into the session title.
    // Split on any line break (\r\n, \n, \r) so all platforms are covered.
    const title =
      text
        .split(/\r\n|\r|\n/)
        .map((l) => l.trim())
        .find((l) => l.length > 0)
        ?.slice(0, 80) ?? text.slice(0, 80);
    server.sessionTitles.set(params.sessionId, title);
    server.touchSessionSummary(params.sessionId, title);
    const { updateSessionTitle } = await import("../tasks-index.js");
    void updateSessionTitle(zcodeSid, title, text);
    void sendSessionUpdate(cx, params.sessionId, {
      sessionUpdate: "session_info_update",
      title,
      updatedAt: new Date().toISOString(),
    });
  }
  // Out-of-band running indicator: clients that did not send this prompt
  // (re-attached mobile, second editor) learn the turn started here — the
  // session/load replayMeta only snapshots attach time. Broadcast (no cx):
  // a cx-targeted emit reached only the prompter, so an attached client's
  // is_running stuck true for foreign turns and its queued follow-ups never
  // flushed (force-send from the desktop app dead-ended exactly there,
  // observed 2026-10-21). Emitted per attached alias (see
  // server.sessionAliases) so a client holding this conversation under a
  // different ACP id opens its live turn too. Best-effort: a dead client
  // must not fail the turn.
  await emitSessionTurnState(server, params.sessionId, true);

  // Settled-event push (§5.2): one notification per user turn. Client presence
  // is deliberately irrelevant — the turn ending IS the "come back" signal.
  // Goal-loop rounds never reach here (parked prompts resolve via the driver;
  // loop stops push their own `goal` notification at endLoop).
  let deliveredQueuedOrGuided = false;
  try {
    const result = await runOneTurn(server, {
      backend,
      cx,
      acpSid: params.sessionId,
      zcodeSid,
      requestId,
      turn,
      preempted,
      sendText: text,
      attachments,
      continuationRound,
      ...(opts.v4Send
        ? {
            v4Send: opts.v4Send,
            onDelivery: (d, info) => {
              if (d === "queued" || d === "guided") deliveredQueuedOrGuided = true;
              opts.onDelivery?.(d, info);
            },
          }
        : {}),
    });
    if (result.stopReason === "cancelled" && !turn.sendAccepted) {
      opts.onCancelledBeforeSend?.();
    }
    // A queued or guided input started no turn: nothing settled, no push.
    // The pipeline reports the outcome through the callback alone.
    if (deliveredQueuedOrGuided) return result;
    // A round unwinding into a same-backend sandbox hand-off is no settle: the
    // continuation round pushes when the turn really ends.
    if (server.sandboxHandoffs.has(zcodeSid)) return result;
    // A turn that ended by degrading after a failure resolves end_turn too —
    // report it as the failure it was (see DEGRADED_AFTER_FAILURE).
    const degradedDetail = (result as DegradedPromptResponse)[DEGRADED_AFTER_FAILURE];
    pushSettled(server, {
      kind: "turn",
      label: pushSourceLabel(server, params.sessionId),
      title: degradedDetail
        ? "turn failed"
        : result.stopReason === "end_turn"
          ? "turn completed"
          : `turn ended (${result.stopReason})`,
      ...(degradedDetail ? { body: degradedDetail } : {}),
    });
    return result;
  } catch (e) {
    pushSettled(server, {
      kind: "turn",
      label: pushSourceLabel(server, params.sessionId),
      title: "turn failed",
      body: e instanceof Error ? e.message : String(e),
    });
    throw e;
  }
}

/** How long after a cancel a new prompt's attribution gate stays armed (the
 *  abandoned turn may still be streaming its finalisation into the backend). */
const CANCEL_RESIDUE_WINDOW_MS = 120_000;

/**
 * `session/set_config_option` → dispatch model/mode/thought and emit the
 * resulting config_option_update (+ current_mode_update for mode).
 */
export async function setConfigOptionHandler(
  server: ZcodeAcpServer,
  params: acp.SetSessionConfigOptionRequest,
  cx: acp.AgentContext,
): Promise<acp.SetSessionConfigOptionResponse> {
  if (typeof params.value !== "string") {
    throw new Error(`unsupported config value type: ${String(params.value)}`);
  }
  // Materialize a lazy session/new placeholder on first use.
  const { zcodeSid, aliasSaved } = await resolveSessionForRequest(server, params.sessionId);
  const { setConfigOption, emitConfigOptionUpdate } = await import("../config/options.js");
  const writes: Promise<void>[] = [];
  const result = await setConfigOption(
    server,
    zcodeSid,
    params.configId,
    params.value,
    params.sessionId,
    writes,
  );
  if (!result) {
    throw new Error(
      params.configId === "model"
        ? `model switch failed: "${params.value}" was not accepted (see the bridge log for the registry resolution)`
        : `unsupported config option or switch failed: ${params.configId}`,
    );
  }
  // The ONE mode-switch publish (shared with session/set_mode, session/setMode
  // and /mode): the response still carries the REQUIRED configOptions array
  // even when the mode is unconfirmable — it lists every presentable option
  // with the mode item omitted (the switch itself stays successful, and zero
  // mode notifications went out in that case).
  const published = emitConfigOptionUpdate(server, cx, params.sessionId, zcodeSid, result.kind, {
    snapshot: result.snapshot,
    ...(result.kind === "mode" ? { switchMode: params.value } : {}),
  });
  if (aliasSaved) writes.push(aliasSaved);
  // A client can act on the update before its usage refresh has finished.
  if (writes.length) {
    const latest = await configPublishedWhileSaving(server, params.sessionId, [
      published,
      ...writes,
    ]);
    if (latest) return { configOptions: latest };
  }
  return { configOptions: (await published).options };
}

/**
 * `session/cancel` → stop the in-flight turn immediately. Mirrors the ZCode
 * App's stop button, which sends a stop command directly (there is no
 * "cancel" concept on the client — only stop).
 *
 * We fire `session/stop` here instead of deferring it to the turn loop. The
 * loop is blocked for seconds at a time behind awaits (handleServerRequests
 * waiting on a permission popup; dispatchEvent running per-event; the
 * tool-result path awaiting dispatchEditDiff/dispatchPlanIfChanged backend
 * calls with up to 8s timeouts). A deferred stop only fires once the loop
 * finishes whatever await it is stuck in, so the user's press of stop can lag
 * by the full remaining await window — the turn visibly "keeps running".
 * `session/stop` is fire-and-forget and fully idempotent (the backend no-ops
 * on a session with no active turn, and on a turn already aborted), so firing
 * it eagerly is safe; the loop's `stopSent` guard prevents a second send.
 *
 * `turn.cancelled` is still set so the turn loop returns at once (the backend
 * ignores session/stop — verified 0.16.5, the model stream runs to its natural
 * end — so waiting for a terminal event would hang the stop for the whole
 * remaining generation). The loop's return resolves session/prompt with
 * stopReason "cancelled" immediately.
 */
export async function cancel(
  server: ZcodeAcpServer,
  params: acp.CancelNotification,
  client?: unknown,
): Promise<void> {
  // ESC is the user at the keyboard — stamp presence for the push quiet
  // window (the "turn ended (cancelled)" settle right after must not ping).
  noteUserActivity(server);
  if (parentOfChild(params.sessionId)) {
    // Child session cancel from a V1 client advertising `subagents`: route to
    // the parent's background-task cancel path instead of looking up a top-level
    // session id.
    try {
      await cancelV2Background(server, { childSessionId: params.sessionId });
    } catch (e) {
      warn(
        `session/cancel (child ${params.sessionId.slice(0, 8)}): ${
          e instanceof Error ? e.message : String(e)
        }`,
      );
    }
    return;
  }
  const target = resolveSessionForStop(server, params.sessionId, { client, operation: "cancel" });
  target.cancelPending();
  const { zcodeSid } = target;
  if (!zcodeSid) {
    if (target.hasPending) {
      log(`session/cancel → pre-registration prompt on ${params.sessionId}`);
    }
    return;
  }
  cancelSessionTurns(server, zcodeSid);
  log(`session/cancel → ${zcodeSid}`);
}

/**
 * Flag every registered turn of one session cancelled and fire the stop pair.
 * ESC and unconditional force close cancel waiting prompts directly.
 * A last-view close rechecks holders once these registered turns settle.
 * Cancel ALL matching turns (not just the first): while a prior turn is still
 * finalising, pendingTurns holds both it and any newer prompt waiting on the
 * backend's prompt lock; breaking on the first match could leave the live one
 * running. Each turn guards its own stopSent, so multiple matching turns may
 * each fire the stop pair once — the backend treats both as idempotent.
 *
 * When no pending turn matched, a goal loop on the session gets a pause request
 * instead: ESC during a goal loop's quiet windows (compact()'s internal wait,
 * the judge/announce awaits) has no pendingTurns entry to flag. Best-effort;
 * never breaks the caller for non-goal sessions. Returns whether any turn matched.
 */
export function cancelSessionTurns(server: ZcodeAcpServer, zcodeSid: string): boolean {
  let matched = false;
  for (const [, turn] of server.pendingTurns) {
    if (turn.zcodeSid === zcodeSid) {
      matched = true;
      turn.cancelled = true;
      if (!turn.stopSent) {
        void stopBackendTurn(server, zcodeSid, turn);
        turn.stopSent = true;
      }
      // Record cancel time so a prompt arriving in the backend's ~20s
      // model-connection recovery window can fast-fail instead of hanging.
      server.lastCancelledAt.set(zcodeSid, Date.now());
    }
  }
  if (!matched) {
    try {
      server.goalLoops?.get(zcodeSid)?.requestPause();
    } catch (e) {
      log(`goal-loop pause request failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    // A backend-owned turn (background notification, a failed orphan adopt,
    // or a turn whose start was never observed) has no pendingTurns entry, yet
    // is still running upstream. Still send the stop pair unless detached
    // auto-compact owns the session's prompt lock (ESC during detached
    // compaction must not kill compaction).
    const foreignOrNotify =
      server.foreignActiveTurns?.has(zcodeSid) === true ||
      server.notifyTurnActiveSince?.has(zcodeSid) === true;
    const compactRunning = server.autoCompactInFlight?.has(zcodeSid) === true;
    if (!compactRunning) {
      void stopBackendTurn(server, zcodeSid, { zcodeSid, cancelled: true, sendAccepted: true });
      server.lastCancelledAt?.set(zcodeSid, Date.now());
    }
    if (foreignOrNotify) {
      server.foreignActiveTurns?.delete(zcodeSid);
      server.notifyTurnActiveSince?.delete(zcodeSid);
      server.backgroundListeners?.get(zcodeSid)?.clearNotifyState();
      const acpSid = server.acpSidByZcodeSid?.get(zcodeSid);
      if (acpSid && !compactRunning) {
        void emitSessionTurnState(server, acpSid, false).catch(() => undefined);
      }
    }
  }
  return matched;
}

/**
 * Awaitable stop pair for an unowned backend turn (remote force-close): ensures
 * `session/stop` + `v4/command stop` are written to the backend pipe BEFORE
 * `session/close` evicts the resident runtime.
 */
export async function stopUnownedBackendTurn(
  server: ZcodeAcpServer,
  zcodeSid: string,
): Promise<void> {
  await stopBackendTurn(server, zcodeSid, { zcodeSid, cancelled: true, sendAccepted: true });
  server.lastCancelledAt?.set(zcodeSid, Date.now());
}

/**
 * Raised by `runEventTurn` when the backend emits `turn.failed`. Carries the
 * structured error object (with its nested `cause`) so `prompt`'s retry loop
 * can classify transient vs fatal via `isTransientTurnError`. The display
 * message is derived from `formatTurnError` at construction time.
 */
class TurnFailedError extends Error {
  readonly turnError: Record<string, unknown>;
  constructor(turnError: Record<string, unknown>) {
    super(formatTurnError(turnError) || "turn failed");
    this.name = "TurnFailedError";
    this.turnError = turnError;
  }
}

interface AcpTurnFailureData {
  type: "zcode_turn_failed";
  code?: string;
  reason?: string;
  statusCode?: number;
  providerCode?: string;
  retryable?: boolean;
  retryAfterMs?: number;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function finiteNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string" || value.trim() === "") return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** Build a small, safe ACP error payload from a backend turn failure. */
function acpTurnFailureData(turnError: Record<string, unknown>): AcpTurnFailureData {
  const cause = asRecord(turnError["cause"]) ?? turnError;
  const context = asRecord(cause["context"]);
  const summary = asRecord(context?.["responseBodySummary"]);
  const headers = asRecord(summary?.["responseHeaders"]);
  const retryAfterMs =
    finiteNumber(context?.["retryAfterMs"]) ??
    (() => {
      const seconds = finiteNumber(headers?.["retry-after"]);
      return seconds === undefined ? undefined : seconds * 1000;
    })();

  const data: AcpTurnFailureData = { type: "zcode_turn_failed" };
  const code = cause["code"] ?? cause["type"];
  if (typeof code === "string" && code.trim()) data.code = code;
  const reason = context?.["reason"];
  if (typeof reason === "string" && reason.trim()) data.reason = reason;
  const statusCode = finiteNumber(context?.["statusCode"] ?? context?.["responseStatus"]);
  if (statusCode !== undefined) data.statusCode = statusCode;
  const providerCode = context?.["providerCode"];
  if (typeof providerCode === "string" && providerCode.trim()) data.providerCode = providerCode;
  const retryable = context?.["retryable"];
  if (typeof retryable === "boolean") data.retryable = retryable;
  if (retryAfterMs !== undefined) data.retryAfterMs = retryAfterMs;
  return data;
}

/** The readable cause of a turn failure: the nested cause when the wire
 *  carries one, else the top-level error (the flat 4.0.0 shape). */
function turnFailureDetail(error: TurnFailedError): string {
  const cause = asRecord(error.turnError["cause"]);
  return formatTurnError(cause ?? error.turnError) || error.message;
}

function turnFailureRequestError(error: TurnFailedError): RequestError {
  return new RequestError(
    -32603,
    `ZCode turn failed: ${turnFailureDetail(error)}`,
    acpTurnFailureData(error.turnError),
  );
}

/**
 * Marks a PromptResponse whose turn ENDED by degrading after a failure
 * (notice sent, no attempt left) rather than by completing. `prompt()` reads
 * it so the settled push still says "turn failed" with the reason — an
 * unattended user must not be told "turn completed" about a reply that
 * never arrived. Non-enumerable on purpose: never serialized to the client,
 * invisible to the goal-loop driver's `_meta` reads.
 */
const DEGRADED_AFTER_FAILURE: unique symbol = Symbol("zcodeDegradedAfterFailure");
type DegradedPromptResponse = acp.PromptResponse & { [DEGRADED_AFTER_FAILURE]?: string };

function degradedEndTurn(detail: string): acp.PromptResponse {
  return Object.defineProperty({ stopReason: "end_turn" }, DEGRADED_AFTER_FAILURE, {
    value: detail,
  }) as acp.PromptResponse;
}

/**
 * A terminal backend turn failure on an ORDINARY prompt: tell the user in
 * the conversation and END the turn — the same graceful degrade the
 * exhausted-retries path takes — instead of failing the request. A client
 * that discards request errors would show nothing at all: the desktop app
 * only retracts the prompt bubble and re-queues the draft, silently, and
 * re-sends that draft on every later attach (zcode-acp-app session.rs
 * `on_prompt_failed` → `flush_pending`) — a refused conversation read as
 * "the session suddenly stopped and nothing recovers it" and was re-refused
 * on every wake (observed 2026-11-27: six prompts in a row refused by the
 * provider's content-safety check, code 1301).
 *
 * Returns false — nothing sent — for the rounds whose OWNER handles the
 * failure and must not be told to resend: goal-loop rounds (the driver
 * pauses or recovers on the thrown RequestError) and sandbox continuation
 * rounds (their caller's catch owns the notice and the cleanup). A
 * cancelled turn stays quiet as well: the error still propagates, but
 * nobody is waiting on that reply.
 */
async function settleFailedTurn(
  cx: acp.AgentContext,
  acpSid: string,
  turn: PendingTurn,
  opts: RunOneTurnOptions,
  error: TurnFailedError,
  kind: "contentBlocked" | "backendLost" | "failed",
): Promise<boolean> {
  if (turn.goalLoop || opts.continuationRound || turn.cancelled) return false;
  const detail = turnFailureDetail(error);
  const m = messages();
  const notice =
    kind === "contentBlocked"
      ? m.contentBlocked(detail)
      : kind === "backendLost"
        ? m.requestFailed(detail)
        : m.turnFailed(detail);
  try {
    await sendTextChunk(cx, acpSid, notice, randomUUID());
  } catch (err) {
    // The turn already failed; a dead client must not turn that into a
    // different error.
    warn(`turn failure notice not delivered: ${err instanceof Error ? err.message : String(err)}`);
  }
  return true;
}

/**
 * Whether a thrown error is the RequestError form of a backend-lost turn
 * failure (as produced by turnFailureRequestError). The goal-loop uses this
 * to choose between respawn-and-continue and a hard pause.
 */
export function isBackendLostRequestError(e: unknown): boolean {
  if (!(e instanceof RequestError)) return false;
  const data = (e.data ?? {}) as { code?: unknown; reason?: unknown };
  return (
    isBackendLostError({ cause: { code: data.code, message: e.message } }) ||
    isBackendLostError({ cause: { message: data.reason } })
  );
}

/**
 * Fire-and-forget `session/stop` to the backend. Mirrors Python's
 * `_cancel_backend_turn`: send stop with an id (some backends route by id
 * presence), never wait for a response, never throw.
 *
 * The turn-loop cancel site calls this once (guarded by turn.stopSent), then
 * keeps looping until the backend emits turn.completed/turn.failed. The
 * backend's prompt lock releases when ITS finalisation completes — that,
 * not any bridge-side signal, is what the next prompt's send-retry waits on.
 */
async function stopBackendTurn(
  server: ZcodeAcpServer,
  zcodeSid: string,
  turn: PendingTurn,
): Promise<void> {
  const foregroundExecutionId = turn.foregroundExecutionId;
  // A turn whose send was NEVER accepted owns no generation of its own; while
  // our detached compaction runs, the only thing foreground on this session
  // is the compaction's internal turn — an unguarded stop here (ESPECIALLY
  // the v4 stop, which "targets whatever is currently foreground") would
  // kill it. ESC on a prompt parked in the compaction wait is exactly how
  // that happens. Once the send WAS accepted the turn may own a generation
  // (turn.started — and with it the execution id — can lag, or never arrive
  // on a deaf stream), so the stop pair always fires for accepted turns.
  if (!foregroundExecutionId && !turn.sendAccepted && server.autoCompactInFlight.has(zcodeSid)) {
    log(
      `  [stop] turn never started and a detached compaction is running for ${zcodeSid} — skipping the stop pair`,
    );
    return;
  }
  try {
    const backend = await server.ensureBackend();
    backend.send("session/stop", { sessionId: zcodeSid });
  } catch (e) {
    log(
      `  [stop] session/stop send failed (ignored): ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  // The official stop path (the desktop app's stop button sends exactly this):
  // a v4 command that asks the runtime to stop the active foreground
  // execution — it also holds the queue and pauses the active goal, reaching
  // runtime-owned executions the bootstrap abort controller can miss. On
  // 0.16.9 session/stop alone also works (the abort controller is registered
  // at send-accept now — source: server-operations.ts sendPrompt), but the
  // pair stays: belt and braces, and 0.16.5 builds need the v4 leg.
  // expectedForegroundExecutionId is passed when known — it is captured from
  // the turn's own turn.started, so it names the execution that is foreground
  // at cancel time, letting the backend guard against stopping a newer one.
  // Omitted when unknown, targeting whatever is currently foreground.
  try {
    const backend = await server.ensureBackend();
    backend.send("v4/command", {
      commandId: randomUUID(),
      clientId: "zcode-acp-server",
      sessionId: zcodeSid,
      type: "stop",
      payload: foregroundExecutionId
        ? { expectedForegroundExecutionId: foregroundExecutionId }
        : {},
      issuedAt: Date.now(),
    });
    log(`  [stop] v4/command stop sent for ${zcodeSid}`);
  } catch (e) {
    log(
      `  [stop] v4/command stop send failed (ignored): ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}

/**
 * Serialize a per-session critical section. Each section awaits the previous
 * one's promise before running, so concurrent prompts for the same session
 * execute register+preempt strictly one after another.
 *
 * Used by prompt() to wrap "register self in pendingTurns + preempt others":
 * the registration must land before the section releases, so the next prompt
 * entering its section sees this turn in its preempt scan. Without this lock,
 * two near-simultaneous prompts could both scan before either registers.
 *
 * The body is async only to satisfy the lock chain (registration is
 * synchronous; preempt no longer waits). The turn loop itself runs OUTSIDE
 * this lock — only registration + preempt are serialized.
 */
export function withPreemptLock(
  server: ZcodeAcpServer,
  zcodeSid: string,
  body: () => Promise<void>,
): Promise<void> {
  const prev = server.preemptLocks.get(zcodeSid) ?? Promise.resolve();
  const next = prev.then(body, body); // run body regardless of prior rejection
  server.preemptLocks.set(zcodeSid, next);
  // Clean up the entry once settled so a later idle session doesn't retain a
  // dangling promise. Only delete if still ours (a newer section may have
  // chained on top of us). The `.catch` swallows any rejection propagated by
  // `finally` (it returns a new promise that rejects if `next` rejected) —
  // otherwise Node would raise an UnhandledPromiseRejection and crash.
  next
    .finally(() => {
      if (server.preemptLocks.get(zcodeSid) === next) {
        server.preemptLocks.delete(zcodeSid);
      }
    })
    .catch(() => {
      /* body rejection already surfaced by the returned `next`; swallow here */
    });
  return next;
}

/**
 * Cancel any other in-flight turn for this zcodeSid: fire `session/stop` and
 * signal the old turn to stop retrying, then return immediately.
 *
 * We do NOT wait for the old turn's runEventTurn to exit. Previously this spun
 * on `pendingTurns` deletion (the old turn's finally), but that signal only
 * proves "the old turn's loop returned" — NOT "the backend is ready for a new
 * turn". Waiting on it blocked the new prompt in a long loading state while
 * the backend's stop-recovery window elapsed, and it still didn't prevent the
 * next send from racing the backend. The backend's prompt lock is the only
 * authoritative readiness signal: the new prompt's `session/send` retries
 * until the lock releases, so there is nothing useful to wait for here.
 *
 * The old turn's runEventTurn ends on its own once it sees a terminal event
 * from the backend (turn.completed/turn.failed after stop). Until then it
 * keeps dispatching whatever the backend sends for this session — which is
 * correct, because within a single session the backend is the single source
 * of truth and its events should reach the client.
 *
 * Exported for unit tests (multi-turn pendingTurns scenarios).
 */
export function preemptInFlightTurn(
  server: ZcodeAcpServer,
  zcodeSid: string,
  selfRequestId: number | string,
): boolean {
  // Cancel ALL matching turns (mirrors cancel()): pendingTurns can hold more
  // than one entry for this session — e.g. an already-cancelled turn still
  // finalising plus the live one. Breaking on the first match could hit the
  // stale entry and leave the live turn running, so the new prompt's send
  // would retry against a busy backend for 30s and fail. Each turn guards its
  // own stopSent; duplicate stops are idempotent on the backend.
  let found = false;
  for (const [reqId, turn] of server.pendingTurns) {
    if (turn.zcodeSid !== zcodeSid || reqId === selfRequestId) continue;
    // Goal-loop rounds (ADR-0022): user prompts PARK on the driver (see the
    // parking hook in runPrompt) instead of preempting — a goalLoop turn in
    // this scan means a path that bypassed the hook (defensive); never
    // cancel it here. ESC/cancel() still cancels it like any pending turn.
    if (turn.goalLoop) continue;
    turn.cancelled = true; // signal the old turn to stop its retry loops
    if (!turn.stopSent) {
      void stopBackendTurn(server, zcodeSid, turn);
      turn.stopSent = true;
    }
    // Record cancel time so the prompt()'s send-retry can use the recovery
    // window as a hint (see session/send retry loop).
    server.lastCancelledAt.set(zcodeSid, Date.now());
    log(`  [preempt] in-flight turn ${reqId} cancelled, proceeding without waiting`);
    found = true;
  }
  return found;
}

// ---------- internals ----------

/**
 * Resume a zcode session with retry on transient timeouts.
 *
 * The backend drops RPCs issued during its cold-start window (between process
 * spawn and `startup.completed`). The first resume after a fresh backend spawn
 * can land in that gap and time out without the backend ever seeing it. A single
 * retry — issued after the startup window has elapsed — succeeds. Non-timeout
 * errors (Invalid params, session not found) fail fast.
 *
 * Returns the response's result object on success — callers extract the
 * backend-authoritative session workspace from it. Throws on failure.
 */
async function resumeBackendSession(
  server: ZcodeAcpServer,
  zcParams: Record<string, unknown>,
  onSuccess: () => void,
  checkResume: () => void,
): Promise<Record<string, unknown>> {
  const backend = await server.ensureBackend();
  const MAX_ATTEMPTS = 2;
  const ATTEMPT_TIMEOUT_MS = 15_000;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    checkResume();
    let acknowledged = false;
    const resp = await backend.request(
      server.nextId(),
      "session/resume",
      zcParams,
      ATTEMPT_TIMEOUT_MS,
      () => {
        acknowledged = true;
        onSuccess();
      },
    );
    if (!resp.error) {
      // A promise-only backend reports success here. Never undo a teardown
      // the reader already saw after the response in the same chunk.
      if (!acknowledged) onSuccess();
      return (resp.result ?? {}) as Record<string, unknown>;
    }
    const isTimeout = resp.error.message === "timeout";
    if (!isTimeout || attempt === MAX_ATTEMPTS) {
      throw new Error(`zcode resume failed: ${resp.error.message ?? ""}`);
    }
    log(
      `session/resume attempt ${attempt}/${MAX_ATTEMPTS} timed out, retrying (backend cold-start window)`,
    );
    await sleep(1000);
  }
  throw new Error("zcode resume failed: exhausted retries");
}

/**
 * Re-seed a session's Plan record after a resume flight, from the session's
 * v4 conversation snapshot — the one read that carries the Plan switch
 * (upstream seeds `config.planEnabled` from the runtime, v4-bridge
 * `getSessionConfigSeed`; no v3 read has it). Without the seed a reloaded
 * Plan session advertises — and on a reload, broadcasts — its base mode until
 * its next mode event. The record is written WITHOUT a mode-sequence bump, so
 * the flight's own settings snapshot stays current for the option build.
 * A backend without the v4 face, or one that answers nothing in time, leaves
 * the switch unknown: the base mode is advertised, as before.
 */
async function seedPlanAfterFlight(
  server: ZcodeAcpServer,
  zcodeSid: string,
  fallbackBase: string | undefined,
): Promise<void> {
  const state = await refreshV4Conversation(server, zcodeSid);
  const config = state?.config as { mode?: unknown; planEnabled?: unknown } | null | undefined;
  if (!config) return;
  const plan =
    typeof config.planEnabled === "boolean"
      ? config.planEnabled
      : config.mode === "plan"
        ? true
        : undefined;
  if (plan === undefined) return;
  const base = baseModeFromSettings({ mode: { current: config.mode } }) ?? fallbackBase;
  if (base === undefined) server.notePlanState(zcodeSid, plan);
  else server.rememberModeSettings(zcodeSid, base, plan);
}

/**
 * Reload a session into the backend subprocess via `session/resume` — the
 * recovery path after the backend evicted the resident runtime (idle timeout
 * / LRU). Same param shape as session/load·resume (workspace only in serve
 * mode — see resumeParams; default-model overlay only if a faithful resume
 * fails). Marks the session backend-loaded on success.
 */
export async function reloadBackendSession(
  server: ZcodeAcpServer,
  acpSid: string,
  zcodeSid: string,
  prompt?: PendingPromptFlight,
): Promise<void> {
  const cwd = server.sessionCwds.get(acpSid) ?? process.cwd();
  // Eviction/respawn reload: the backend lost the per-load mcpServers runtime
  // config with its resident session — re-send or the tools vanish (#193).
  const reloadMcp = server.sessionMcpServers.get(acpSid);
  if (reloadMcp) {
    log(`session/resume (reload) carrying ${reloadMcp.length} client MCP server(s)`);
  }
  const zcParams = await resumeParams(server, zcodeSid, cwd, reloadMcp);
  checkPendingPrompt(prompt);
  // Same pre-resume steps as the ACP resume/load handlers: register the
  // provider registry (a resumed session's history references a model the
  // fresh backend can't process until its provider is registered — sends
  // then fail with the backend's stale-history-model error, persistent, not
  // transient), then repair a model that is no longer enabled. Skipping
  // these made every backend respawn (sandbox allow-restart, eviction
  // recovery) deaf-fail its first sends.
  await syncProviderRegistry(server);
  checkPendingPrompt(prompt);
  const outcome = await resumePreservingModel(
    server,
    zcParams,
    (target, loaded) => {
      // A cancelled prompt must not stamp a shared restore or its replacement.
      checkPendingPrompt(prompt);
      const current = server.resolveSid(acpSid);
      if (loaded && (!current || current === target)) server.markBackendLoaded(acpSid);
    },
    { prompt },
  );
  checkPendingPrompt(prompt);
  // A V2 holder reads the Plan switch back before the broadcast below —
  // without it a reloaded Plan session is announced at its base mode.
  if (server.clients.holdersOf(server.sessionAliases(acpSid)).some((c) => faceOf(c) === "v2")) {
    await seedPlanAfterFlight(
      server,
      zcodeSid,
      baseModeFromSettings(outcome.modeSnapshot?.settings),
    ).catch((e: unknown) =>
      log(`reload ${acpSid}: Plan seed skipped (${e instanceof Error ? e.message : String(e)})`),
    );
  }
  // The rebuilt runtime owns its mode. Report confirmed changes to attached
  // clients while keeping the successful reload usable if a notification fails.
  try {
    const resolution = await resolveSessionMode(server, zcodeSid, {
      snapshot: outcome.modeSnapshot,
    });
    await publishResolvedMode(server, server.clients.broadcast(), acpSid, zcodeSid, resolution);
  } catch (e) {
    log(`reload ${acpSid}: mode broadcast skipped (${e instanceof Error ? e.message : String(e)})`);
  }
}

/** Joinable through hydration. Its load remains revocable through model repair. */
export interface ResumeFlight {
  generation: number;
  promise: Promise<ResumeOutcome>;
  waiters: number;
  retired?: boolean;
}

/** Outcome of a (possibly shared) resume flight. */
interface ResumeOutcome {
  modeSnapshot?: TrustedSessionSettings;
  /** The resume RPC result — shared with joiners (cwd adoption is uniform). */
  result?: unknown;
  /** Settled history read (fresh flights only) — ordering guarantee vs
   * hydration. Undefined when the flight skipped the settle (metadata-only
   * attach): the replay read then re-arms the settle guards itself. */
  history?: ZcodeMessage[];
}

/**
 * Re-apply the bridge-remembered model/thought choice after a resume.
 *
 * Why: the backend persists the per-session model selection as a
 * `session_entry` whose write carries a session FK — and the session row is
 * only created at FIRST INPUT (source: core events.ts ensureSessionPersisted),
 * so a setModel/setThoughtLevel before the first prompt loses its persistence
 * (observed warn `session.model_selection.persist_failed`, FOREIGN KEY
 * constraint failed) while applying in-memory only. A session resumed without
 * a persisted entry then reverts to the workspace default (create-app.ts
 * restorePersistedModelSelection → setSessionModelSelection(undefined)) — the
 * editor dropdown still shows the user's last choice, so "displayed default ≠
 * actually called model". The bridge's remembered choice IS the session's own
 * last selection (every switch path funnels through setConfigOption or the
 * setModel/setThoughtLevel extensions), so re-applying it restores the
 * intended stickiness; a backend-side switch made outside this bridge is
 * deliberately overridden. Silent (no config_option_update — clients already
 * show this value) and best-effort: a failed re-assert never fails the
 * resume, and repairUnavailableModel (run after hydration for each caller)
 * still wins when the remembered model is no longer enabled.
 */
async function reassertModelChoice(
  server: ZcodeAcpServer,
  zcodeSid: string,
  isCurrent: () => boolean,
): Promise<void> {
  // Everything inside the try: a best-effort re-assert (and a stub server
  // without every map) must never fail the resume flight it rides on.
  try {
    const choice = server.sessionModelChoices?.get(zcodeSid);
    if (!choice) return;
    const { model, thought } = choice;
    // An empty thought is a remembered RESET — falsy here, so the re-apply
    // naturally skips it instead of resurrecting the old level.
    if (!model && !thought) return;
    const { setConfigOption } = await import("../config/options.js");
    if (!isCurrent()) return;
    const reapply = (key: string, value: string) =>
      setConfigOption(server, zcodeSid, key, value, undefined, undefined, isCurrent);
    // Model and thought are independent settings: a failed model re-assert
    // must not drop the thought level (and a thought-only session — the
    // model was never switched — still gets its level back).
    if (model && !(await reapply("model", model))) {
      if (!isCurrent()) return;
      warn(`resume: re-asserting model choice failed (${model}) — keeping backend default`);
    }
    if (thought && isCurrent()) await reapply("thought", thought);
    if (!isCurrent()) return;
    const parts = [model ? `model ${model}` : "", thought ? `thought ${thought}` : ""].filter(
      Boolean,
    );
    log(`resume: re-applied remembered choice (${parts.join(", ")})`);
  } catch (e) {
    warn(`resume: model choice re-assert threw (${e instanceof Error ? e.message : String(e)})`);
  }
}

/**
 * Cache the FULL model-availability list from a session snapshot's
 * `settings.model.available`.
 *
 * `session/create` AND `session/resume`/`fork` all return the complete list
 * with authoritative `reasoning.defaultLevel` — only `session/read` is
 * hardcoded to `modelAvailability:"current"` (source: server-operations.ts:1828-1831
 * vs the option-less snapshot resume/fork get at :1518-1521/:2323). A resume is
 * therefore a free refresh for models added after create (a personal
 * `provider_config.json` rule, a host account push) that the create snapshot
 * missed: model switches resolve a target's default reasoning level from this
 * cache, and the object form of `session/setModel` hard-fails a level-bearing
 * model without one ("Reasoning level is required").
 *
 * Empty or malformed lists invalidate the cache; the backend validates switches.
 */
export function cacheModelAvailability(
  server: ZcodeAcpServer,
  zcodeSid: string,
  result: unknown,
): void {
  const settings = (result as { settings?: Record<string, unknown> } | null | undefined)?.settings;
  const model = settings?.model as
    | {
        available?: Array<{
          ref?: { providerId?: string; modelId?: string };
          reasoning?: { defaultLevel?: string; levels?: Array<{ value?: string }> };
        }>;
      }
    | undefined;
  const avail = model?.available;
  if (
    !Array.isArray(avail) ||
    avail.length === 0 ||
    avail.some(
      (a) =>
        !a ||
        typeof a.ref?.providerId !== "string" ||
        !a.ref.providerId ||
        typeof a.ref?.modelId !== "string" ||
        !a.ref.modelId,
    )
  ) {
    server.modelAvailability.delete(zcodeSid);
    // The identity and the snapshot are read as a pair by buildConfigOptions:
    // a surviving registry-spelling identity over a deleted snapshot appends a
    // duplicate same-named current into the local-config dropdown.
    server.currentModelIdentity.delete(zcodeSid);
    return;
  }
  server.modelAvailability.set(
    zcodeSid,
    avail.map((a) => ({
      providerId: a.ref?.providerId,
      modelId: a.ref?.modelId,
      defaultLevel: a.reasoning?.defaultLevel ?? a.reasoning?.levels?.[0]?.value,
      levels: (Array.isArray(a.reasoning?.levels) ? a.reasoning.levels : [])
        .map((l) => l?.value)
        .filter((v): v is string => typeof v === "string"),
    })),
  );
}

// Once another caller joins, the initiating prompt no longer owns the reload.
const sharedResumes = new WeakSet<object>();

/**
 * Resume WITHOUT pinning a model, so the session keeps its own selection (the
 * backend persists it per session — sessions the user ran on GLM-5.3-Flash
 * used to be silently re-pinned to the first config model by an unconditional
 * runtimeModel overlay). The overlay is now a FALLBACK repair only: when the
 * faithful resume fails outright (history carrying a stale/revoked model),
 * retry once pinned to the first enabled provider's first model.
 *
 * Single-flight per backend session id (server.resumeInFlight), and the
 * flight covers resume RPC + hydration settle TOGETHER: a concurrent caller
 * for the SAME session (the ADR-0017 first-entry race — the App's
 * session/load racing a resume flight) joins the in-flight flight
 * instead of sending its own resume, AND its later history read observes the
 * settled store — a joiner that only awaited the RPC could still read a
 * mid-hydration prefix, and the joiner is the client that actually renders
 * the history (the history-skipping load path replays nothing). Joiners await the same
 * promise (a failed flight fails them too) and share the performer's
 * outcome — including the backend-authoritative workspace, so a joiner never
 * overwrites the performer's corrected session root with its own stale cwd.
 */
function resumePreservingModel(
  server: ZcodeAcpServer,
  zcParams: Record<string, unknown>,
  onSettled: (sid: string, loaded: boolean) => void,
  opts: { skipSettle?: boolean; prompt?: PendingPromptFlight } = {},
): Promise<ResumeOutcome> {
  const zcodeSid = String(zcParams["sessionId"] ?? "");
  // An unload or another restore can replace the runtime while a waiter
  // reads its model. Only the flight that loaded this runtime may change it.
  function isCurrent(entry: ResumeFlight) {
    return server.loadedResumeFlights.get(zcodeSid) === entry;
  }
  async function waitForFlight(entry: ResumeFlight) {
    entry.waiters++;
    try {
      const outcome = await entry.promise;
      onSettled(zcodeSid, isCurrent(entry));
      await repairUnavailableModel(server, zcodeSid, () => isCurrent(entry));
      return outcome;
    } finally {
      if (--entry.waiters === 0 && isCurrent(entry)) {
        server.loadedResumeFlights.delete(zcodeSid);
      }
    }
  }
  const inFlight = server.resumeInFlight.get(zcodeSid);
  if (inFlight && inFlight.generation === server.backendGeneration) {
    sharedResumes.add(inFlight);
    // Known limitation (#193): the joiner rides the performer's params as
    // frozen at flight start, so mcpServers the joiner just remembered are
    // NOT delivered by this resume. Window: only right after a bridge
    // restart (map empty) with two clients loading the same session; the
    // next eviction reload re-sends the set. Re-issuing a second resume
    // here would break the single-flight dehydration guarantee.
    return waitForFlight(inFlight);
  }
  const entry: ResumeFlight = {
    generation: server.backendGeneration,
    promise: runFlight().finally(() => {
      if (server.resumeInFlight.get(zcodeSid) === entry) server.resumeInFlight.delete(zcodeSid);
    }),
    waiters: 0,
  };
  server.resumeInFlight.set(zcodeSid, entry);
  return waitForFlight(entry);

  async function runFlight(): Promise<ResumeOutcome> {
    await server.ensureBackend();
    const generation = server.backendGeneration;
    // A cold spawn can advance the generation while this flight starts.
    if (server.resumeInFlight.get(zcodeSid) === entry) entry.generation = generation;
    const checkResume = () => {
      if (generation !== server.backendGeneration)
        throw new Error("backend generation changed during resume");
      // A lifecycle change also evicts the history read from resumeInFlight.
      // Only an explicit close retires the prompt's reload for all waiters.
      if (opts.prompt && entry.retired) throw new PromptSetupCancelled();
      if (!sharedResumes.has(entry)) checkPendingPrompt(opts.prompt);
    };
    // The backend can echo the supplied workspace in its resume snapshot.
    // Verify the stored record before resume itself can load foreign history.
    if (server.serveMode) await verifyServeWorkspace(server, zcodeSid);
    checkResume();
    // This flight rebuilds the session even if the backend process survived.
    // Retire in-flight reads before the RPC so new-runtime events remain authoritative.
    server.invalidatePlanState(zcodeSid);
    const modeVersion = server.modeVersionOf(zcodeSid);
    function noteSuccess() {
      if (
        generation === server.backendGeneration &&
        server.resumeInFlight.get(zcodeSid) === entry
      ) {
        server.loadedResumeFlights.set(zcodeSid, entry);
      }
    }
    let result: unknown;
    try {
      result = await resumeBackendSession(server, zcParams, noteSuccess, checkResume);
    } catch (err) {
      checkResume();
      // A session the backend no longer stores cannot be repaired by ANY
      // overlay — rethrow the honest cause instead of retrying (3.12+
      // backends reject the runtimeModel key outright, so the retry would
      // surface "Unrecognized key" and mask the real not-found failure).
      if (isSessionGoneError(err)) throw err;
      const overlay = buildResumeRuntimeModel();
      if (overlay === null) throw err;
      warn(
        `resume failed (${err instanceof Error ? err.message : String(err)}); ` +
          `retrying with default-model overlay`,
      );
      try {
        result = await resumeBackendSession(
          server,
          { ...zcParams, runtimeModel: overlay },
          noteSuccess,
          checkResume,
        );
      } catch (overlayErr) {
        // Schema drift (3.12+ "Unrecognized key: runtimeModel"): the overlay
        // fallback is dead on that build — propagate the ORIGINAL failure.
        if (overlayErr instanceof Error && /unrecognized key/i.test(overlayErr.message)) {
          throw err;
        }
        throw overlayErr;
      }
    }
    checkResume();
    // Validate in the shared flight before reading history or marking live.
    const backendWs = workspaceFromResumeResult(result);
    if (server.serveMode) {
      if (!backendWs) await verifyServeWorkspace(server, zcodeSid);
      else if (!sameProjectDir(backendWs, process.cwd())) {
        throw new Error("session belongs to another workspace");
      }
      checkResume();
    }
    // The settle rides the flight (see the docstring): joiners awaiting this
    // promise are ordered after hydration, not merely after the RPC. EXCEPT
    // for a metadata-only attach (skipSettle): its reconcile is conservative —
    // a mid-hydration prefix read only makes the ids/counts mismatch, and the
    // client's fallback full attach is where the settle actually pays. A
    // joiner of a skipped flight settles itself: no watermark was written, so
    // its replay read re-arms the first-read settle guard.
    const history = opts.skipSettle ? undefined : await fetchMessagesSettled(server, zcodeSid);
    // Resume/fork snapshots carry the FULL model-availability list (only
    // session/read is hardcoded "current") — refresh the switch-time level
    // lookup for models added after create BEFORE the remembered choice
    // re-asserts (it resolves its level from this cache).
    checkResume();
    if (isCurrent(entry)) {
      cacheModelAvailability(server, zcodeSid, result);
      // Re-apply the bridge-remembered model choice (best-effort — never fails
      // the resume): the resumed session may have silently reverted to the
      // workspace default when the backend's own selection entry was lost.
      await reassertModelChoice(server, zcodeSid, () => isCurrent(entry));
    }
    checkResume();
    const settings = settingsFromResult(result);
    return {
      modeSnapshot: settings ? { settings, ...modeVersion } : undefined,
      result,
      history,
    };
  }
}

/** Settle-poll gap after a fresh resume (see fetchMessagesSettled). */
const RESUME_SETTLE_GAP_MS = 300;
/**
 * Cap for the settle poll — past this the largest snapshot seen wins. Large
 * enough for the full two-stable-read plateau on slow readers (big sessions'
 * reads take seconds each — 3–5 reads must fit, observed 2.4–6.3s/read on a
 * 7413-message session), while still bounding a genuinely stuck hydration.
 */
const RESUME_SETTLE_CAP_MS = 30_000;
/** Non-growing reads required to call the store settled (plateau guard). */
const RESUME_SETTLE_STABLE_READS = 2;

/**
 * fetchMessages + bounded read-back settle, for paths that JUST performed a
 * resume. The backend's `session/messages` reflects only what it has hydrated
 * so far — a query landing mid-restore returns a PREFIX, and replaying that
 * prefix makes the conversation "end in the middle" on first entry (re-entry
 * is fine once hydration finished; big sessions hydrate slowly, hence
 * "often but not always"). Poll until the count has stopped growing for TWO
 * consecutive reads (a single equal pair can be a >gap plateau inside a slow
 * hydration), capped; on the cap the largest snapshot seen wins. A capped
 * exit records the session in server.hydrationUnsettled so later replay
 * reads re-settle (fetchMessagesForReplay); a stable exit clears it.
 *
 * Re-settles (a marker left by a capped settle) fast-path on the WATERMARK:
 * one non-growing read that itself reaches the largest length any settle has
 * ever observed counts as caught-up. Demanding the full two-read plateau again
 * meant slow-reading sessions NEVER cleared the marker — every load re-paid
 * a capped settle (observed 2026-09-20: 22–56s loads on a 7413-message
 * session). The confirming READ (not this flight's running max) must reach
 * the live watermark, so a read that dips below what any settle has seen
 * falls back to the plateau rule; watermark writes are monotonic, so a
 * concurrent settle's higher observation is never traded down. Residual,
 * accepted: a hydration stalling at/above the watermark across one read+gap
 * still exits early with a prefix — bounded, and the next plain read
 * self-heals. Watermarks reset on backend respawn (ensureBackend).
 */
export async function fetchMessagesSettled(
  server: ZcodeAcpServer,
  zcodeSid: string,
): Promise<ZcodeMessage[]> {
  let messages = await fetchMessages(server, zcodeSid);
  // The catch-up anchor: what a previous settle already saw of this store.
  const entryWatermark = server.hydrationWatermark.get(zcodeSid) ?? 0;
  raiseWatermark(server, zcodeSid, messages.length);
  let stable = 0;
  const deadline = Date.now() + RESUME_SETTLE_CAP_MS;
  for (;;) {
    await new Promise((r) => setTimeout(r, RESUME_SETTLE_GAP_MS));
    const next = await fetchMessages(server, zcodeSid);
    // Equal empty snapshots differ in provenance: retain a real empty read
    // rather than the placeholder array returned for a failed RPC.
    if (next.length === 0 && historyReadFailed(messages) && !historyReadFailed(next))
      messages = next;
    // Shrinking should not happen; never trade down either way.
    if (next.length <= messages.length) {
      // A failed read comes back EMPTY (fetchMessages swallows errors) — never
      // let it vouch for stability while hydration may still be running.
      const errored = next.length === 0 && messages.length > 0;
      // Watermark fast-path: the confirming read itself reached everything
      // any settle has ever seen (live value — a concurrent settle may have
      // raised it past our entry snapshot) AND the store is not growing.
      const liveWatermark = server.hydrationWatermark.get(zcodeSid) ?? 0;
      const reachedWatermark = entryWatermark > 0 && next.length >= liveWatermark;
      if (!errored && (reachedWatermark || ++stable >= RESUME_SETTLE_STABLE_READS)) {
        server.hydrationUnsettled.delete(zcodeSid);
        raiseWatermark(server, zcodeSid, Math.max(messages.length, entryWatermark));
        return messages;
      }
    } else {
      stable = 0;
      messages = next;
      raiseWatermark(server, zcodeSid, messages.length);
    }
    if (Date.now() >= deadline) {
      server.hydrationUnsettled.add(zcodeSid);
      warn(
        `settle capped at ${RESUME_SETTLE_CAP_MS}ms for ${zcodeSid} still growing ` +
          `(${messages.length} messages) — replaying the largest snapshot, ` +
          `next load re-settles`,
      );
      return messages;
    }
  }
}

/** Monotonic watermark write — a concurrent settle's higher observation wins.
 * Also materializes the entry at length 0: presence (not value) is the
 * "settle-observed this generation" marker, so an observed-empty store must
 * not keep reading as never-observed. */
function raiseWatermark(server: ZcodeAcpServer, zcodeSid: string, length: number): void {
  const current = server.hydrationWatermark.get(zcodeSid);
  if (current === undefined || length > current) {
    server.hydrationWatermark.set(zcodeSid, length);
  }
}

/**
 * History read for replay paths. Plain read only when the store is PROVEN
 * settled for this backend generation; otherwise settle-poll first (details
 * on both guards inline, and in server.hydrationWatermark's doc).
 */
async function fetchMessagesForReplay(
  server: ZcodeAcpServer,
  zcodeSid: string,
  opts: { guardFirstRead?: boolean } = {},
): Promise<ZcodeMessage[]> {
  if (server.hydrationUnsettled.has(zcodeSid)) return fetchMessagesSettled(server, zcodeSid);
  // A session this backend generation has never settle-observed (no watermark
  // entry — the map is cleared on respawn, and only settles/creates write it)
  // has no proof the store is fully hydrated: a plain read can land
  // mid-restore with no marker armed to say so, and replaying that prefix
  // caches a truncated conversation on the client (observed 2026-10: first
  // entry after a wake-reconnect ended mid-conversation; re-entry, once
  // hydration finished, replayed whole). One settle poll per session per
  // generation buys that proof; stable sessions pay zero extra reads. Skipped
  // by the turn-path baseline (guardFirstRead:false — latency-sensitive, and
  // no-watermark is unreachable there once respawn stamps are void).
  // Residual, accepted: a read landing ABOVE the watermark while a
  // false-stable hydration still grows ships a prefix — the client-side
  // last-message-id reconciliation is the defense there.
  if (opts.guardFirstRead !== false && !server.hydrationWatermark.has(zcodeSid)) {
    return fetchMessagesSettled(server, zcodeSid);
  }
  return fetchMessages(server, zcodeSid);
}

/**
 * After a faithful resume the session keeps its own last model; when that
 * model is no longer runnable, switch the session to a usable one so the user
 * can keep working and pick a model by hand afterwards.
 *
 * The authority is the backend's own registry snapshot for the session
 * (`server.modelAvailability`, captured at create/resume) — the only list that
 * knows what the desktop switched off. Reading the legacy config.json list
 * instead was the bug observed 2026-11-23: the user switched the default
 * GLM-5.3 off in the desktop on the day GLM-5.4 shipped, the backend resumed
 * every GLM-5.3 session UNBOUND ("Session model selection restored but not
 * bound to the runtime", validationCode model-not-found), and this check —
 * config.json still named GLM-5.3 — decided the model was fine and did
 * nothing. Without a snapshot (older backends) the local list decides, as
 * before.
 *
 * The replacement comes from `defaultModelRef` with the session's own
 * provider as the preference: the newest model of the session's plan while
 * that plan has any, else the configured/automatic default — a session is
 * never moved to another plan while its own still works.
 *
 * Best-effort — a failed switch leaves the model untouched.
 */
export async function repairUnavailableModel(
  server: ZcodeAcpServer,
  zcodeSid: string,
  isCurrent?: () => boolean,
): Promise<void> {
  try {
    const backend = await server.ensureBackend();
    const resp = await backend.request(
      server.nextId(),
      "session/read",
      // messageLimit: only settings.model.current is read; the cap keeps the
      // backend from serializing the whole message array for it.
      { sessionId: zcodeSid, messageLimit: 1 },
      5000,
    );
    // A reactivated runtime can answer this read even though the resume's
    // registry snapshot no longer applies. Never repin it from local config.
    if (resp.error || (isCurrent && !isCurrent())) return;
    const settings = (
      (resp.result ?? {}) as {
        settings?: { model?: { current?: { providerId?: string; modelId?: string } } };
      }
    ).settings;
    const cur = settings?.model?.current;
    const snapshot = server.modelAvailability.get(zcodeSid);
    const usable = snapshot && snapshot.length > 0 ? snapshot : undefined;
    if (cur?.providerId && cur.modelId) {
      if (usable) {
        if (isModelUsable(usable, cur.providerId, cur.modelId)) return;
        // The list only names models that are currently enabled; a model that
        // is still KNOWN somewhere (the registry was mid-refresh at capture
        // time, the account entitlement had not resolved yet — upstream's
        // 600ms window) must not be switched away from on a guess.
        if (!modelRetired(cur.providerId, cur.modelId)) return;
      } else {
        // The backend persists the current model under the registry's
        // `account:*` spelling while loadAllModels() speaks config.json's
        // `builtin:*` — normalize before comparing, or every resume misreads
        // an enabled model as gone and silently switches (#270).
        const curPid = configProviderIdFor(cur.providerId);
        if (loadAllModels().some((m) => m.providerId === curPid && m.modelId === cur.modelId)) {
          return;
        }
      }
    }
    // "No model at all" (an unbound restore) and "no longer in the registry"
    // both land on the session's own plan first, then the default. The
    // candidates are tried IN ORDER — an explicit pin/default is sent even
    // when the snapshot does not name it (that list may be stale), and the
    // backend's refusal falls through to the next candidate.
    const { applyModelSwitch } = await import("../config/runtime-model.js");
    const candidates = defaultModelCandidates(usable, cur?.providerId);
    for (const fallback of candidates) {
      if (isCurrent && !isCurrent()) return;
      warn(
        `session ${zcodeSid} model ${cur?.providerId ? `${cur.providerId}/${cur.modelId}` : "(none)"} is no longer available; trying ${fallback.providerId}/${fallback.modelId}`,
      );
      if (
        await applyModelSwitch(
          server,
          zcodeSid,
          formatModelValue(fallback.providerId, fallback.modelId),
          isCurrent,
        )
      ) {
        return;
      }
    }
    warn(
      `session ${zcodeSid}: no usable replacement model found — leaving the selection untouched`,
    );
  } catch (e) {
    warn(`model repair check failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * Cold-start send rejection worth retrying: right after a sandbox-allow
 * respawn, the reloaded session's recorded model briefly reads as
 * unavailable while the fresh backend finishes loading its model list — the
 * same send succeeds seconds later (verified in production: the automatic
 * continuation was rejected with "历史任务使用的模型已不可用", a manual
 * resend a minute later went through). Matches the backend's Chinese wording
 * plus a generic English form.
 */
export function isTransientSendError(message: string): boolean {
  const m = message.toLowerCase();
  return m.includes("模型已不可用") || /model .*(unavailable|no longer available)/.test(m);
}

/**
 * A failure proving the backend no longer STORES the session at all — as
 * opposed to "Session is not active", which only means the resident runtime
 * was evicted and a session/resume reloads it. Matches both spellings the
 * builds in the wild produce ("Session not found: <sid>", "Session ID 不存在"),
 * mirroring translateResumeFailure's match.
 */
export function isSessionGoneError(e: unknown): boolean {
  const raw = e instanceof Error ? e.message : String(e);
  return /不存在|not\s*found/i.test(raw);
}

/** Get or create the session-level ProjectionDiffer (persists across turns). */
export function getOrCreateDiffer(server: ZcodeAcpServer, zcodeSid: string): ProjectionDiffer {
  let d = server.differs.get(zcodeSid);
  if (!d) {
    d = new ProjectionDiffer();
    server.differs.set(zcodeSid, d);
  }
  const differ = d as ProjectionDiffer;
  differ.resetTurn();
  return differ;
}

/**
 * Map the backend's merged per-turn usage (`EventTranslator.turnUsage`) onto
 * the ACP `PromptResponse.usage` shape (UNSTABLE in agent-client-protocol;
 * per-turn semantics per its "Token usage for this turn" description). The
 * three required counters are always present in the backend object (its
 * reducer 0-fills them); the optional ones pass through as null when
 * unreported. Field renames: reasoningTokens→thoughtTokens,
 * cacheRead/cacheWriteTokens→cachedRead/cachedWriteTokens.
 *
 * The backend's inputTokens is OpenAI-style: it ALREADY contains the cache
 * read+write tokens (verified live 2026-09-18: totalTokens == inputTokens +
 * outputTokens on a real turn.completed frame). ACP's de-facto convention —
 * claude-agent-acp passthrough and DeepSeek's dsh-token-meter four-bucket
 * model alike — reports inputTokens EXCLUDING cache, and clients (e.g.
 * stats-view, Zed) compute cache hit rate as cachedRead / (input + cachedRead
 * + cachedWrite). Forwarding the inclusive number double-counts the cache in
 * their denominator, so normalize: inputTokens here is cache-exclusive,
 * clamped at 0. totalTokens passes through unchanged — the backend's
 * input+output sum IS the convention's four-bucket total, arithmetically.
 */
export function toAcpTurnUsage(u: Record<string, unknown> | null): acp.Usage | undefined {
  if (!u) return undefined;
  const num = (k: string): number => (typeof u[k] === "number" ? (u[k] as number) : 0);
  const numOrNull = (k: string): number | null =>
    typeof u[k] === "number" ? (u[k] as number) : null;
  const cacheRead = numOrNull("cacheReadTokens") ?? 0;
  const cacheWrite = numOrNull("cacheWriteTokens") ?? 0;
  return {
    totalTokens: num("totalTokens"),
    inputTokens: Math.max(0, num("inputTokens") - cacheRead - cacheWrite),
    outputTokens: num("outputTokens"),
    thoughtTokens: numOrNull("reasoningTokens"),
    cachedReadTokens: numOrNull("cacheReadTokens"),
    cachedWriteTokens: numOrNull("cacheWriteTokens"),
  };
}

/** A V1 prompt result. `usage` left the SDK's `PromptResponse` in 2.16.0 (see `turnResult`). */
export type TurnResult = acp.PromptResponse & { usage?: acp.Usage };

/**
 * Internal turn figures that no longer ride the wire (V1 `_meta.zcode.usage`
 * dropped 2026-12-25): non-enumerable on the result, so the V2 state clocks
 * keep reading the bridge-measured `llmMs` without a private wire field.
 */
const TURN_FIGURES: unique symbol = Symbol("zcodeTurnFigures");
interface TurnFigures {
  /** The bridge-measured LLM-only turn clock (see `EventTranslator` docs). */
  llmMs?: number;
}

export function turnFiguresOf(result: acp.PromptResponse): TurnFigures | undefined {
  return (result as { [TURN_FIGURES]?: TurnFigures })[TURN_FIGURES];
}

/**
 * Build the ACP `session/prompt` result for a concluded turn, attaching the
 * turn's usage when the backend reported one (absent otherwise — no synthetic
 * zeros). Spec fields carry the standard counters.
 *
 * `usage` is a LEGACY field under the 2.16.0 schema, which removed it from
 * `PromptResponse`: the standard carriers are the `token_usage` and
 * `usage_update.cumulativeUsage` updates (handlers/token-usage.ts). It stays
 * on the V1 answer alone — the V2 face answers at insertion and reports usage
 * through those updates only.
 */
export function turnResult(translator: EventTranslator, stopReason: acp.StopReason): TurnResult {
  const raw = translator.turnUsage;
  const usage = toAcpTurnUsage(raw);
  if (!usage || !raw) return { stopReason };
  const result: TurnResult = { stopReason, usage };
  // The LLM-only clock stays internal for the V2 idle snapshot (`noteV2TurnClocks`):
  // no private `_meta.zcode.usage` rides the V1 response.
  Object.defineProperty(result, TURN_FIGURES, {
    value: {
      llmMs: typeof raw["llmMs"] === "number" ? raw["llmMs"] : undefined,
    } satisfies TurnFigures,
  });
  return result;
}

/**
 * Quiet grace after the last outstanding subagent work cleared before a held
 * prompt turn ends its chain: a follow-up backend turn starting inside the
 * window is still adopted; past it the prompt completes normally. Exported
 * for tests (the chain tests assert against it).
 */
export const HELD_PROMPT_GRACE_MS = 2_000;

/**
 * Hold-window heartbeat cadence: re-emits `in_progress` for the outstanding
 * `bg_*` cards and polls the subagent roster (the stale-outstanding safety
 * net ticks on the same beat). Clients enforce ~300s idle deadlines, so 60s
 * keeps them alive. Module-level so tests can shorten it — the safety net
 * needs two beats and no chain test can wait 2 minutes. Test-only mutation
 * via {@link setHeldPromptHeartbeatMsForTests}.
 */
let heldPromptHeartbeatMs = 60_000;

/** @internal Test seam — hermetic hold timing without fake timers. */
export function setHeldPromptHeartbeatMsForTests(ms: number | null): void {
  heldPromptHeartbeatMs = ms ?? 60_000;
}

/**
 * Live turn rate cadence (ADR-0037, 2026-12-11 amendment). Module-level so
 * tests can shorten it — none can wait 5 s for a reading. Test-only mutation
 * via {@link setTurnRateIntervalMsForTests}.
 */
let turnRateIntervalMs = TURN_RATE_INTERVAL_MS;

/** @internal Test seam — hermetic live-rate cadence without fake timers. */
export function setTurnRateIntervalMsForTests(ms: number | null): void {
  turnRateIntervalMs = ms ?? TURN_RATE_INTERVAL_MS;
}

/**
 * Event-driven turn loop: translate zcode events via EventTranslator and
 * dispatch each internal event to the ACP client. No-progress timeout is 120s
 * (refreshed by any event). Cancel is honoured on each iteration.
 *
 * Server→client requests (interaction/*) are drained each iteration; full
 * handling (requestPermission / ExitPlanMode / AskUserQuestion) lands in
 * Commit 6 — for now they're polled to keep the inbox clear.
 */
export async function runEventTurn(
  server: ZcodeAcpServer,
  listener: EventStreamListener,
  monitor: TurnMonitor,
  differ: ProjectionDiffer,
  cx: acp.AgentContext,
  acpSid: string,
  chunkMsgId: string,
  turn: PendingTurn,
  gateArmed: boolean,
): Promise<TurnResult> {
  const backend = await server.ensureBackend();
  const translator = new EventTranslator();
  // A backend-owned turn runner enters the loop AT the turn's start: arm
  // the adoption a held prompt gets, so the start is not deferred.
  if (turn.adoptNextTurn) translator.beginChainedTurn();
  // A cancelled turn ends on the early exits without a terminal of its own,
  // and V2 reads the stop from the state store: every cancelled return records it.
  const cancelledResult = (): TurnResult => {
    if (turn.face === "v2") noteV2TurnEnd(server, acpSid, { stopReason: "cancelled" }, null);
    return turnResult(translator, "cancelled");
  };
  differ.resetTurn();
  // This turn's own messages are residue for the next one until its
  // completion diff baselines them (ProjectionDiffer.residue).
  differ.residue = true;
  const NO_PROGRESS_MS = 120_000;
  // Stall termination policy. Two candidate liveness signals were verified
  // against the Aug-28 app-server and both are unusable for kill decisions:
  //   - `session/goal show` succeeds mid-turn (never reports the 1308 lock),
  //   - a probe `session/send` is ACCEPTED while the turn runs (queued as
  //     steer input) — the prompt lock is only held during finalisation.
  // So "lock released" proves nothing about turn liveness, and killing on it
  // murdered live sub-agent turns after 120s of stream silence. The honest
  // signal is the read-projection watermark: contextUsed / totalTokenCount /
  // turnCount / currentTurnId advance while the backend makes progress
  // (verified: a sub-agent turn advanced the watermark for 5+ minutes with
  // zero stream events). A live turn may still freeze the watermark for a
  // while (long CoT, quiet tools — observed 60s+ pauses), so a freeze alone
  // never kills: only a freeze sustained past STALE_FREEZE_MS with no known
  // active foreground tool ends the turn, reply-fetch first, stop as the last
  // resort.
  const STALE_FREEZE_MS = 600_000;
  // Upstream ACP clients commonly enforce their own idle deadline (some use
  // 300s). A session/read watermark can prove that ZCode is still
  // working even when its event stream is quiet, but that proof is otherwise
  // invisible beyond this bridge.  Forward a state-bearing update at a modest
  // cadence so the client's deadline observes the same authoritative progress.
  const UPSTREAM_PROGRESS_INTERVAL_MS = 60_000;
  let lastProtocolProgressAt = Date.now();
  let nextNoProgressDecisionAt = lastProtocolProgressAt + NO_PROGRESS_MS;
  let lastWatermarkAdvanceAt = Date.now();
  let lastUpstreamProgressAt = Date.now();
  let nextTurnRateAt = lastUpstreamProgressAt + turnRateIntervalMs;
  let watermark: string | null = null;
  let pendingWatermarkProgress: ZcodeProjection | null = null;
  const noteWatermark = (proj: ZcodeProjection | null): void => {
    if (!proj) return;
    const next = `${proj.contextUsed ?? 0}/${proj.totalTokenCount ?? 0}/${proj.turnCount ?? 0}/${proj.currentTurnId ?? ""}`;
    if (watermark === null) {
      watermark = next;
      return;
    }
    if (next !== watermark) {
      watermark = next;
      lastWatermarkAdvanceAt = Date.now();
      pendingWatermarkProgress = proj;
    }
  };
  let lastStallCheck = Date.now();
  let emittedText = false;
  let emittedOutput = false;
  // Thinking-phase feedback: GLM models spend seconds in CoT before emitting
  // any model.streaming event, during which the backend is silent and the
  // editor shows nothing — users perceive this as "frozen". To bridge that
  // gap we emit ONE agent_thought_chunk hint shortly after the turn starts,
  // but only if no real output (text / reasoning / tool) has arrived yet.
  // It uses a dedicated messageId so it never collides with the real reasoning
  // stream (thought_<chunkMsgId>) and is naturally superseded once content flows.
  let turnStartedAt: number | null = null;
  let thinkingHintSent = false;
  const THINKING_HINT_DELAY_MS = 1200;
  // messageId base for the thinking hint — extended per chain turn so a
  // re-armed hint in an adopted turn never reuses the previous turn's id.
  let hintIdBase = chunkMsgId;

  // Held prompt chain: while `turn.holding`, this loop stays open BETWEEN
  // backend turns so the next one (the backend's follow-up for a finished
  // background subagent task) is ADOPTED into this same prompt turn. bgTasks
  // is the session-scoped BackgroundTaskListener — may be missing on partial
  // test fakes, which reads as "no outstanding work" (chain never holds).
  const bgTasks = server.backgroundListeners?.get(turn.zcodeSid);
  const skippedTurnIds = new Set<string>();
  // When the last outstanding subagent work cleared (grace window open).
  let outstandingClearedAt: number | null = null;
  // Consecutive heartbeat rosters reporting ZERO running subagents while the
  // tracked state still says outstanding — two in a row trips the safety net.
  let emptyRosterStreak = 0;
  let lastHoldHeartbeatAt = Date.now();
  // Chain member index (0 = the primary turn) — drives per-turn message ids.
  let chainTurnSeq = 0;
  // Per-chain-member reset: the same per-turn counters a fresh loop start
  // would have, so an adopted turn behaves like a first turn (its own
  // thinking-hint window, its own no-progress clocks, fresh emitted flags).
  const chainResetCounters = (): void => {
    turnStartedAt = Date.now();
    thinkingHintSent = false;
    emittedText = false;
    emittedOutput = false;
    lastProtocolProgressAt = Date.now();
    nextNoProgressDecisionAt = lastProtocolProgressAt + NO_PROGRESS_MS;
    lastWatermarkAdvanceAt = Date.now();
    lastUpstreamProgressAt = lastProtocolProgressAt;
    lastStallCheck = Date.now();
    chainTurnSeq++;
    hintIdBase = `${chunkMsgId}_c${chainTurnSeq}`;
  };

  // Sub-agent visibility (session/subagents): the model can run sub-agents
  // for minutes behind a silent stream — the watermark keeps moving but the
  // editor shows nothing. Piggyback on the stall-reconcile cadence (it fires
  // exactly in those quiet phases) to poll the backend's sub-agent roster and
  // surface CHANGES as one-line text updates, plus a one-shot terminal summary
  // when the roster drains. Best-effort: probe failures are silent and never
  // affect the turn.
  let lastSubagentLine = "";
  let subagentEndedBaseline: number | null = null;
  let subagentEndedLineSent = false;
  const turnEpoch = Date.now();
  /**
   * Poll the backend's sub-agent roster once. Returns the RUNNING count, or
   * null when the probe is unavailable (request failure) — the held-loop
   * safety net keys off the count and must never fire on a broken probe.
   */
  const pollSubagentsOnce = async (): Promise<number | null> => {
    if (turn.cancelled) return null;
    let result: unknown;
    try {
      const resp = await backend.request(
        server.nextId(),
        "session/subagents",
        // endedLimit raises the backend's default 20-item cap (schema max
        // 100, source: zcode-protocol index.ts:1615) so the failed/cancelled
        // breakdown stays exact for larger batches — `ended.total` was
        // always exact, only the per-status counts were truncated.
        { sessionId: turn.zcodeSid, endedLimit: 100 },
        8000,
      );
      if (resp.error || resp.result === undefined) return null;
      result = resp.result;
    } catch {
      return null;
    }
    const roster = result as {
      running?: Array<{ status?: string }>;
      ended?: { total?: number; items?: Array<{ status?: string; endedAt?: number }> };
    };
    const running = Array.isArray(roster.running) ? roster.running : [];
    const endedTotal = typeof roster.ended?.total === "number" ? roster.ended.total : 0;
    if (subagentEndedBaseline === null) subagentEndedBaseline = endedTotal;
    if (running.length > 0) {
      const count = (status: string) => running.filter((a) => a.status === status).length;
      const line = messages().subagentStatusLine(
        count("running"),
        count("waiting"),
        count("blocked"),
      );
      if (line !== lastSubagentLine) {
        lastSubagentLine = line;
        try {
          await sendTextChunk(cx, acpSid, line, randomUUID());
        } catch (e) {
          // Best-effort like forwardAuthoritativeProgress: a rejecting cx
          // (dead connection) must never kill the turn loop over a status
          // courtesy.
          warn(`subagent status line failed: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    } else if (lastSubagentLine !== "") {
      lastSubagentLine = "";
      const endedDuringTurn = (roster.ended?.items ?? []).filter(
        (item) => typeof item.endedAt === "number" && item.endedAt >= turnEpoch - 5_000,
      );
      if (
        !subagentEndedLineSent &&
        subagentEndedBaseline !== null &&
        endedTotal > subagentEndedBaseline
      ) {
        subagentEndedLineSent = true;
        const failed = endedDuringTurn.filter((item) => item.status === "failed").length;
        const cancelled = endedDuringTurn.filter((item) => item.status === "cancelled").length;
        try {
          await sendTextChunk(
            cx,
            acpSid,
            messages().subagentEndedLine(endedTotal - subagentEndedBaseline, failed, cancelled),
            randomUUID(),
          );
        } catch (e) {
          warn(`subagent ended line failed: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    }
    return running.length;
  };

  const recordProtocolProgress = (): void => {
    lastProtocolProgressAt = Date.now();
    nextNoProgressDecisionAt = lastProtocolProgressAt + NO_PROGRESS_MS;
    lastUpstreamProgressAt = lastProtocolProgressAt;
    pendingWatermarkProgress = null;
  };

  const forwardAuthoritativeProgress = async (): Promise<void> => {
    if (Date.now() - lastUpstreamProgressAt < UPSTREAM_PROGRESS_INTERVAL_MS) return;

    const proj = pendingWatermarkProgress;
    // Occupancy only (#228): a watermark projection without contextUsed
    // carries liveness, not a meter — never substitute totalTokenCount
    // (lifetime consumption). Fall through to the tool heartbeat instead.
    const used = proj?.contextUsed;
    const activeToolId = [...translator.seenToolIds].find(
      (toolId) => !translator.finalToolIds.has(toolId),
    );
    if (!proj && !activeToolId) return;

    try {
      if (typeof used === "number") {
        // Reuse normal UsageDelta dispatch so a projection that reports a zero
        // contextWindow gets the configured model limit instead of emitting
        // an invalid/empty context bar.  The token count itself comes directly
        // from the authoritative session/read projection.
        await dispatchEvent(
          server,
          cx,
          acpSid,
          { kind: "UsageDelta", used, size: proj?.contextWindow ?? 0 },
          chunkMsgId,
        );
        lastUpstreamProgressAt = Date.now();
      } else if (activeToolId) {
        await sendSessionUpdate(cx, acpSid, {
          sessionUpdate: "tool_call_update",
          toolCallId: activeToolId,
          status: "in_progress",
        });
        lastUpstreamProgressAt = Date.now();
      }
      pendingWatermarkProgress = null;
    } catch (e) {
      // Liveness forwarding is best-effort.  A detached client must not kill
      // the ZCode turn; normal event dispatch or the stale policy will still
      // settle it through the existing paths.
      warn(`authoritative progress update failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  // Shared "the turn finished but its terminal event was lost" ending: deliver
  // the last reply when nothing streamed, then end the turn as a recovered one
  // (prompt() skips auto-compact for it — the completion was inferred, and
  // compressing an in-flight task's context would destroy the work).
  const recoverLostTerminalTurn = async (): Promise<acp.PromptResponse> => {
    if (!emittedText) {
      const reply = await fetchLastReply(server, turn.zcodeSid, differ);
      if (reply && !isReplyAlreadyLiveDelivered(differ, reply)) {
        registerFetchedReply(translator, differ, reply);
        await sendTextChunk(cx, acpSid, reply.text, chunkMsgId);
      } else if (!emittedOutput) {
        // No text and no output → suspected failure.
        void stopBackendTurn(server, turn.zcodeSid, turn);
        throw new RequestError(-32603, "turn produced no output");
      }
    }
    turn.stallRecovered = true;
    return turnResult(translator, "end_turn");
  };

  while (true) {
    if (!turn.holding && !turn.cancelled && Date.now() >= nextTurnRateAt) {
      // Live turn rate (ADR-0037, 2026-12-11 amendment): the turn's rate so
      // far, to the V2 holders on a running snapshot. No timer of its own —
      // this loop's 500 ms poll is the clock. Not while an ask is open: this
      // face's clock keeps a question's wait (only the relay's subtracts it),
      // and a rate falling while the user thinks reads as the model slowing.
      nextTurnRateAt = Date.now() + turnRateIntervalMs;
      const tps = server.hasOpenAsk(acpSid) ? null : translator.liveTurnRate();
      if (tps != null) {
        noteV2LiveTurnRate(server, acpSid, tps);
        emitV2StateSafe(server, acpSid);
      }
    }
    if (turn.holding) {
      // HELD PROMPT: the last backend turn finished; the prompt stays open
      // for outstanding subagent work. No no-progress/stall decision may
      // fire here (the backend owns no turn of ours between chain turns).
      const outstanding = bgTasks?.subagentWorkOutstanding() ?? false;
      if (!outstanding) {
        if (outstandingClearedAt === null) {
          outstandingClearedAt = Date.now();
          log("  [hold] no outstanding subagent work; grace window open");
        }
        if (Date.now() - outstandingClearedAt >= HELD_PROMPT_GRACE_MS) {
          // Chain end: nothing adopted within the grace — the normal
          // completion path (mode emit + end_turn) runs exactly once here.
          log("  [hold] chain settled after grace; ending prompt turn");
          turn.primaryDone = true;
          await emitModeIfChanged(server, cx, acpSid, turn.zcodeSid);
          return turnResult(translator, "end_turn");
        }
      } else {
        outstandingClearedAt = null;
        if (Date.now() - lastHoldHeartbeatAt >= heldPromptHeartbeatMs) {
          lastHoldHeartbeatAt = Date.now();
          // Keep clients' ~300s idle deadlines fed: refresh the outstanding
          // bg_* cards, then poll the roster for the stale-outstanding net.
          const outstandingIds = bgTasks?.outstandingSubagentCallIds() ?? [];
          for (const cardId of outstandingIds) {
            try {
              await sendSessionUpdate(cx, acpSid, {
                sessionUpdate: "tool_call_update",
                toolCallId: cardId,
                status: "in_progress",
                // Inline pending-work signal (t3code idle-teardown contract):
                // a host that settled its run while this prompt is still
                // pending reads the count off the heartbeat without querying
                // _zcode/pendingBackgroundWork.
                _meta: pendingWorkMeta(outstandingIds.length),
              });
            } catch (e) {
              warn(
                `hold heartbeat card refresh failed: ${e instanceof Error ? e.message : String(e)}`,
              );
            }
          }
          const roster = await pollSubagentsOnce();
          if (roster === 0) {
            emptyRosterStreak++;
            if (emptyRosterStreak >= 2 && bgTasks?.subagentWorkOutstanding()) {
              // A dropped task-terminal would otherwise hold forever; the
              // listener's warn line is the audit trail.
              bgTasks.markOutstandingSubagentsTerminal();
              emptyRosterStreak = 0;
            }
          } else if (roster !== null) {
            // Live work or a recovered probe — the streak only counts
            // consecutive empty rosters; a broken probe never trips the net.
            emptyRosterStreak = 0;
          }
          if (!bgTasks?.subagentWorkOutstanding()) outstandingClearedAt = Date.now();
        }
      }
    }
    if (!turn.holding) {
      if (Date.now() >= nextNoProgressDecisionAt) {
        if (listener.hasQueuedEvents()) {
          // An event that arrived exactly at the deadline is real protocol
          // progress. Consume it below before making any terminal decision.
          recordProtocolProgress();
        } else if (turn.cancelled) {
          // Preserve the pre-existing bounded cancel behaviour. A stuck prompt
          // lock after stop must not keep a user-cancelled turn alive forever.
          void stopBackendTurn(server, turn.zcodeSid, turn);
          return turnResult(translator, "max_turn_requests");
        } else {
          const frozenMs = Date.now() - lastWatermarkAdvanceAt;
          const activeTools = [...translator.seenToolIds].filter(
            (toolId) => !translator.finalToolIds.has(toolId),
          ).length;
          if (activeTools > 0) {
            // A nonterminal foreground tool is direct evidence that the turn is
            // not complete, even when token/turn counters are quiet. In
            // particular, TaskOutput can legitimately span the generic stale
            // budget while the backend still owns the prompt. Keep forwarding
            // its state-bearing refreshes instead of inventing end_turn.
            log(
              `  [stall] watermark frozen ${Math.round(frozenMs / 1000)}s with ${activeTools} active tool(s); deferring terminal decision`,
            );
            nextNoProgressDecisionAt = Date.now() + NO_PROGRESS_MS;
          } else if (frozenMs < STALE_FREEZE_MS) {
            // The read watermark moved recently — direct evidence the backend is
            // still making progress (typically a sub-agent or slow tool working
            // behind a silent stream). Keep waiting; the 15s stall-reconcile
            // below keeps refreshing the watermark via session/read.
            log(
              `  [stall] watermark advanced within the last ${Math.round(frozenMs / 1000)}s (activeTools=${activeTools}); deferring terminal decision`,
            );
            nextNoProgressDecisionAt = Date.now() + NO_PROGRESS_MS;
          } else if (emittedText || emittedOutput) {
            // Watermark frozen past the budget and something was already
            // delivered — treat as a completed-but-terminal-event-lost turn
            // (never compress its context; the completion is inferred).
            turn.stallRecovered = true;
            log(
              `  [stall] watermark frozen ${Math.round(frozenMs / 1000)}s; ending turn after delivered output`,
            );
            return turnResult(translator, "end_turn");
          } else {
            const reply = await fetchLastReply(server, turn.zcodeSid, differ);
            if (reply && !isReplyAlreadyLiveDelivered(differ, reply)) {
              registerFetchedReply(translator, differ, reply);
              await sendTextChunk(cx, acpSid, reply.text, chunkMsgId);
              turn.stallRecovered = true;
              log(
                `  [stall] watermark frozen ${Math.round(frozenMs / 1000)}s; recovered reply via session/messages`,
              );
              return turnResult(translator, "end_turn");
            }
            log(
              `  [stall] watermark frozen ${Math.round(frozenMs / 1000)}s with no output; stopping backend turn`,
            );
            void stopBackendTurn(server, turn.zcodeSid, turn);
            return turnResult(translator, "max_turn_requests");
          }
        }
      }
    }

    // Drain + handle server→client requests (interaction/*). Runs while holding
    // too: the held prompt still owns `turn.zcodeSid` (and sid-less requests) in
    // `server.pendingTurns`, so `sweepOrphanedServerRequests` leaves them in the
    // queue for this loop. Keeping the drain active while holding ensures
    // background subagent asks and queued backend requests never deadlock.
    // Refreshes the no-progress timer when any are handled outside hold. Pass
    // `turn` so interaction requests become turn-cancel aware (user stop aborts
    // pending popups). Best-effort containment: a throw here would kill the turn
    // loop (and the prompt response with it); warn and keep draining instead.
    let handled = false;
    try {
      handled = await handleServerRequests(server, backend, cx, acpSid, turn, (callId, name) =>
        translator.confirmToolName(callId, name),
      );
    } catch (e) {
      warn(`handleServerRequests threw: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (handled && !turn.holding) {
      recordProtocolProgress();
    }

    if (turn.cancelled) {
      // Cancel requested: fire the stop (cancel()/preempt normally already
      // did — this is a guard) and END THE TURN AT ONCE. The backend's
      // session/stop is fire-and-forget and, as verified against app-server
      // 0.16.5, does NOT abort the in-flight model stream — waiting for the
      // backend's terminal event used to keep the turn streaming for the
      // full remaining generation (10s+ past the stop) while the user stared
      // at a live spinner. Returning here resolves session/prompt with
      // stopReason "cancelled" immediately; the finally below unregisters
      // the turn listener, so events the backend still pushes are delivered
      // to no turn listener, and the next turn's turn-attribution gate
      // discards any residue that slipped into the queue meanwhile.
      if (!turn.stopSent) {
        void stopBackendTurn(server, turn.zcodeSid, turn);
        turn.stopSent = true;
      }
      return cancelledResult();
    }

    const ev = await listener.pollEvent(500);
    if (ev === null) {
      // Dead-reader fast-fail: a backend whose reader died will never emit
      // another event — without this check the loop waits out the full stall
      // policy (2min no-progress / 10min stale-freeze) on a dead process.
      // Throwing the backend-lost shape routes into runOneTurn's respawn
      // recovery instead.
      if (!turn.cancelled && backend.isDead) {
        throw new TurnFailedError({
          code: "UNKNOWN_ERROR",
          message: "Turn execution failed",
          cause: { code: "ERR_INVALID_STATE", message: "reader dead" },
        });
      }
      if (turn.holding) {
        // Held prompt: no thinking hint, no stall reconciliation — the
        // backend owns no turn of ours between chain turns, so silence here
        // is just the wait for the next turn.started (or the grace expiry).
        continue;
      }
      // Thinking-phase hint: if the turn has started but produced no output
      // yet (no text/reasoning/tool streamed), and we've been silent longer
      // than the threshold, emit a single "thinking" thought chunk so the
      // editor shows activity instead of a frozen screen. Skipped once any
      // real output has been dispatched, and never sent after cancellation.
      if (
        !turn.cancelled &&
        !thinkingHintSent &&
        turnStartedAt !== null &&
        !emittedText &&
        !emittedOutput &&
        Date.now() - turnStartedAt > THINKING_HINT_DELAY_MS
      ) {
        thinkingHintSent = true;
        await sendSessionUpdate(cx, acpSid, {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: messages().thinkingPlaceholder },
          messageId: `thinking_${hintIdBase}`,
        });
      }
      // Stall reconciliation: probe authoritative status after 15s of silence.
      // Skipped while cancelled: we've already fired stop, so the backend will
      // emit its own completion event, and this branch would otherwise push
      // stale output or return a wrong stopReason (end_turn / throw) after the
      // user stopped.
      if (
        !turn.cancelled &&
        translator.turnStarted &&
        Date.now() - lastProtocolProgressAt > 15_000 &&
        Date.now() - lastStallCheck > 15_000
      ) {
        lastStallCheck = Date.now();
        const proj = await monitor.pollOnce();
        noteWatermark(proj);
        await forwardAuthoritativeProgress();
        await pollSubagentsOnce();
        // Authoritative terminal broadcast (0.16.9): the protocol layer's
        // state.updated {reason:"prompt_completed"|"prompt_failed"}
        // (server-operations.ts:2469/:2445) proves the backend finished our
        // turn even though turn.completed was lost. `state.updated` carries no
        // turnId, though, so a late `prompt_failed` from a just-interrupted
        // turn can land right after the new turn's `turn.started` (observed
        // live 2026-12-02: killed a live turn after 20s as "turn produced no
        // output"). Confirm against the live projection before ending: if the
        // backend is still running, the broadcast was stale residue — drop it.
        if (translator.sawPromptCompleted || translator.sawPromptFailed) {
          if (proj?.status === "running") {
            log(
              "  [event] ignoring stale state.updated terminal broadcast — backend projection is still running",
            );
            translator.sawPromptCompleted = false;
            translator.sawPromptFailed = false;
            await listener.resubscribe(() => server.nextId());
            continue;
          }
          return await recoverLostTerminalTurn();
        }
        if (proj?.status === "idle") {
          // A single idle probe can also fire mid-work: the backend is silent
          // during the model's thinking/connection phase and may report idle
          // while the turn is still alive. Confirm before trusting it — wait
          // briefly, then probe once more. Only a second idle WITH no queued
          // events ends the turn: an event arriving in the window proves the
          // turn is alive (it stays queued for the next poll).
          await sleep(1500);
          if (listener.hasQueuedEvents()) {
            recordProtocolProgress();
            continue; // alive — events will be consumed by the next poll
          }
          const proj2 = await monitor.pollOnce();
          noteWatermark(proj2);
          await forwardAuthoritativeProgress();
          if (proj2?.status === "idle" && !listener.hasQueuedEvents()) {
            // Turn completed but the event was lost (double-confirmed).
            return await recoverLostTerminalTurn();
          }
          // Second probe says the backend is still working (or events arrived
          // mid-probe) — keep waiting; queued events are consumed by the next
          // poll iteration.
          if (proj2?.status === "running") {
            await listener.resubscribe(() => server.nextId());
          }
          continue;
        }
        if (proj?.status === "running") {
          // Backend still working (or recovering from a stop) — keep waiting.
          // The send-retry loop in prompt() already covers the recovery window
          // for the NEXT turn; for this in-flight turn we just resubscribe and
          // let the backend emit its terminal event when ready.
          await listener.resubscribe(() => server.nextId());
        }
      }
      continue;
    }

    recordProtocolProgress();
    // Steer-swallow guard: a send accepted while the previous turn is still
    // generating is queued as steer input, which the backend silently DROPS
    // when that turn ends — no new turn ever starts (no turn.started), and
    // the attribution gate below would discard the steerQueued event like
    // any other residue, leaving this prompt to hang until the 120s watchdog
    // with the message lost. turn.steerQueued is definitive proof of the
    // swallow: report it at once so the user can resend immediately.
    if (ev.type === "turn.steerQueued" && !translator.turnStarted && gateArmed) {
      await sendTextChunk(cx, acpSid, messages().messageSwallowedByTurn, chunkMsgId);
      return turnResult(translator, "max_turn_requests");
    }
    // Steer observability (#352 follow-up): every drained input becomes a
    // persisted USER message in the backend transcript, but the injection
    // never passes through session/prompt — no client anywhere rendered it
    // (the steering requester got the `_session/steering` outcome reply, not
    // a transcript entry). Echo it to everyone; deliberately BEFORE the
    // attribution gate, since a drain that lands as boundary residue still
    // injected a real user message into the session's history.
    if (ev.type === "turn.steerDrained") {
      echoSteeredInputs(server, acpSid, ev.payload);
    }
    if (turn.holding) {
      if (turn.cancelled) {
        // Cancelled while holding: drain without adopting — the head check
        // above ends the turn as cancelled on the next pass, and a turn
        // arriving after the user's stop must not re-arm this prompt.
        continue;
      }
      // HELD PROMPT event filter. Between chain turns the loop owns nothing,
      // so almost everything is drained and dropped WITHOUT translation
      // (mirrored subagent tool events included — the session-scoped
      // BackgroundTaskListener handles the task cards). Only a turn.started
      // can change the state: adopt it into this prompt, or skip it.
      const evTurnId = (ev.turnId as string | undefined) ?? "";
      if (ev.type === "turn.started") {
        const payload = ev.payload as { inputSource?: string; executionKind?: string } | undefined;
        const skip =
          payload?.executionKind === "controlOnly" ||
          // The manual /compact internal turn: a NON-background turn starting
          // while the compaction flag is set. Its id is remembered so it stays
          // skipped even after the flag clears mid-run.
          (!!evTurnId &&
            payload?.inputSource !== "background_task" &&
            server.autoCompactInFlight.has(turn.zcodeSid)) ||
          // A turn the notification-forwarding path owns: adopting it would
          // render it twice.
          (!!evTurnId && bgTasks?.isForwardingTurn(evTurnId) === true);
        if (skip) {
          if (evTurnId) skippedTurnIds.add(evTurnId);
          log(`  [hold] turn.started (${evTurnId.slice(-8) || "?"}) skipped while holding`);
          continue;
        }
        // ADOPT: this backend turn (background follow-up or a user-steered
        // turn) joins the prompt. The translator's armed adopt consumes the
        // turn.started; per-turn counters reset for the new chain member.
        turn.holding = false;
        skippedTurnIds.clear();
        outstandingClearedAt = null;
        emptyRosterStreak = 0;
        chainResetCounters();
        log(`  [hold] adopted turn ${evTurnId.slice(-8) || "?"} into held prompt`);
        // V2 clients went idle at the previous member's end — the adopted
        // member is foreground work again.
        if (turn.face === "v2") await emitV2State(server, acpSid);
        // Fall through: the turn.started capture below takes
        // foregroundExecutionId, translate() consumes the adopt, and the
        // turn runs the full existing path.
      } else if (ev.type === "turn.completed" || ev.type === "turn.failed") {
        if (evTurnId && skippedTurnIds.has(evTurnId)) {
          // Terminal of a skipped turn: drop it and prune the skip set.
          skippedTurnIds.delete(evTurnId);
          log(`  [hold] skipped turn ${evTurnId.slice(-8)} terminal dropped`);
        }
        continue;
      } else if (evTurnId && skippedTurnIds.has(evTurnId)) {
        continue; // event of a skipped turn
      } else {
        continue; // everything else drains without translation
      }
    }
    // Turn-attribution gate: before this turn's own turn.started arrives, any
    // event is leftover from a prior turn (cancelled/preempted but still
    // finalising) that landed in the queue while send was retrying on a busy
    // backend. Discard it — including a prior turn's turn.completed, which
    // would otherwise make this turn exit (cancelled) before it even begins.
    //
    // The gate must run BEFORE translate(): translator flags (turnDone /
    // turnFailed / turnResultType) are sticky, so translating a prior turn's
    // terminal event here would flip them and make THIS turn exit prematurely
    // at the first check after its own turn.started passes the gate.
    //
    // Armed when this send preempted another prompt, OR when a cancel is
    // recent: the backend ignores session/stop, so an abandoned turn keeps
    // streaming until its natural end while the turn loop has already
    // returned — a prompt sent in that window reaches subscribe while the
    // residue is still arriving. Backend serialisation bounds the exposure:
    // a send is accepted only after the prior turn released the lock, so the
    // residue can only arrive BEFORE this turn's turn.started. (A send that
    // lands mid-generation instead is a steer whose input is dropped — the
    // turn.steerQueued guard above reports that at once.) A follow-up turn
    // that already ENDED while the send was busy-retrying leaves no residue
    // for this gate — the send-accept path cuts its backlog through the
    // terminal (EventStreamListener.dropBacklogBeforeOwnTurn) — which is one
    // reason the gate stays unarmed without a preempt/cancel.
    if (shouldDropEventForTurnAttribution(ev, translator.turnStarted, gateArmed)) {
      continue;
    }
    if (ev.type === "turn.started") {
      // Remember the runtime's foreground execution id: the v4/command stop
      // (see stopBackendTurn) targets it if the user cancels mid-turn.
      const fge = (ev.payload as { foregroundExecutionId?: string } | undefined)
        ?.foregroundExecutionId;
      if (fge) turn.foregroundExecutionId = fge;
      // The send RPC carries no message id — the backend's persisted one is
      // announced here (V2 answers session/prompt with it, ADR-0039).
      const startedPayload = (ev.payload ?? {}) as Record<string, unknown>;
      const startedInfo: TurnStartedInfo = {
        turnId: (ev.turnId as string | undefined) ?? "",
        messageId:
          typeof startedPayload["messageId"] === "string"
            ? (startedPayload["messageId"] as string)
            : undefined,
        inputId:
          typeof startedPayload["inputId"] === "string"
            ? (startedPayload["inputId"] as string)
            : undefined,
        input:
          typeof startedPayload["input"] === "string"
            ? (startedPayload["input"] as string)
            : undefined,
        inputSource:
          typeof startedPayload["inputSource"] === "string"
            ? (startedPayload["inputSource"] as string)
            : undefined,
        foregroundExecutionId: fge,
      };
      server.noteTurnStarted?.(turn.zcodeSid, startedInfo);
      turn.onTurnStarted?.(startedInfo);
    }
    const internalEvents = translator.translate(ev);
    // Capture the turn-start timestamp for the thinking-phase hint above.
    // Done after translate so the flag flip on the turn.started event is
    // observed on the same iteration that processes it.
    if (turnStartedAt === null && translator.turnStarted) {
      turnStartedAt = Date.now();
    }
    for (const iev of internalEvents) {
      if (iev.kind === "TextDelta" || iev.kind === "ReasoningDelta") emittedText = true;
      // A text delta the session's BackgroundTaskListener already forwarded
      // reached the clients from there, and sits on the differ's live ledger
      // (forwardText noted it): dispatching it here too renders it twice.
      const forwarded = iev.kind === "TextDelta" && bgTasks?.forwardedDelta(ev) === true;
      // Track live-delivered content per kind so the turn-completion replay
      // can content-suppress a journal copy even when the two id systems
      // failed to meet (see the completion loop below).
      if (iev.kind === "TextDelta") {
        if (!forwarded) differ.noteLiveTextDelta("text", iev.text, iev.messageId);
      } else if (iev.kind === "ReasoningDelta") {
        differ.noteLiveTextDelta("reasoning", iev.text, iev.messageId);
      }
      if (iev.kind === "ToolCallNew" || iev.kind === "ToolCallUpdate") emittedOutput = true;
      // Sync usage to the differ so the turn-completion diff doesn't re-emit a
      // UsageDelta for the same value (the differ's lastUsage baseline is
      // otherwise only set by its own diff / emitInitialUsage).
      if (iev.kind === "UsageDelta") differ.setLastUsage(iev.used);
      if (forwarded) continue;
      await dispatchEvent(server, cx, acpSid, iev, chunkMsgId);
    }

    // Filesystem-permission failure surfacing (the tool output itself already
    // reached the editor above). Two scans, both only on tool.updated so
    // mid-stream deltas aren't scanned, and both skipping read-only tools —
    // their output merely ECHOES text, and acting on it would raise a phantom
    // ask for a path nothing tried to touch.
    if (ev.type === "tool.updated") {
      const outputText = JSON.stringify(ev.payload ?? {});
      const toolCallId = String((ev.payload as { toolCallId?: unknown })?.toolCallId ?? "");
      const toolName = (translator.toolNames.get(toolCallId) ?? "").toLowerCase();
      // Case-insensitive: zsh prints redirects as "operation not permitted".
      const lower = outputText.toLowerCase();
      const scannable = !READ_ONLY_TOOLS.has(toolName);
      if (scannable && server.backendSandboxed && lower.includes("operation not permitted")) {
        // Sandbox write-denial (ADR-0011): EPERM outside the Seatbelt
        // whitelist → dynamic-allow flow (ask → persist → kill backend → the
        // turn unwinds as cancelled; prompt() fires the continuation). Gated
        // on the PROCESS fact backendSandboxed (not the config wish) — EPERM
        // can only come from a sandboxed process; unsandboxed EPERM is
        // ordinary filesystem permissions.
        const denial = extractSandboxDenial(outputText);
        if (denial) {
          await handleSandboxDenial(
            server,
            cx,
            acpSid,
            denial,
            toolCallId,
            turn,
            // Freeze callback: the stop pair halts the backend's generation
            // for the duration of the ask (the model must not work past the
            // EPERM it caused). stopSent is marked so the cancelled-exit
            // guard below does not fire a redundant second stop.
            async (t) => {
              t.stopSent = true;
              await stopBackendTurn(server, t.zcodeSid, t);
            },
          );
          if (turn.cancelled) return cancelledResult();
          // An allow settled with the turn FROZEN: the stop's terminal event
          // sits in the backlog and would end the round end_turn BEFORE the
          // batch flush cancels it and queues the continuation — which would
          // orphan the grant (the flush only continues sessions with an
          // in-flight turn). Hold until the window flushes; the flush's
          // cancel then wins and prompt() consumes the continuation.
          if (server.sandboxRestartBatcher.pendingFor(acpSid)) {
            await waitForSandboxBatchFlush(server, acpSid);
            if (turn.cancelled) return cancelledResult();
          }
        } else {
          // No path parsed — one generic hint per session, not one per retry.
          let asked = server.sandboxAskedPaths.get(acpSid);
          if (!asked) {
            asked = new Map();
            server.sandboxAskedPaths.set(acpSid, asked);
          }
          if (asked.get(GENERIC_HINT_KEY) === undefined) {
            asked.set(GENERIC_HINT_KEY, Number.POSITIVE_INFINITY);
            await sendTextChunk(cx, acpSid, messages().sandboxGenericDenialHint, chunkMsgId);
          }
        }
      } else if (scannable && lower.includes("permission denied")) {
        // EACCES — ordinary filesystem permissions, sandbox or not. Nothing
        // the bridge can "allow" (no popup fixes chmod/ownership), so surface
        // it as a one-time hint per path per session; without it the model
        // silently swallows the failure and reroutes, and the user never
        // learns why the command died.
        const deniedPath = extractPermDeniedPath(outputText);
        if (deniedPath) {
          const cwd = server.sessionCwds.get(acpSid);
          const real = resolveReal(
            path.isAbsolute(deniedPath)
              ? deniedPath
              : path.resolve(cwd ?? process.cwd(), deniedPath),
          );
          let hinted = server.fsDeniedPaths.get(acpSid);
          if (!hinted) {
            hinted = new Set();
            server.fsDeniedPaths.set(acpSid, hinted);
          }
          if (!hinted.has(real)) {
            hinted.add(real);
            await sendTextChunk(cx, acpSid, messages().fsPermDeniedHint(real), chunkMsgId);
          }
        }
      }
    }

    // Per-tool-result backend reads are gone (ADR-0035): every read here is a
    // whole-store scan on the backend, so edit diffs and todos ride the
    // turn-completion diff instead of being fetched per completed tool. The
    // live result event already closes the card (status + text output); only
    // the rich payload (diff/locations) waits for completion.
    //
    // Kept: EnterPlanMode switches the session mode mid-turn without a
    // session/setMode notification; reconcile immediately so the editor's
    // mode indicator flips without waiting for turn completion. Rare enough
    // (once per planning turn) to justify its read.
    if (ev.type === "tool.updated") {
      const payload = ev.payload as { kind?: string; toolCallId?: string };
      if (payload.kind === "result" && payload.toolCallId) {
        if (translator.toolNames.get(payload.toolCallId) === "EnterPlanMode") {
          await emitModeIfChanged(server, cx, acpSid, turn.zcodeSid);
        }
      }
    }

    // Sync translator → differ seen-tool-ids so the turn-completion differ.diff
    // doesn't re-emit tools the event path already dispatched (which would clear
    // Bash terminal output via a content-less ToolCallNew through the terminal
    // path). Without this, Bash output is wiped on the next turn.
    //
    // Diff-carrying tools withhold the completed transition instead: their
    // live result event carries no structured diff, and marking completed
    // would suppress the very transition that delivers it from the completion
    // snapshot (see deferToolPayload).
    for (const seenId of translator.seenToolIds) {
      if (DIFF_TOOL_NAMES.has((translator.toolNames.get(seenId) ?? "").toLowerCase())) {
        differ.deferToolPayload(seenId);
      } else {
        differ.markToolSeen(seenId);
      }
    }

    if (translator.turnDone) {
      // Standard usage updates for the backend turn that just ended
      // (`token_usage`, then the cumulative `usage_update`). A turn that
      // settles on the early returns below reports without waiting: an await
      // before `betweenMembers` is marked would reopen the one-loop window (a
      // turn starting here would read this loop as done). The ledger reports
      // a backend turn once, whichever path gets there.
      const settlesNow =
        turn.cancelled || translator.turnFailed || translator.turnResultType === "cancelled";
      if (translator.completedTurn && settlesNow) {
        void noteTurnTokenUsage(server, acpSid, translator.completedTurn, cx);
      }
      if (translator.turnFailed && !turn.cancelled) {
        // Best-effort stop in case the failed turn left a residual lock.
        void stopBackendTurn(server, turn.zcodeSid, turn);
      }
      if (
        (translator.turnFailed || translator.turnResultType === "cancelled") &&
        !turn.cancelled &&
        !backend.isDead &&
        translator.hasUnconfirmedToolNames()
      ) {
        // These terminal events bypass the normal history diff. Read only for
        // names so a failed turn cannot replay output into a retry.
        try {
          const history = await fetchMessages(server, turn.zcodeSid, {
            ...TURN_READ,
            afterMessageId: differ.historyAnchor,
          });
          for (const update of translator.reconcileToolNames(history)) {
            await dispatchEvent(server, cx, acpSid, update, chunkMsgId);
          }
        } catch (e) {
          warn(`tool name reconciliation failed: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      // User requested cancel (via cancel()/preempt). Whatever the backend's
      // terminal resultType (cancelled / success / failed), honour the user's
      // intent and report cancelled.
      if (turn.cancelled || translator.turnResultType === "cancelled") {
        return cancelledResult();
      }
      if (translator.turnFailed) {
        // Throw a TurnFailedError carrying the structured error so the caller
        // (prompt's retry loop) can classify transient vs fatal. The error
        // message is formatted for display when it ultimately reaches the user.
        throw new TurnFailedError(translator.turnError ?? {});
      }
      // Post-terminal window begins: from here to the hold decision (or the
      // exit) the loop awaits, and the next backend turn can start meanwhile
      // (PendingTurn.betweenMembers).
      turn.betweenMembers = true;
      if (translator.completedTurn && !settlesNow) {
        await noteTurnTokenUsage(server, acpSid, translator.completedTurn, cx);
      }
      // Fallback: if no text streamed, surface the last assistant reply.
      if (!emittedText) {
        const reply = await fetchLastReply(server, turn.zcodeSid, differ);
        if (reply && !isReplyAlreadyLiveDelivered(differ, reply)) {
          registerFetchedReply(translator, differ, reply);
          await sendTextChunk(cx, acpSid, reply.text, chunkMsgId);
        }
      }
      // Turn-completion diff: emits PlanUpdate (todos) + final usage_update,
      // reconciles any snapshot-only tool events, and replays assistant text
      // that never reached the live event stream.
      //
      // TextDelta/ReasoningDelta are filtered only when the same message was
      // ALREADY streamed live (dedup by backend message id — `translator`
      // records `assistantMessageId` per streamed delta, the differ tags its
      // replay with the same id). The differ's seenMessageIds dedup cannot
      // bridge the two paths because the streaming path uses a client-generated
      // chunkMsgId while the differ keys on the backend's message info.id.
      //
      // Without this per-message dedup the whole reply would be dispatched a
      // second time; without the replay, a backend turn resumed while no
      // listener was attached (e.g. the main-branch turn auto-resumed after
      // compaction, before the user's next send) would leave its entire output
      // invisible in the UI. `fetchLastReply` above only covers the last
      // assistant message, not the whole missing span.
      //
      // Scoped to the differ's anchor: the completion diff only cares about
      // THIS turn's messages, and the baseline markSeen at turn entry already
      // covers everything before the anchor (so even the backend's
      // cursor-not-found full-list fallback dedups against seen ids). No
      // `limit`: a long turn's own message count is the natural bound, and a
      // cap here would silently drop the earliest messages of a huge turn.
      const snapshot = await buildSnapshot(server, turn.zcodeSid, {
        ...TURN_READ,
        afterMessageId: differ.historyAnchor,
      });
      for (const update of translator.reconcileToolNames(snapshot.messages ?? [])) {
        await dispatchEvent(server, cx, acpSid, update, chunkMsgId);
      }
      const completionEvents = differ.diff(snapshot);
      for (const iev of completionEvents) {
        // Per-kind dedup (see deliveredReasoningMessageIds): text and reasoning
        // share one assistant message id, so the kind that streamed live must
        // be suppressed while the other kind — typically GLM reasoning that
        // only exists in the completion snapshot — must still go through.
        if (iev.kind === "TextDelta" || iev.kind === "ReasoningDelta") {
          const delivered =
            iev.kind === "TextDelta"
              ? translator.deliveredMessageIds
              : translator.deliveredReasoningMessageIds;
          if (iev.messageId && delivered.has(iev.messageId)) continue;
          // Belt under the id bridge: ids delivered live through paths this
          // translator never saw (background notification forwarding,
          // fetchLastReply), then content-level suppression — the live stream
          // and the journal read can disagree on ids (3.18.0's wire spelled
          // them `messageId`, older providers stream without any id), and
          // re-dispatching already-seen text renders a verbatim duplicate
          // bubble in every ACP client.
          const liveContent =
            iev.kind === "TextDelta" ? differ.liveTextDelivered : differ.liveReasoningDelivered;
          const liveDelivered =
            iev.kind === "TextDelta" && iev.messageId
              ? differ.liveTextMessageIds.has(iev.messageId)
              : false;
          if (liveDelivered || isContentLiveDelivered(liveContent, iev.text)) {
            warn(
              `  ⚠ completion replay suppressed (${iev.kind} already delivered live; ` +
                `messageId=${iev.messageId ?? "<no-id>"}, delivered ids: ` +
                `[${[...delivered].join(", ")}] live-ids: [${[...differ.liveTextMessageIds].join(
                  ", ",
                )}])`,
            );
            continue;
          }
        }
        await dispatchEvent(server, cx, acpSid, iev, chunkMsgId);
      }
      // Held prompt chain: advance the differ anchor past this turn's
      // messages so the NEXT chain member's completion diff (scoped
      // afterMessageId: anchor) cannot replay them — the same re-baseline
      // the send-accept path performs across turns.
      differ.markSeen(snapshot.messages ?? []);
      // A failed read leaves the residue flagged: the next entry baselines it.
      if (!historyReadFailed(snapshot.messages ?? [])) differ.residue = false;
      // The store now covers everything this window delivered, so the
      // live-delivery record can retire — clearing it here (not at the next
      // turn's entry) is what keeps a cancelled predecessor's late-persisted
      // row suppressed until exactly this point.
      differ.resetLiveDelivery();
      if (bgTasks?.subagentWorkOutstanding() && !rivalOrphanLoop(server, turn)) {
        // HOLD: subagent-kind background work is outstanding — keep
        // session/prompt open for the backend's follow-up turn. Per-chain
        // resets + translator re-arm; emitModeIfChanged / turnResult wait
        // for the chain end (loop-top hold block, grace expiry) — an
        // adopted turn re-enters this block at ITS terminal instead.
        turn.primaryDone = true;
        turn.holding = true;
        turn.betweenMembers = false;
        differ.resetTurn();
        emittedText = false;
        emittedOutput = false;
        thinkingHintSent = false;
        turnStartedAt = null;
        lastProtocolProgressAt = Date.now();
        nextNoProgressDecisionAt = lastProtocolProgressAt + NO_PROGRESS_MS;
        lastWatermarkAdvanceAt = Date.now();
        lastUpstreamProgressAt = lastProtocolProgressAt;
        lastStallCheck = Date.now();
        translator.beginChainedTurn();
        log("  [hold] backend turn done; holding prompt for outstanding subagent work");
        // V2: the backend turn ended, so the session is idle between chain
        // members (V1 keeps the whole chain running, ADR-0034).
        if (turn.face === "v2") {
          noteV2TurnEnd(server, acpSid, v2StopOf(translator), toV2Usage(translator.turnUsage));
          await emitV2State(server, acpSid);
        }
        continue;
      }
      turn.primaryDone = true;
      turn.betweenMembers = false;
      // Mode reconciliation: an in-turn tool (EnterPlanMode/ExitPlanMode) can
      // switch the session mode without the bridge intermediating, so no
      // session/setMode notification fires. Re-read the authoritative mode and
      // push current_mode_update + config_option_update when it changed since
      // the last value advertised to the client.
      await emitModeIfChanged(server, cx, acpSid, turn.zcodeSid);
      if (turn.face === "v2") {
        noteV2TurnEnd(server, acpSid, v2StopOf(translator), toV2Usage(translator.turnUsage));
      }
      return turnResult(translator, "end_turn");
    }
  }
}

/**
 * Turn-attribution gate decision (pure, exported for tests): whether an event
 * observed before this turn's own `turn.started` should be dropped as leftover
 * residue of a prior turn.
 *
 * Residue only exists when this send preempted/cancelled another prompt (its
 * finalising events land in the new listener's queue). Without preemption the
 * queue can only carry events of a backend-owned turn already active at send
 * time — e.g. the main-branch turn auto-resumed after a compaction — which
 * this send was steered into and which emits no new `turn.started`; dropping
 * those events would silently swallow the whole turn's output in the UI.
 * A follow-up turn that already ENDED before the subscribe is handled
 * earlier instead: the send-accept path cuts its queued backlog through the
 * terminal (EventStreamListener.dropBacklogBeforeOwnTurn).
 */
export function shouldDropEventForTurnAttribution(
  ev: { type: string },
  turnStarted: boolean,
  preempted: boolean,
): boolean {
  return !turnStarted && preempted && ev.type !== "turn.started";
}

/**
 * Register a fetchLastReply-delivered message as text-delivered so the
 * turn-completion diff replay doesn't dispatch the same text a second time
 * (the differ never saw this message — its live events were lost — so its
 * diff would re-emit the TextDelta). Reasoning is NOT registered: it was
 * never streamed either, so the replay dispatching it is pure gain.
 * Registers on the differ's live-delivery tracker too (id + content) so a
 * reply without a usable journal id is still content-suppressed.
 */
function registerFetchedReply(
  translator: EventTranslator,
  differ: ProjectionDiffer,
  reply: { text: string; messageId: string | null },
): void {
  if (reply.messageId) translator.deliveredMessageIds.add(reply.messageId);
  differ.noteLiveTextDelta("text", reply.text, reply.messageId ?? undefined);
}

/**
 * Whether a fetchLastReply candidate is a reply the client ALREADY received —
 * typically a CANCELLED turn's row: the backend persists it only after the
 * stop settles, so the cancelled loop never marked it seen (no completion diff
 * runs on a cancel), and `hasSeenMessage` cannot skip it. Sending it here would
 * re-display a reply the user watched being interrupted (observed live
 * 2026-12-11 behind the queued-after-cancel drain). Id first, then content —
 * same order as the completion replay's belt.
 */
function isReplyAlreadyLiveDelivered(
  differ: ProjectionDiffer,
  reply: { text: string; messageId: string | null },
): boolean {
  if (reply.messageId && differ.liveTextMessageIds.has(reply.messageId)) return true;
  return isContentLiveDelivered(differ.liveTextDelivered, reply.text);
}

/**
 * An orphan loop (src/v2/orphan.ts) live for this session other than `turn`.
 * BackgroundTaskListener.adoptForV2 hands a turn to one only when no loop has
 * a claim on it, and the roster it read for that can be stale by the time
 * this loop's completion diff returns: work that was not outstanding at the
 * turn's start is now. The orphan then owns the chain from that turn on, so
 * this loop ends here instead of re-arming its hold beside it and adopting
 * the same turns — two loops streaming one turn render it twice.
 */
function rivalOrphanLoop(server: ZcodeAcpServer, turn: PendingTurn): boolean {
  return [...server.pendingTurns.values()].some(
    (t) => t !== turn && t.zcodeSid === turn.zcodeSid && t.adoptNextTurn === true && !t.cancelled,
  );
}

/**
 * Fetch the last assistant message text as a fallback for lost text events.
 *
 * Retries up to 4 times with a short delay because zcode has a data-consistency
 * window after `status:idle` where `session/messages` may not yet include the
 * just-finished reply. Skips assistant messages the differ already saw (by
 * dedup key) so a previous turn's reply is never re-emitted as this turn's.
 *
 * Scoped to the differ's anchor plus a tail cap: the just-finished reply is
 * the newest message, and the cap bounds the backend's cursor-not-found
 * fallback (a rewind that discarded the anchor's branch answers with the
 * whole store) to a window that still contains the reply.
 */
async function fetchLastReply(
  server: ZcodeAcpServer,
  zcodeSid: string,
  differ: ProjectionDiffer,
): Promise<{ text: string; messageId: string | null } | null> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const messages = await fetchMessages(server, zcodeSid, {
      ...TURN_READ,
      afterMessageId: differ.historyAnchor,
      limit: REPLY_READ_LIMIT,
    });
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (!m) continue;
      if (m.info?.role !== "assistant") continue;
      // Skip messages the differ already processed (previous turns).
      if (differ.hasSeenMessage(m)) continue;
      for (let j = (m.parts ?? []).length - 1; j >= 0; j--) {
        const p = m.parts[j];
        if (p && typeof p === "object" && (p as { type?: string }).type === "text") {
          const text = (p as { text?: string }).text ?? "";
          if (text.trim()) return { text, messageId: m.info?.id ?? null };
        }
      }
    }
    if (attempt < 3) await sleep(400);
  }
  return null;
}

/**
 * Flatten the todos payload from `session/read`. Prefers the top-level `todos`;
 * when empty, flattens `todoGroups` — the real backend dump carries todos as a
 * list of groups (each with `entries` or `todos`), not a single object. Mirrors
 * Python `_build_snapshot`. Exported for unit testing.
 */
export function flattenTodos(
  todos: unknown[] | undefined,
  todoGroups: Array<{ entries?: unknown[]; todos?: unknown[] }> | undefined,
): unknown[] {
  const top = todos ?? [];
  if (top.length > 0 || !Array.isArray(todoGroups)) return top;
  let flat: unknown[] = [];
  for (const g of todoGroups) {
    if (!g) continue;
    flat = flat.concat(g.entries ?? g.todos ?? []);
  }
  return flat;
}

/** Build a {projection, messages, todos} snapshot from session/messages + session/read. */
async function buildSnapshot(
  server: ZcodeAcpServer,
  zcodeSid: string,
  opts: FetchMessagesOptions = {},
  /** Pre-fetched messages (skip the history read): callers that just read
   * the store for a replay/differ baseline pass their copy instead of paying
   * a second full session/messages scan. */
  presetMessages?: ZcodeMessage[],
): Promise<ZcodeSnapshot> {
  const backend = await server.ensureBackend();
  const [msgs, readResp] = await Promise.all([
    presetMessages ?? fetchMessages(server, zcodeSid, opts),
    backend.request(server.nextId(), "session/read", { sessionId: zcodeSid }, 8000),
  ]);
  const read = (readResp.result ?? {}) as {
    projection?: ZcodeSnapshot["projection"];
    todos?: unknown[];
    todoGroups?: Array<{ entries?: unknown[]; todos?: unknown[] }>;
  };
  const todos = flattenTodos(read.todos, read.todoGroups);
  return { projection: read.projection, messages: msgs, todos };
}

/**
 * Re-read the authoritative session mode and, if it changed since the last
 * value advertised to the client, emit `current_mode_update` +
 * `config_option_update`. Covers in-turn mode switches performed by internal
 * tools (EnterPlanMode/ExitPlanMode) that bypass `session/setMode` and thus
 * emit no notification of their own.
 *
 * Both updates use the same observation. An unknown mode leaves the client
 * display untouched until a later event or read confirms the effective mode.
 * Best-effort: failures are logged and swallowed so they never break the
 * turn-completion path.
 */
export async function emitModeIfChanged(
  server: ZcodeAcpServer,
  cx: acp.AgentContext,
  acpSid: string,
  zcodeSid: string,
): Promise<void> {
  try {
    // One read feeds both the mode resolution and the configOptions build.
    const read = await readTrustedSettings(server, zcodeSid);
    if (!read) return; // unconfirmable — end this refresh, keep the display
    const resolution = await resolveSessionMode(server, zcodeSid, { read });
    if (resolution.effective === undefined) return;
    if (server.lastMode.get(acpSid) === resolution.effective) return;
    await publishResolvedMode(server, cx, acpSid, zcodeSid, resolution);
    log(`session/prompt: mode changed → ${resolution.effective}`);
  } catch (e) {
    warn(`emitModeIfChanged failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * Tools whose live result event carries no structured diff/locations: the
 * differ withholds their completed transition (deferToolPayload) so the
 * turn-completion snapshot diff delivers the rich payload instead (ADR-0035 —
 * no per-tool-result whole-store reads mid-turn). Keys lowercase; matching is
 * case-insensitive.
 */
const DIFF_TOOL_NAMES = new Set(["edit", "write", "applypatch"]);

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
