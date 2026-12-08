/**
 * Settings API routes (ADR-0025), served on the bridge's loopback server and
 * re-served by the hub behind the token.
 *
 * The handler is a single factory mounted in both places, so the two routes
 * cannot drift. Everything here is a thin translation layer over
 * `src/settings/*`: parse the request, call the module, map the outcome to a
 * status code and an **effect class** the client can act on.
 *
 * Effect classes are the contract's most important field. A write answers
 * `immediate` when the running backend picks it up by itself (the provider
 * table is polled every ~1s; skills enablement is read live) and
 * `needs-restart` when the agent read it once at startup (MCP servers, hooks,
 * subagent markdown). A client that ignores this shows the user a toggle that
 * appears to do nothing.
 *
 * Error mapping is deliberately coarse — the module's messages are already
 * actionable, so they are passed through as `error` rather than re-coded.
 * Only the validation failures that indicate a malformed request get a 400;
 * an unreachable or failing upstream gets 502/504 (the request may still have
 * been carried out, so the client retries with the same idempotency key);
 * everything else is a 500, because it means the environment is wrong.
 */

import type { IncomingMessage, ServerResponse } from "node:http";

import { backendCapabilities } from "../backend/adapter.js";
import { loadAllModels, modelContextWindow } from "../config/options.js";
import {
  createCustomEngine,
  deleteCustomEngine,
  listCustomEngines,
} from "../engines/custom-config.js";
import { clearEngineProbeCache, probeEngine, type EngineProbe } from "../engines/probe.js";
import { loadEngineRegistry, type EngineProfile } from "../engines/registry.js";
import type { ZcodeAcpServer } from "../server.js";
import { warn } from "../utils.js";
import {
  removeModel,
  readProviderConfig,
  createProvider,
  deleteProvider,
  reorderProviders,
  updateProvider,
  upsertModel,
} from "../settings/provider-config.js";
import { testModelConnectivity } from "../settings/model-connectivity.js";
import {
  readCliConfig,
  addHookEntry,
  readHooks,
  removeHookEntry,
  removeMcpServer,
  setHooksEnabled,
  setMcpServerEnabled,
  updateHookEntry,
  upsertMcpServer,
  validateMcpServer,
  type HookEventName,
} from "../settings/cli-config.js";
import {
  BUILT_IN_AGENTS,
  createAgent,
  deleteAgent,
  listAgents,
  setAgentEnabled,
  setBuiltInAgentModel,
  updateAgent,
} from "../settings/agents-config.js";
import {
  copySkillToUser,
  deleteSkill,
  listSkills,
  readSkillDetail,
  setSkillEnabledByPath,
} from "../settings/skills.js";
import { fetchMcpHealth } from "../settings/mcp-status.js";
import { listBackups, readJsonDocument, writeJsonAtomic } from "../settings/atomic-write.js";
import { BrokenConfigError, SignInRequiredError, UpstreamError } from "../settings/errors.js";
import {
  appBundlePath,
  appUpdateState,
  checkForAppUpdate,
  fetchReleaseManifest,
  installedAppVersion,
  isNewerVersion,
  resetAppUpdateStateForTest as resetAppUpdateForTest,
  startAppUpdate,
  type ReleaseChannel,
  type ReleaseFile,
} from "../settings/app-update.js";
import { readUsageStats, type UsageRange } from "../settings/usage-stats.js";
import {
  amendRunSettings,
  conversationRuns,
  deleteWorkflow,
  dismissFinishedSessionRuns,
  dismissWorkflowRun,
  dismissWorkflowRuns,
  getWorkflow,
  listRuns,
  listWorkflows,
  moveWorkflow,
  requireWorkflowEnabled,
  resolveWorkflowZcodeSid,
  resumeWorkflowRun,
  runArtifactData,
  runArtifactRead,
  runArtifacts,
  runEvents,
  runNodeResult,
  runWorkspace,
  setWorkflowGateMode,
  startSavedWorkflow,
  stopWorkflowRun,
  updateWorkflowMeta,
  workflowCreatePrompt,
  WorkflowApiError,
  WORKFLOW_GATE_SETTINGS,
  type WorkflowGateModeSetting,
  type WorkflowScope,
} from "../settings/workflow.js";
import { workflowOverrideNow } from "../config/workflow-gate.js";
import { defaultModelSetting, setDefaultModel } from "../settings/default-model.js";
import {
  defaultThoughtLevelSetting,
  setDefaultThoughtLevel,
} from "../settings/default-thought-level.js";
import {
  codingPlanProviderIds,
  isCodingPlanProvider,
  markResetHistoryRead,
  readResetStatus,
  requestResetOpportunity,
  resolveResetAuthorization,
  useResetCard,
  type ResetType,
} from "../settings/coding-plan.js";
import { queryQuota } from "../quota/index.js";
import {
  isPlatformUsageRange,
  readPlatformUsage,
  type PlatformUsageRange,
} from "../quota/platform-usage.js";
import { zcodeCliConfigPath, zcodePersonalProviderPath } from "../utils.js";

/** Body size cap. Settings payloads are small; hooks are the largest. */
const MAX_BODY_BYTES = 256 * 1024;

type Effect = "immediate" | "needs-restart";

interface OkBody {
  ok: true;
  effect?: Effect;
  [key: string]: unknown;
}

function sendJson(res: ServerResponse, code: number, body: unknown): void {
  if (res.writableEnded) return;
  const payload = JSON.stringify(body);
  res.writeHead(code, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(payload),
    "Cache-Control": "no-store",
  });
  res.end(payload);
}

function sendError(res: ServerResponse, code: number, error: string): void {
  sendJson(res, code, { ok: false, error });
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new Error("request body too large");
    chunks.push(chunk as Buffer);
  }
  if (chunks.length === 0) return {};
  const text = Buffer.concat(chunks).toString("utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("request body is not valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("request body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

function str(body: Record<string, unknown>, key: string): string | undefined {
  const value = body[key];
  return typeof value === "string" ? value : undefined;
}

function bool(body: Record<string, unknown>, key: string): boolean | undefined {
  const value = body[key];
  return typeof value === "boolean" ? value : undefined;
}

function num(body: Record<string, unknown>, key: string): number | undefined {
  const value = body[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * Decode one path segment, treating a malformed escape as a bad request.
 *
 * `decodeURIComponent` throws on a truncated escape (`/settings/mcp/%E0`),
 * which would otherwise fall through to the route-level catch and answer 500
 * with a warn — the request was malformed, the server is fine.
 */
function segment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new BadRequest(`malformed percent-encoding in path segment: ${raw}`);
  }
}

/** A request the client got wrong — always a 400, never a 500. */
class BadRequest extends Error {}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Map a module error to a status code.
 *
 * Three classes, and the distinction matters for retry: a broken environment
 * (a damaged config file) is a 500 the client cannot fix; an UPSTREAM failure —
 * the reset API or the release manifest being unreachable, timing out, or
 * answering 5xx — is a 502/504, which tells the client "your request may have
 * been carried out, ask again with the same idempotency key" rather than "you
 * built the request wrong". Only a genuine business rejection is a 400.
 *
 * Classification is structural, never message-matching (#240's original bug
 * shape): the settings modules throw typed errors at the site where the
 * intent is known (`BadRequest` here, `BrokenConfigError`/`UpstreamError` in
 * src/settings/errors.ts), and Node's own network failures carry their errno
 * structurally — `fetch` wraps it in `cause.code` (an `AggregateError` nests
 * it in `cause.errors[].code`), the http client sets `error.code` directly,
 * and the AbortSignal timeout surfaces as a DOMException named TimeoutError.
 * A bare `Error` is the default and stays a 400: the bulk of those are the
 * modules' own request validation ("timeoutMs must be a positive number" is
 * the client's fault, not a gateway timeout).
 */
function statusFor(error: unknown): number {
  if (error instanceof BadRequest) return 400;
  if (error instanceof BrokenConfigError) return 500;
  if (error instanceof UpstreamError) return 502;
  if (error instanceof Error) {
    if (error.name === "TimeoutError" || error.name === "AbortError") return 504;
    const err = error as NodeJS.ErrnoException & {
      cause?: { code?: unknown; errors?: Array<{ code?: unknown }> };
    };
    const codes = [
      err.code,
      err.cause?.code,
      ...(err.cause?.errors ?? []).map((e) => e.code),
    ].filter((c): c is string => typeof c === "string");
    if (
      codes.some(
        (c) =>
          /^(ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ECONNABORTED|EPIPE)$/u.test(c) ||
          // undici's own failure family — e.g. a destroyed socket surfaces as
          // cause.code UND_ERR_SOCKET ("fetch failed" with no errno).
          /^UND_ERR_/u.test(c),
      )
    ) {
      return 502;
    }
    if (codes.some((c) => /^(EACCES|EPERM|EISDIR|ENOTDIR)$/u.test(c))) return 500;
  }
  return 400;
}

/** How `/settings/backends` probes one engine (ADR-0040). */
export type EngineProbeFn = (
  profile: EngineProfile,
  options: { force: boolean },
) => Promise<EngineProbe>;

export interface SettingsHandlerOptions {
  /**
   * The probe behind `/settings/backends`. Default: one throwaway
   * `initialize` against the engine's launch line, which spawns a real
   * agent — tests inject a fake.
   */
  probeEngine?: EngineProbeFn;
}

const defaultProbe: EngineProbeFn = (profile, options) =>
  probeEngine(profile, { force: options.force });

/**
 * The dynamic-workflow route family (ADR-0029), by normalized path. One
 * predicate for this router and for the hub, which answers the family for a
 * non-ZCode engine's instance itself (those bridges mount no workflow routes).
 */
export function isWorkflowSettingsPath(path: string): boolean {
  return (
    path === "/settings/workflows" ||
    path === "/settings/workflow-gate" ||
    path === "/settings/workflow-create-prompt" ||
    path === "/settings/workflow-runs" ||
    path.startsWith("/settings/workflows/") ||
    path.startsWith("/settings/workflow-runs/")
  );
}

/**
 * Build the settings router.
 *
 * `server` is the bridge to operate on. It is only needed by
 * `/settings/backend/restart`, which has a backend to restart; the hub's
 * machine-level mount passes none and answers 501 on that route. Passing it
 * through the closure (rather than a module singleton) keeps two bridges in one
 * process — a test, or a future multi-workspace mode — from disturbing each
 * other's backend.
 *
 * Routes are matched on `url.pathname` after an optional `/api` prefix is
 * stripped, so one factory serves `/settings/…` on the loopback server and
 * `/api/settings/…` on the hub.
 */
export function createSettingsHandler(
  server?: ZcodeAcpServer,
  options: SettingsHandlerOptions = {},
): (req: IncomingMessage, res: ServerResponse) => void {
  const probe = options.probeEngine ?? defaultProbe;
  return (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = url.pathname.replace(/^\/api/u, "").replace(/\/+$/u, "") || "/";
    void route(req, res, url, path, server ?? null, probe).catch((error) => {
      // A rejected path segment is the client's fault, not the server's — say
      // so with a 400 instead of logging a warn and answering 500.
      if (error instanceof BadRequest) {
        if (!res.writableEnded) sendError(res, 400, error.message);
        return;
      }
      warn(
        `settings: unhandled route error: ${error instanceof Error ? error.message : String(error)}`,
      );
      if (!res.writableEnded) sendError(res, 500, "internal error");
    });
  };
}

async function route(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  path: string,
  server: ZcodeAcpServer | null,
  probe: EngineProbeFn,
): Promise<void> {
  const method = req.method ?? "GET";

  // Capability gates (ADR-0023): a backend kind without a surface gets 404 —
  // the route does not exist for it. The machine-level mount (no server)
  // proxies per-instance bridges, which enforce their own kind's table.
  const caps = backendCapabilities(server?.backendKind ?? "zcode");
  const workflowRoute = isWorkflowSettingsPath(path);
  if (workflowRoute && !caps.workflowRoutes) return sendError(res, 404, "not found");
  if (path === "/settings/backend/restart" && !caps.backendRestart) {
    return sendError(res, 404, "not found");
  }
  if (!workflowRoute && path !== "/settings/backend/restart" && !caps.settings) {
    return sendError(res, 404, "not found");
  }

  // ---- reads ----
  if (method === "GET") {
    if (path === "/settings/all") return void (await handleAll(res, server));
    if (path === "/settings/models") return void (await handleModels(res));
    if (path === "/settings/default-model") return void (await handleDefaultModel(res));
    if (path === "/settings/default-thought-level") {
      return void (await handleDefaultThoughtLevel(res));
    }
    if (path === "/settings/skills") return void (await handleSkills(res));
    if (path.startsWith("/settings/skills/")) {
      // Skills parity: row → detail. The segment is the percent-encoded
      // absolute SKILL.md path (slashes ride inside one segment() call).
      const skillPath = segment(path.slice("/settings/skills/".length));
      return void (await handleSkillDetail(res, skillPath));
    }
    if (path === "/settings/mcp") return void (await handleMcp(res));
    if (path === "/settings/mcp-status") return void (await handleMcpStatus(res, server));
    if (path === "/settings/hooks") return void (await handleHooks(res));
    if (path === "/settings/agents") return void (await handleAgents(res));
    if (path === "/settings/backups") return void (await handleBackups(res));
    if (path === "/settings/usage") return void (await handleUsage(res, url));
    if (path === "/settings/usage-platform") return void (await handleUsagePlatform(res, url));
    if (path === "/settings/quota") return void (await handleQuota(res));
    if (path === "/settings/reset-cards") return void (await handleResetCards(res, url));
    if (path === "/settings/pending-restart") return void (await handlePendingRestart(res, server));
    if (path === "/settings/app-update") return void (await handleAppUpdate(res, url));
    // ---- dynamic-workflow management (per-instance; see the section comment
    // below the write block) ----
    if (path === "/settings/workflows") return void (await handleWorkflowList(res, server, url));
    if (path === "/settings/workflows/runs")
      return void (await handleWorkflowRuns(res, server, url));
    if (path === "/settings/workflow-create-prompt") {
      return void (await handleWorkflowCreatePrompt(res, server, url));
    }
    if (path === "/settings/workflow-runs") {
      return void (await handleConversationRuns(res, server, url));
    }
    if (path.startsWith("/settings/workflows/")) {
      const parts = path.slice("/settings/workflows/".length).split("/").map(segment);
      if (parts.length === 2)
        return void (await handleWorkflowGet(res, server, parts[0]!, parts[1]!));
    }
    if (path.startsWith("/settings/workflow-runs/")) {
      const parts = path.slice("/settings/workflow-runs/".length).split("/").map(segment);
      // [runId, kind, …] — events | artifacts | artifacts/{id}/data |
      // artifacts/{id}/read | workspace | nodes/{siteId}/{ordinal}
      if (parts.length === 2 && parts[1] === "events") {
        return void (await handleRunEvents(res, server, url, parts[0]!));
      }
      if (parts.length === 2 && parts[1] === "artifacts") {
        return void (await handleRunArtifacts(res, server, url, parts[0]!));
      }
      if (parts.length === 4 && parts[1] === "artifacts" && parts[3] === "data") {
        return void (await handleRunArtifactData(res, server, url, parts[0]!, parts[2]!));
      }
      if (parts.length === 4 && parts[1] === "artifacts" && parts[3] === "read") {
        return void (await handleRunArtifactRead(res, server, url, parts[0]!, parts[2]!));
      }
      if (parts.length === 2 && parts[1] === "workspace") {
        return void (await handleRunWorkspace(res, server, url, parts[0]!));
      }
      if (parts.length === 4 && parts[1] === "nodes") {
        return void (await handleRunNodeResult(res, server, url, parts[0]!, parts[2]!, parts[3]!));
      }
    }
    // ---- engines (ADR-0040) ----
    if (path === "/settings/backends") return void (await handleBackends(res, probe, false));
    if (path === "/settings/backends/custom") return void (await handleCustomEngines(res));
    return sendError(res, 404, "not found");
  }

  // ---- writes ----
  if (method === "PUT" || method === "POST" || method === "DELETE") {
    // A body that cannot be parsed is the CLIENT's fault — 400, not the 500
    // the outer catch would produce. Everything downstream goes through
    // `guard`, which maps module errors to their own status.
    let body: Record<string, unknown> = {};
    if (method !== "DELETE") {
      try {
        body = await readBody(req);
      } catch (error) {
        sendError(res, 400, error instanceof Error ? error.message : String(error));
        return;
      }
    }

    if (method === "PUT" && path === "/settings/workflow-gate") {
      return void (await handleWorkflowGateSet(res, server, body));
    }
    if (method === "PUT" && path.startsWith("/settings/providers/")) {
      const id = segment(path.slice("/settings/providers/".length));
      return void (await handleUpdateProvider(res, id, body));
    }
    // Provider create/delete/reorder ride exact-match POSTs/DELETE — the
    // PUT prefix branch above keeps the edit route, and reorder must be
    // matched before a hypothetical /settings/providers/{id} POST could
    // swallow it.
    if (method === "POST" && path === "/settings/providers/reorder") {
      return void (await handleReorderProviders(res, body));
    }
    if (method === "POST" && path === "/settings/providers") {
      return void (await handleCreateProvider(res, body));
    }
    if (method === "DELETE" && path.startsWith("/settings/providers/")) {
      const id = segment(path.slice("/settings/providers/".length));
      return void (await handleDeleteProvider(res, id));
    }
    if (method === "POST" && path === "/settings/models") {
      return void (await handleUpsertModel(res, body));
    }
    if (method === "POST" && path === "/settings/models/test") {
      return void (await handleModelTest(res, body));
    }
    if (method === "PUT" && path === "/settings/default-model") {
      return void (await handleDefaultModelSet(res, body));
    }
    if (method === "PUT" && path === "/settings/default-thought-level") {
      return void (await handleDefaultThoughtLevelSet(res, body));
    }
    if (method === "DELETE" && path.startsWith("/settings/models/")) {
      const rest = path.slice("/settings/models/".length);
      const sep = rest.indexOf("/");
      if (sep <= 0) return sendError(res, 400, "expected /settings/models/{providerId}/{modelId}");
      const providerId = segment(rest.slice(0, sep));
      const modelId = segment(rest.slice(sep + 1));
      return void (await handleRemoveModel(res, providerId, modelId));
    }
    if (method === "POST" && path === "/settings/skills/enable") {
      return void (await handleSkillEnable(res, body));
    }
    if (method === "POST" && path === "/settings/skills/copy-to-user") {
      return void (await handleSkillCopy(res, body));
    }
    if (method === "DELETE" && path.startsWith("/settings/skills/")) {
      const skillPath = segment(path.slice("/settings/skills/".length));
      return void (await handleSkillDelete(res, skillPath));
    }
    if (method === "PUT" && path.startsWith("/settings/mcp/")) {
      const name = segment(path.slice("/settings/mcp/".length));
      return void (await handleMcpUpsert(res, name, body));
    }
    if (method === "DELETE" && path.startsWith("/settings/mcp/")) {
      const name = segment(path.slice("/settings/mcp/".length));
      return void (await guard(res, async () => {
        await removeMcpServer(name);
        return { ok: true as const, effect: "needs-restart" as Effect };
      }));
    }
    if (method === "POST" && path === "/settings/mcp/enable") {
      return void (await handleMcpEnable(res, body));
    }
    if (method === "PUT" && path.startsWith("/settings/hooks/")) {
      return void (await handleHookUpdate(res, path.slice("/settings/hooks/".length), body));
    }
    if (method === "POST" && path === "/settings/hooks/enabled") {
      const enabled = bool(body, "enabled");
      if (enabled === undefined) return sendError(res, 400, "enabled (boolean) is required");
      return void (await guard(res, async () => {
        await setHooksEnabled(enabled);
        return { ok: true as const, effect: "needs-restart" as Effect };
      }));
    }
    if (method === "POST" && path.startsWith("/settings/hooks/") && path.endsWith("/remove")) {
      const event = segment(path.slice("/settings/hooks/".length, -"/remove".length));
      return void (await handleHookRemove(res, event, body));
    }
    if (method === "POST" && path.startsWith("/settings/hooks/")) {
      const event = segment(path.slice("/settings/hooks/".length));
      return void (await handleHookAdd(res, event, body));
    }
    if (
      (method === "POST" || method === "PUT") &&
      path.startsWith("/settings/agents/") &&
      path.endsWith("/enable")
    ) {
      const name = segment(path.slice("/settings/agents/".length, -"/enable".length));
      return void (await handleAgentEnable(res, name, body));
    }
    if (method === "PUT" && path.startsWith("/settings/agents/")) {
      const name = segment(path.slice("/settings/agents/".length));
      return void (await handleAgentUpsert(res, name, body));
    }
    if (method === "DELETE" && path.startsWith("/settings/agents/")) {
      const name = segment(path.slice("/settings/agents/".length));
      return void (await guard(res, async () => {
        await deleteAgent(name);
        return { ok: true as const, effect: "needs-restart" as Effect };
      }));
    }
    if (method === "POST" && path === "/settings/backups/restore") {
      return void (await handleBackupRestore(res, body));
    }
    if (method === "POST" && path === "/settings/reset-cards/use") {
      return void (await handleResetUse(res, body));
    }
    if (method === "POST" && path === "/settings/reset-cards/opportunity") {
      return void (await handleResetOpportunity(res, body));
    }
    if (method === "POST" && path === "/settings/reset-cards/history-read") {
      return void (await handleResetHistoryRead(res, body));
    }
    if (method === "POST" && path === "/settings/backend/restart") {
      return void (await handleBackendRestart(res, server));
    }
    if (method === "POST" && path === "/settings/app-update/install") {
      return void (await handleAppUpdateInstall(res, body));
    }
    // ---- dynamic-workflow management (writes) ----
    if (method === "PUT" && path.startsWith("/settings/workflows/") && path.endsWith("/meta")) {
      const rest = path.slice("/settings/workflows/".length, -"/meta".length);
      const parts = rest.split("/").map(segment);
      if (parts.length !== 2) {
        return sendError(res, 400, "expected /settings/workflows/{scope}/{name}/meta");
      }
      return void (await handleWorkflowMeta(res, server, parts[0]!, parts[1]!, body));
    }
    if (method === "DELETE" && path.startsWith("/settings/workflows/")) {
      const parts = path.slice("/settings/workflows/".length).split("/").map(segment);
      if (parts.length !== 2) {
        return sendError(res, 400, "expected /settings/workflows/{scope}/{name}");
      }
      return void (await handleWorkflowDelete(res, server, parts[0]!, parts[1]!));
    }
    if (method === "POST" && path.startsWith("/settings/workflows/") && path.endsWith("/move")) {
      const rest = path.slice("/settings/workflows/".length, -"/move".length);
      const parts = rest.split("/").map(segment);
      if (parts.length !== 2) {
        return sendError(res, 400, "expected /settings/workflows/{scope}/{name}/move");
      }
      return void (await handleWorkflowMove(res, server, parts[0]!, parts[1]!));
    }
    if (method === "POST" && path.startsWith("/settings/workflows/") && path.endsWith("/start")) {
      const rest = path.slice("/settings/workflows/".length, -"/start".length);
      const parts = rest.split("/").map(segment);
      if (parts.length !== 2) {
        return sendError(res, 400, "expected /settings/workflows/{scope}/{name}/start");
      }
      return void (await handleWorkflowStart(res, server, parts[0]!, parts[1]!, body));
    }
    if (
      method === "POST" &&
      path.startsWith("/settings/workflow-runs/") &&
      path.endsWith("/resume")
    ) {
      const runId = segment(path.slice("/settings/workflow-runs/".length, -"/resume".length));
      if (!runId || runId.includes("/")) {
        return sendError(res, 400, "expected /settings/workflow-runs/{runId}/resume");
      }
      return void (await handleWorkflowResume(res, server, runId, body));
    }
    if (
      method === "POST" &&
      path.startsWith("/settings/workflow-runs/") &&
      path.endsWith("/stop")
    ) {
      const runId = segment(path.slice("/settings/workflow-runs/".length, -"/stop".length));
      if (!runId || runId.includes("/")) {
        return sendError(res, 400, "expected /settings/workflow-runs/{runId}/stop");
      }
      return void (await handleWorkflowStop(res, server, runId, body));
    }
    // Literal segment FIRST — it would otherwise parse as `{runId}` below.
    if (method === "POST" && path === "/settings/workflow-runs/dismiss-finished") {
      return void (await handleWorkflowDismissFinished(res, server, body));
    }
    if (method === "POST" && path === "/settings/workflow-runs/dismiss-batch") {
      return void (await handleWorkflowDismissBatch(res, server, body));
    }
    if (
      method === "POST" &&
      path.startsWith("/settings/workflow-runs/") &&
      path.endsWith("/dismiss")
    ) {
      const runId = segment(path.slice("/settings/workflow-runs/".length, -"/dismiss".length));
      if (!runId || runId.includes("/")) {
        return sendError(res, 400, "expected /settings/workflow-runs/{runId}/dismiss");
      }
      return void (await handleWorkflowDismiss(res, server, runId));
    }
    if (
      method === "POST" &&
      path.startsWith("/settings/workflow-runs/") &&
      path.endsWith("/settings")
    ) {
      const runId = segment(path.slice("/settings/workflow-runs/".length, -"/settings".length));
      if (!runId || runId.includes("/")) {
        return sendError(res, 400, "expected /settings/workflow-runs/{runId}/settings");
      }
      return void (await handleRunSettingsAmend(res, server, runId, body, url));
    }
    // ---- engines (ADR-0040) ----
    if (method === "POST" && path === "/settings/backends/refresh") {
      return void (await handleBackends(res, probe, true));
    }
    if (method === "POST" && path === "/settings/backends/custom") {
      return void (await handleCustomEngineCreate(res, body));
    }
    if (method === "DELETE" && path.startsWith("/settings/backends/custom/")) {
      const id = segment(path.slice("/settings/backends/custom/".length));
      return void (await handleCustomEngineDelete(res, id));
    }
    return sendError(res, 404, "not found");
  }

  sendError(res, 405, "method not allowed");
}

/**
 * Run a write and translate its failure into a status code.
 *
 * A `needs-restart` effect also arms the pending flag, which is what
 * `GET /settings/pending-restart` reports and what the backend restart clears.
 */
async function guard(res: ServerResponse, fn: () => Promise<OkBody>): Promise<void> {
  try {
    const body = await fn();
    if (body.effect === "needs-restart") pendingRestartWrites += 1;
    sendJson(res, 200, body);
  } catch (error) {
    sendError(res, statusFor(error), error instanceof Error ? error.message : String(error));
  }
}

/**
 * How many `needs-restart` writes this process has recorded since the last
 * backend restart. Process-scoped on purpose: it answers "does THIS bridge need
 * a restart", and a restart of one bridge says nothing about another's.
 */
let pendingRestartWrites = 0;

/** Test seam: drop the counter so a suite starts from a known state. */
export function resetPendingRestartForTest(): void {
  pendingRestartWrites = 0;
}

async function handlePendingRestart(
  res: ServerResponse,
  server: ZcodeAcpServer | null,
): Promise<void> {
  // Only a mount with a backend can answer this honestly. The hub is a SEPARATE
  // process from any bridge, so its copy of the counter is never cleared by a
  // bridge's restart: it would report "restart needed" forever, with no request
  // the client could make to satisfy it. Point at the per-instance spelling
  // instead, which relays to the bridge that actually served the write.
  if (!server) {
    sendError(
      res,
      409,
      "pending-restart is per-bridge — use /api/instances/{id}/settings/pending-restart",
    );
    return;
  }
  await guard(res, async () => ({
    ok: true as const,
    pendingRestart: pendingRestartWrites > 0,
    writes: pendingRestartWrites,
  }));
}

// ---------- engines (ADR-0040) ----------

/**
 * Every engine of the live config with its probe verdict. `force` is the
 * refresh: the cached verdicts are dropped first, so each engine is asked
 * again. An engine that fails its probe never fails the list — its row
 * carries the failure.
 */
async function handleBackends(
  res: ServerResponse,
  probe: EngineProbeFn,
  force: boolean,
): Promise<void> {
  if (force) clearEngineProbeCache();
  const registry = loadEngineRegistry();
  const engines = await Promise.all(
    [...registry.profiles.values()].map((profile) => probe(profile, { force })),
  );
  await guard(res, async () => ({
    ok: true as const,
    engines,
    rejected: [...registry.rejected],
  }));
}

/** The user-declared engines exactly as the config file holds them. */
async function handleCustomEngines(res: ServerResponse): Promise<void> {
  await guard(res, async () => ({ ok: true as const, custom: listCustomEngines() }));
}

async function handleCustomEngineCreate(
  res: ServerResponse,
  body: Record<string, unknown>,
): Promise<void> {
  await guard(res, async () => ({
    ok: true as const,
    // The registry reads the file live: the engine is routable at once.
    effect: "immediate" as Effect,
    custom: await createCustomEngine(body),
  }));
}

async function handleCustomEngineDelete(res: ServerResponse, id: string): Promise<void> {
  if (!(await deleteCustomEngine(id))) {
    sendError(res, 404, `unknown custom engine "${id}"`);
    return;
  }
  await guard(res, async () => ({ ok: true as const, effect: "immediate" as Effect }));
}

// ---------- reads ----------

async function handleAll(res: ServerResponse, server: ZcodeAcpServer | null): Promise<void> {
  // Local config files are the environment: a failure here means the machine's
  // ZCode install is broken, so the whole request fails rather than returning a
  // half-populated screen.
  let models: unknown;
  let skills: unknown;
  let mcp: unknown;
  let hooks: unknown;
  let agents: unknown;
  try {
    [models, skills, mcp, hooks, agents] = await Promise.all([
      handleModelsPayload(),
      listSkills(),
      readMcpView(),
      readHooks(),
      listAgents(),
    ]);
  } catch (error) {
    sendError(res, 500, error instanceof Error ? error.message : String(error));
    return;
  }
  // The two optional sections degrade independently: no local agent database and
  // no decryptable credential store are normal states on a machine that never
  // ran an agent or never linked a coding plan, and a first-screen render must
  // not fail because one of them is unavailable.
  const usage = await readUsageStats("7d").catch(() => ({
    available: false as const,
    range: "7d" as const,
    summary: { totalTokens: 0, requestCount: 0, models: 0 },
    models: [],
    daily: [],
  }));
  // Reset cards are NOT fetched here: `readResetStatus` needs a providerId and
  // makes a network call per provider, which a first-screen snapshot must not
  // do. The client gets eligibility only, and calls
  // `GET /settings/reset-cards?providerId=…` for the cards themselves.
  const resetCards = await resetCardEligibility();
  // Workflow gate: an independent degrade like usage — the machine-level mount
  // has no backend (and so no gate) and reports `{available:false}`; a mount
  // with a bridge reports the pinned verdict for its current backend.
  const workflow = server ? await readWorkflowGateBlock(server) : { available: false as const };
  sendJson(res, 200, { ok: true, models, skills, mcp, hooks, agents, usage, resetCards, workflow });
}

/**
 * The gate verdict for `/settings/all`, folded to the disabled default on any
 * failure. A bridge whose backend was never spawned (App-only flow) gets one
 * here: ensureBackend starts the gate fetch, so the snapshot reports the real
 * verdict instead of a false disabled.
 */
async function readWorkflowGateBlock(server: ZcodeAcpServer): Promise<{
  enabled: boolean;
  mode: string;
  source: string;
  override?: "disabled" | "onDemand" | "alwaysOn";
}> {
  try {
    // Local override first: it answers WITHOUT a backend (a cold App-only
    // bridge must not boot one just to report its own switch), and the
    // `override` field tells the App which toggle position produced this.
    const override = workflowOverrideNow();
    if (override) {
      return {
        enabled: override.enabled,
        mode: override.mode,
        source: override.source,
        override: override.mode,
      };
    }
    if (!server.backendWorkflowGate) {
      await server.ensureBackend().catch((): undefined => undefined);
    }
    const gate = server.backendWorkflowGate ? await server.backendWorkflowGate : null;
    return gate ?? { enabled: false, mode: "unknown", source: "default" };
  } catch {
    return { enabled: false, mode: "unknown", source: "default" };
  }
}

/**
 * PUT /settings/workflow-gate — the App settings toggle's write half (per
 * instance mount only; the machine-level hub answers 409 via workflowGuard):
 * persist `workflow.mode` in the user config ("auto" = delete the key, follow
 * the remote verdict) and answer the effective verdict the NEXT gate read
 * sees. The config is machine-level — every bridge instance on the machine
 * picks the flip up live on its next gate consumption.
 */
async function handleWorkflowGateSet(
  res: ServerResponse,
  server: ZcodeAcpServer | null,
  body: Record<string, unknown>,
): Promise<void> {
  if (!server) {
    // Machine-level mount: the config write itself is machine-level, but the
    // response folds the bridge's pinned remote verdict — point the client at
    // the per-instance spelling instead of the generic workflows hint.
    sendError(
      res,
      409,
      "workflow-gate set is per-bridge — use /api/instances/{id}/settings/workflow-gate",
    );
    return;
  }
  await workflowGuard(res, server, async (srv) => {
    const raw = body["mode"];
    const mode = typeof raw === "string" ? raw.trim() : "";
    if (!WORKFLOW_GATE_SETTINGS.includes(mode as WorkflowGateModeSetting)) {
      throw new WorkflowApiError(
        400,
        "invalid_mode",
        "mode must be one of: auto, disabled, onDemand, alwaysOn",
      );
    }
    try {
      await setWorkflowGateMode(mode as WorkflowGateModeSetting);
    } catch (e) {
      throw new WorkflowApiError(
        500,
        "config_write_failed",
        `workflow-gate config write failed: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
    return { ok: true as const, gate: await readWorkflowGateBlock(srv) };
  });
}

/**
 * Which providers could spend a reset card, and whether the machine has a
 * decryptable credential store to try with.
 *
 * Deliberately offline and cheap: eligibility is a provider-id shape check, and
 * credential presence is the decrypt step. A provider listed here with
 * `credentials: false` means the section should render disabled rather than
 * error, because the store is encrypted per machine and its absence is normal.
 *
 * Only `credentials_unavailable` (the store is missing or unreadable) counts as
 * "no credentials" — a store that decrypts but lacks a sign-in is a problem the
 * status call reports with the cue to act on (`SignInRequiredError`), so the
 * snapshot says `credentials: true` and lets that call answer. `reason` stays
 * a code a client can match: a sign-in error's message is prose for the user.
 *
 * Exported for the settings tests.
 */
export async function resetCardEligibility(): Promise<{
  providers: string[];
  credentials: boolean;
  reason?: string;
}> {
  const providers = codingPlanProviderIds();
  try {
    await resolveResetAuthorization(providers[0]!);
    return { providers, credentials: true };
  } catch (error) {
    const reason = error instanceof SignInRequiredError ? error.code : messageOf(error);
    return { providers, credentials: reason !== "credentials_unavailable", reason };
  }
}

/**
 * The provider id as the clients' join key (TS `matchProviderId`, Rust
 * `match_provider_id`): coding-plan ids fold to the legacy `builtin:` spelling
 * and everything else compares verbatim. `modelRules` must be shaped against
 * THIS fold — the bridge's own `configProviderIdFor` also folds team and
 * start-plan ids, which the clients compare as they are, so a rule it calls
 * "found" can be one the join never reaches.
 */
function clientProviderKey(providerId: string | undefined): string {
  const m = /^account:([a-z0-9]+)-(?:(?:individual|team|start)-)?coding-plan$/.exec(
    providerId ?? "",
  );
  return m ? `builtin:${m[1]}-coding-plan` : (providerId ?? "");
}

/**
 * The models payload of `GET /settings/all` and `GET /settings/models`.
 *
 * `modelRules` is what the clients join `available` against for a model's
 * context window (`ruleFor`: the FIRST rule whose provider id folds equal and
 * whose model id matches). The stored rules alone leave gaps — a coding-plan
 * model arrives only through the provider table and has no rule, and the
 * desktop writes coding-plan rules without a window — so every selectable
 * model is made to resolve here, with no client change:
 *
 *   - a stored rule that states no window is filled in with the context-window
 *     ladder's answer (an explicit window is never replaced);
 *   - a selectable model with no rule the join can reach gets a row appended
 *     AFTER the stored ones, so a stored rule still wins the prefill for the
 *     models that have one.
 *
 * Appended rows are display-only: they carry the window alone (no reasoning
 * levels), spell the provider exactly as `available` does, and are never
 * written back — the write routes read `provider_config.json`, not this
 * payload. A model the user switched off is not in `available`, so nothing
 * here can resurrect it.
 */
async function handleModelsPayload(): Promise<unknown> {
  const available = loadAllModels();
  const personal = await readProviderConfig();
  const rules = personal.config.providerConfigRules.providerRules;
  const stored = [
    ...personal.config.modelConfigRules.providerModelRules,
    ...personal.config.modelConfigRules.manualProviderModelRules,
  ];
  const joinKey = (providerId: string | undefined, modelId: string | undefined): string =>
    `${clientProviderKey(providerId)}\0${modelId}`;
  const joinable = new Set(stored.map((rule) => joinKey(rule.providerId, rule.modelId)));
  const modelRules: Array<{
    providerId: string;
    modelId: string;
    enabled: boolean;
    contextWindow?: number;
    reasoningLevels?: string[];
  }> = stored.map((rule) => ({
    providerId: rule.providerId,
    modelId: rule.modelId,
    enabled: rule.config.enabled !== false,
    contextWindow:
      rule.config.properties?.contextWindow ??
      (modelContextWindow(rule.providerId, rule.modelId) || undefined),
    reasoningLevels: rule.config.optionSpecs?.reasoningLevel?.values,
  }));
  for (const model of available) {
    if (!model.modelId || joinable.has(joinKey(model.providerId, model.modelId))) continue;
    const contextWindow = modelContextWindow(model.providerId, model.modelId);
    if (!contextWindow) continue;
    joinable.add(joinKey(model.providerId, model.modelId));
    modelRules.push({
      providerId: model.providerId,
      modelId: model.modelId,
      enabled: true,
      contextWindow,
    });
  }
  return {
    available,
    // The display order the settings surfaces sort by (absent = file rule
    // order; the reorder write keeps it total).
    providerOrder: personal.config.providerOrder ?? [],
    providers: rules.map((rule) => ({
      providerId: rule.providerId,
      providerName: rule.providerName,
      enabled: rule.enabled !== false,
      modelIds: rule.config?.personalModelIds ?? [],
      baseUrl: rule.config?.api?.baseUrl,
      apiType: rule.config?.api?.type,
      // Presence only. The key never leaves the machine it was written on:
      // the settings payload crosses a WebSocket, may be logged by a proxy,
      // and the client has no use for the secret — it only needs to know
      // whether the field is already populated.
      hasApiKey: Boolean(rule.config?.access?.apiKey),
      // Whether this provider can be edited at all (see updateProvider).
      editable: true,
    })),
    modelRules,
  };
}

async function handleModels(res: ServerResponse): Promise<void> {
  await guard(res, async () => ({ ok: true as const, models: await handleModelsPayload() }));
}

/** GET /settings/default-model — the manual choice and what it resolves to right now. */
async function handleDefaultModel(res: ServerResponse): Promise<void> {
  await guard(res, async () => ({ ok: true as const, ...defaultModelSetting() }));
}

/**
 * PUT /settings/default-model `{defaultModel: string | null}` — store (null:
 * clear) the manual default in the user config and answer the same payload as
 * the GET. The value is stored as written; one naming a model that is switched
 * off or unknown is reported with `source: "auto"` instead of being forced.
 */
async function handleDefaultModelSet(
  res: ServerResponse,
  body: Record<string, unknown>,
): Promise<void> {
  await guard(res, async () => {
    const raw = body["defaultModel"];
    if (raw !== null && !(typeof raw === "string" && raw.trim())) {
      throw new Error("defaultModel must be a model reference string or null");
    }
    await setDefaultModel(typeof raw === "string" ? raw.trim() : null);
    return { ok: true as const, ...defaultModelSetting() };
  });
}

/** GET /settings/default-thought-level — the manual choice and what a new session starts on. */
async function handleDefaultThoughtLevel(res: ServerResponse): Promise<void> {
  await guard(res, async () => ({ ok: true as const, ...defaultThoughtLevelSetting() }));
}

/**
 * PUT /settings/default-thought-level `{defaultThoughtLevel: string | null}` —
 * store (null: clear) the manual default in the user config and answer the
 * same payload as the GET. The value is stored as written; one the default
 * model does not offer is reported with `source: "model"` instead of being
 * forced.
 */
async function handleDefaultThoughtLevelSet(
  res: ServerResponse,
  body: Record<string, unknown>,
): Promise<void> {
  await guard(res, async () => {
    const raw = body["defaultThoughtLevel"];
    if (raw !== null && !(typeof raw === "string" && raw.trim())) {
      throw new Error("defaultThoughtLevel must be a thought level string or null");
    }
    await setDefaultThoughtLevel(typeof raw === "string" ? raw.trim() : null);
    return { ok: true as const, ...defaultThoughtLevelSetting() };
  });
}

async function handleSkills(res: ServerResponse): Promise<void> {
  await guard(res, async () => ({ ok: true as const, skills: await listSkills() }));
}

async function readMcpView(): Promise<unknown> {
  const doc = await readCliConfig();
  const servers = doc.mcp?.servers ?? {};
  return {
    servers: Object.entries(servers).map(([name, config]) => ({
      name,
      type: config.type ?? "stdio",
      command: config.command,
      args: config.args,
      url: config.url,
      env: config.env,
      headers: config.headers,
      enabled: config.enabled !== false,
    })),
  };
}

async function handleMcp(res: ServerResponse): Promise<void> {
  await guard(res, async () => ({ ok: true as const, mcp: await readMcpView() }));
}

async function handleHooks(res: ServerResponse): Promise<void> {
  await guard(res, async () => {
    const hooks = await readHooks();
    return {
      ok: true as const,
      hooks,
      // Surface the gate explicitly: hooks are inert without it, and a client
      // that only shows the tree makes a working config look broken.
      enabled: hooks.enabled === true,
    };
  });
}

async function handleAgents(res: ServerResponse): Promise<void> {
  await guard(res, async () => ({
    ok: true as const,
    agents: await listAgents(),
    builtIn: [...BUILT_IN_AGENTS],
  }));
}

async function handleBackups(res: ServerResponse): Promise<void> {
  await guard(res, async () => {
    const [provider, cli] = await Promise.all([
      listBackups(zcodePersonalProviderPath()),
      listBackups(zcodeCliConfigPath()),
    ]);
    return { ok: true as const, backups: { providerConfig: provider, cliConfig: cli } };
  });
}

// ---------- writes ----------

async function handleUpdateProvider(
  res: ServerResponse,
  providerId: string,
  body: Record<string, unknown>,
): Promise<void> {
  const enabled = bool(body, "enabled");
  const providerName = str(body, "providerName");
  // Endpoint edits. Presence decides ("null" clears), so these read the raw
  // value rather than going through str(): `str` folds null into undefined
  // and would make clearing unreachable.
  const hasBaseUrl = "baseUrl" in body;
  const hasApiType = "apiType" in body;
  const hasApiKey = "apiKey" in body;
  const nullable = (key: string): string | null =>
    typeof body[key] === "string" ? (body[key] as string) : null;
  if (
    enabled === undefined &&
    providerName === undefined &&
    !hasBaseUrl &&
    !hasApiType &&
    !hasApiKey
  ) {
    sendError(
      res,
      400,
      "nothing to update — send enabled, providerName, baseUrl, apiType and/or apiKey",
    );
    return;
  }
  await guard(res, async () => {
    await updateProvider(providerId, {
      ...(enabled !== undefined ? { enabled } : {}),
      ...(providerName !== undefined ? { providerName } : {}),
      ...(hasBaseUrl ? { baseUrl: nullable("baseUrl") } : {}),
      ...(hasApiType ? { apiType: nullable("apiType") } : {}),
      ...(hasApiKey ? { apiKey: nullable("apiKey") } : {}),
    });
    return { ok: true as const, effect: "immediate" as Effect };
  });
}

/**
 * Settings parity: provider create. The id is DERIVED from the provider
 * name server-side (see createProvider) and returned — two clients racing
 * a hand-picked id would silently merge into one rule.
 */
async function handleCreateProvider(
  res: ServerResponse,
  body: Record<string, unknown>,
): Promise<void> {
  const providerName = str(body, "providerName");
  if (!providerName) {
    sendError(res, 400, "providerName is required");
    return;
  }
  const apiType = str(body, "apiType");
  const baseUrl = str(body, "baseUrl");
  const apiKey = str(body, "apiKey");
  await guard(res, async () => ({
    ok: true as const,
    providerId: await createProvider({
      providerName,
      ...(apiType !== undefined ? { apiType } : {}),
      ...(baseUrl !== undefined ? { baseUrl } : {}),
      ...(apiKey !== undefined ? { apiKey } : {}),
    }),
    effect: "immediate" as Effect,
  }));
}

/** Settings parity: provider delete — only rules this file declares. */
async function handleDeleteProvider(res: ServerResponse, providerId: string): Promise<void> {
  await guard(res, async () => {
    await deleteProvider(providerId);
    return { ok: true as const, effect: "immediate" as Effect };
  });
}

/**
 * Settings parity: provider reorder. The body names the desired order;
 * unknown ids are ignored and unmentioned ones keep their file order after
 * the mentioned ones (see reorderProviders).
 */
async function handleReorderProviders(
  res: ServerResponse,
  body: Record<string, unknown>,
): Promise<void> {
  const raw = body["providerIds"];
  if (!Array.isArray(raw) || raw.some((id) => typeof id !== "string")) {
    sendError(res, 400, "providerIds (array of strings) is required");
    return;
  }
  await guard(res, async () => {
    await reorderProviders(raw as string[]);
    return { ok: true as const, effect: "immediate" as Effect };
  });
}

/**
 * Probe one model with a minimal request (see settings/model-connectivity.ts).
 *
 * A failed probe is a NORMAL answer, not a 5xx: the UI renders the provider's
 * message inline next to the row. Only a malformed request (no ids) is a 400.
 */
async function handleModelTest(res: ServerResponse, body: Record<string, unknown>): Promise<void> {
  const providerId = str(body, "providerId");
  const modelId = str(body, "modelId");
  if (!providerId || !modelId) {
    sendError(res, 400, "providerId and modelId are required");
    return;
  }
  await guard(res, async () => ({
    ok: true as const,
    result: await testModelConnectivity(providerId, modelId),
  }));
}

async function handleUpsertModel(
  res: ServerResponse,
  body: Record<string, unknown>,
): Promise<void> {
  const providerId = str(body, "providerId");
  const modelId = str(body, "modelId");
  if (!providerId || !modelId) {
    sendError(res, 400, "providerId and modelId are required");
    return;
  }
  await guard(res, async () => {
    await upsertModel(providerId, modelId, {
      ...(bool(body, "enabled") !== undefined ? { enabled: bool(body, "enabled") } : {}),
      ...(num(body, "contextWindow") !== undefined
        ? { properties: { contextWindow: num(body, "contextWindow") } }
        : {}),
      ...(Array.isArray(body["reasoningLevels"])
        ? { optionSpecs: { reasoningLevel: { values: body["reasoningLevels"] as string[] } } }
        : {}),
    });
    return { ok: true as const, effect: "immediate" as Effect };
  });
}

async function handleRemoveModel(
  res: ServerResponse,
  providerId: string,
  modelId: string,
): Promise<void> {
  await guard(res, async () => {
    await removeModel(providerId, modelId);
    return { ok: true as const, effect: "immediate" as Effect };
  });
}

async function handleSkillEnable(
  res: ServerResponse,
  body: Record<string, unknown>,
): Promise<void> {
  const skillPath = str(body, "path");
  const enable = bool(body, "enable");
  if (!skillPath || enable === undefined) {
    sendError(res, 400, "path and enable are required");
    return;
  }
  await guard(res, async () => {
    await setSkillEnabledByPath(skillPath, enable);
    return { ok: true as const, effect: "immediate" as Effect };
  });
}

async function handleSkillCopy(res: ServerResponse, body: Record<string, unknown>): Promise<void> {
  const skillPath = str(body, "path");
  if (!skillPath) {
    sendError(res, 400, "path is required");
    return;
  }
  await guard(res, async () => {
    const target = await copySkillToUser(skillPath);
    return { ok: true as const, effect: "immediate" as Effect, path: target };
  });
}

async function handleSkillDelete(res: ServerResponse, skillPath: string): Promise<void> {
  await guard(res, async () => {
    await deleteSkill(skillPath);
    return { ok: true as const, effect: "immediate" as Effect };
  });
}

async function handleMcpUpsert(
  res: ServerResponse,
  name: string,
  body: Record<string, unknown>,
): Promise<void> {
  // Type-check the known fields before they land: a value the runtime rejects
  // (an `args` string where it wants an array) would take out every server on
  // the next start, not just this one.
  const verdict = validateMcpServer(name, body);
  if (verdict !== true) {
    sendError(res, 400, typeof verdict === "string" ? verdict : "invalid MCP server config");
    return;
  }
  await guard(res, async () => {
    await upsertMcpServer(name, body as never);
    return { ok: true as const, effect: "needs-restart" as Effect };
  });
}

async function handleMcpEnable(res: ServerResponse, body: Record<string, unknown>): Promise<void> {
  const name = str(body, "name");
  const enabled = bool(body, "enabled");
  if (!name || enabled === undefined) {
    sendError(res, 400, "name and enabled are required");
    return;
  }
  await guard(res, async () => {
    await setMcpServerEnabled(name, enabled);
    return { ok: true as const, effect: "needs-restart" as Effect };
  });
}

async function handleHookUpdate(
  res: ServerResponse,
  rest: string,
  body: Record<string, unknown>,
): Promise<void> {
  const parts = rest.split("/");
  if (parts.length !== 2) {
    sendError(res, 400, "expected /settings/hooks/{event}/{matcherIndex}");
    return;
  }
  const event = segment(parts[0]!) as HookEventName;
  const matcherIndex = Number(parts[1]);
  const hookIndex = num(body, "hookIndex");
  if (!Number.isInteger(matcherIndex) || hookIndex === undefined || !Number.isInteger(hookIndex)) {
    sendError(res, 400, "matcherIndex (path) and hookIndex (body) must be integers");
    return;
  }
  await guard(res, async () => {
    await updateHookEntry(event, matcherIndex, hookIndex, {
      ...(str(body, "command") !== undefined ? { command: str(body, "command") } : {}),
      ...(bool(body, "enabled") !== undefined ? { enabled: bool(body, "enabled") } : {}),
      ...(num(body, "timeoutMs") !== undefined ? { timeoutMs: num(body, "timeoutMs") } : {}),
      ...(num(body, "timeout") !== undefined ? { timeout: num(body, "timeout") } : {}),
    });
    return { ok: true as const, effect: "needs-restart" as Effect };
  });
}

/**
 * Settings parity: hooks create. The matcher STRING locates the group (no
 * index races — see addHookEntry); `hook` carries the entry itself.
 */
async function handleHookAdd(
  res: ServerResponse,
  event: string,
  body: Record<string, unknown>,
): Promise<void> {
  const rawHook = body["hook"];
  if (!rawHook || typeof rawHook !== "object" || Array.isArray(rawHook)) {
    sendError(res, 400, "hook (object) is required");
    return;
  }
  const hook = rawHook as Record<string, unknown>;
  const type = hook["type"];
  const command = hook["command"];
  if (type !== "command" && type !== "process") {
    sendError(res, 400, "hook.type must be 'command' or 'process'");
    return;
  }
  if (typeof command !== "string" || !command) {
    sendError(res, 400, "hook.command must be a non-empty string");
    return;
  }
  await guard(res, async () => {
    await addHookEntry(event as HookEventName, str(body, "matcher"), {
      type,
      command,
      ...(bool(hook, "enabled") !== undefined ? { enabled: bool(hook, "enabled") } : {}),
      ...(bool(hook, "async") !== undefined ? { async: bool(hook, "async") } : {}),
      ...(num(hook, "timeout") !== undefined ? { timeout: num(hook, "timeout") } : {}),
      ...(num(hook, "timeoutMs") !== undefined ? { timeoutMs: num(hook, "timeoutMs") } : {}),
      ...(str(hook, "statusMessage") !== undefined
        ? { statusMessage: str(hook, "statusMessage") }
        : {}),
      ...(Array.isArray(hook["args"]) && hook["args"].every((a) => typeof a === "string")
        ? { args: hook["args"] as string[] }
        : {}),
    });
    return { ok: true as const, effect: "needs-restart" as Effect };
  });
}

/**
 * Settings parity: hooks delete. The body's `command` is the FINGERPRINT of
 * the entry the client meant — a stale index whose entry changed is refused
 * instead of deleting the wrong hook (see removeHookEntry).
 */
async function handleHookRemove(
  res: ServerResponse,
  event: string,
  body: Record<string, unknown>,
): Promise<void> {
  const matcherIndex = num(body, "matcherIndex");
  const hookIndex = num(body, "hookIndex");
  const command = str(body, "command");
  if (matcherIndex === undefined || hookIndex === undefined || !command) {
    sendError(res, 400, "matcherIndex, hookIndex and command are required");
    return;
  }
  await guard(res, async () => {
    await removeHookEntry(event as HookEventName, matcherIndex, hookIndex, command);
    return { ok: true as const, effect: "needs-restart" as Effect };
  });
}

/** Settings parity: skill detail (row → detail view). */
async function handleSkillDetail(res: ServerResponse, skillPath: string): Promise<void> {
  await guard(res, async () => ({ ok: true as const, skill: await readSkillDetail(skillPath) }));
}

/**
 * Settings parity: per-server MCP health, from the same `mcp/list`
 * mode:"status" RPC the /mcp slash card uses. Per-instance only — the
 * backend belongs to a bridge (the machine-level mount has none), same
 * shape as pending-restart's 409 pointer.
 */
async function handleMcpStatus(res: ServerResponse, server: ZcodeAcpServer | null): Promise<void> {
  if (!server) {
    sendError(res, 409, "mcp-status is per-bridge — use /api/instances/{id}/settings/mcp-status");
    return;
  }
  const statuses = await fetchMcpHealth(server, server.projectCwd());
  // `available:false` is not an error: an older backend or a timeout means
  // "status unknown", and the client renders that instead of failing.
  sendJson(res, 200, { ok: true, available: statuses !== null, statuses: statuses ?? {} });
}

async function handleAgentUpsert(
  res: ServerResponse,
  name: string,
  body: Record<string, unknown>,
): Promise<void> {
  await guard(res, async () => {
    // A built-in agent has no file, so "PUT" on one means a model override.
    if (BUILT_IN_AGENTS.includes(name as (typeof BUILT_IN_AGENTS)[number])) {
      // Presence, not truthiness: `null` is the documented way to CLEAR an
      // override, and reading through str() would map it to `undefined` and
      // make the clear path unreachable.
      const hasProvider = "providerId" in body;
      const hasModel = "modelId" in body;
      const providerId = str(body, "providerId");
      const modelId = str(body, "modelId");
      const clearing = hasProvider && hasModel && providerId === undefined && modelId === undefined;
      if (!clearing && (providerId === undefined || modelId === undefined)) {
        throw new Error(
          "a built-in agent override needs providerId and modelId; send nulls to clear",
        );
      }
      if (clearing) {
        await setBuiltInAgentModel(name, undefined);
        return { ok: true as const, effect: "needs-restart" as Effect };
      }
      const reasoningLevel = str(body, "reasoningLevel");
      await setBuiltInAgentModel(name, {
        providerId: providerId!,
        modelId: modelId!,
        ...(reasoningLevel !== undefined ? { thoughtLevel: reasoningLevel } : {}),
      });
      return { ok: true as const, effect: "needs-restart" as Effect };
    }
    const description = str(body, "description");
    // Advanced fields: a key's PRESENCE decides whether it is written, because
    // `null` is the documented way to clear one ("inherit"). Reading through
    // str()/bool() would fold null into undefined and make clearing
    // unreachable.
    const advanced = agentAdvancedPatch(body);
    const promptPatch =
      "systemPrompt" in body ? { systemPrompt: nullableString(body, "systemPrompt") } : {};
    const patch = {
      ...(description !== undefined ? { description } : {}),
      ...(str(body, "color") !== undefined ? { color: str(body, "color") } : {}),
      ...("model" in body ? { model: (body["model"] as string | null) ?? null } : {}),
      ...("thoughtLevel" in body
        ? { thoughtLevel: (body["thoughtLevel"] as string | null) ?? null }
        : {}),
      ...promptPatch,
      ...advanced,
    };
    let agent;
    try {
      agent = await updateAgent(name, patch);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!/does not exist/u.test(message)) throw error;
      // Creating is the natural reading of a PUT on a missing agent.
      if (description === undefined) throw new Error("description is required to create an agent");
      agent = await createAgent({
        name,
        description,
        ...(str(body, "color") !== undefined ? { color: str(body, "color") } : {}),
        ...(typeof body["model"] === "string" ? { model: body["model"] } : {}),
        ...(typeof body["thoughtLevel"] === "string" ? { thoughtLevel: body["thoughtLevel"] } : {}),
        ...(typeof body["systemPrompt"] === "string" ? { systemPrompt: body["systemPrompt"] } : {}),
        ...(Array.isArray(body["tools"]) ? { tools: body["tools"] as string[] } : {}),
        ...(Array.isArray(body["disallowedTools"])
          ? { disallowedTools: body["disallowedTools"] as string[] }
          : {}),
        ...(Array.isArray(body["skills"]) ? { skills: body["skills"] as string[] } : {}),
        ...(typeof body["permissionMode"] === "string"
          ? { permissionMode: body["permissionMode"] }
          : {}),
        ...(typeof body["maxTurns"] === "number" ? { maxTurns: body["maxTurns"] } : {}),
        ...(typeof body["background"] === "boolean" ? { background: body["background"] } : {}),
        ...(typeof body["injectAgentsMd"] === "boolean"
          ? { injectAgentsMd: body["injectAgentsMd"] }
          : {}),
      });
    }
    return { ok: true as const, effect: "needs-restart" as Effect, agent };
  });
}

/** A string field where `null` is meaningful (clear) and absent is not. */
function nullableString(body: Record<string, unknown>, key: string): string | null {
  const value = body[key];
  return typeof value === "string" ? value : null;
}

/**
 * The advanced agent fields present in a request body.
 *
 * Presence-driven like the model/thoughtLevel pair: `null` clears (or, for the
 * lists, empties), an omitted key is left alone. Types are checked in the
 * config module, which is also the only caller — this function's job is to tell
 * "not sent" apart from "sent as null".
 */
function agentAdvancedPatch(body: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of ["tools", "disallowedTools", "skills"] as const) {
    if (!(key in body)) continue;
    const value = body[key];
    out[key] = value === null ? null : Array.isArray(value) ? value : undefined;
  }
  if ("permissionMode" in body) {
    const value = body["permissionMode"];
    out.permissionMode = value === null ? null : typeof value === "string" ? value : undefined;
  }
  if ("maxTurns" in body) {
    const value = body["maxTurns"];
    out.maxTurns = value === null ? null : typeof value === "number" ? value : undefined;
  }
  for (const key of ["background", "injectAgentsMd"] as const) {
    if (!(key in body)) continue;
    const value = body[key];
    out[key] = value === null ? null : typeof value === "boolean" ? value : undefined;
  }
  return out;
}

async function handleAgentEnable(
  res: ServerResponse,
  name: string,
  body: Record<string, unknown>,
): Promise<void> {
  const enable = bool(body, "enable");
  if (enable === undefined) {
    sendError(res, 400, "enable (boolean) is required");
    return;
  }
  await guard(res, async () => {
    await setAgentEnabled(name, enable);
    return { ok: true as const, effect: "needs-restart" as Effect };
  });
}

async function handleBackupRestore(
  res: ServerResponse,
  body: Record<string, unknown>,
): Promise<void> {
  const which = str(body, "file");
  const backupPath = str(body, "path");
  if (which !== "providerConfig" && which !== "cliConfig") {
    sendError(res, 400, "file must be 'providerConfig' or 'cliConfig'");
    return;
  }
  if (!backupPath) {
    sendError(res, 400, "path is required");
    return;
  }
  const target = which === "providerConfig" ? zcodePersonalProviderPath() : zcodeCliConfigPath();
  // The backup must be one of THIS file's backups — refusing an arbitrary path
  // keeps the restore endpoint from becoming a general file-write primitive.
  if (!backupPath.startsWith(`${target}.bak-`)) {
    sendError(res, 400, "path is not a backup of the requested file");
    return;
  }
  await guard(res, async () => {
    const doc = await readJsonDocument(backupPath);
    if (doc === null) throw new Error("backup is not a readable JSON object");
    await writeJsonAtomic(target, () => doc, { skipBackup: false });
    // The effect class follows the FILE, not the operation: provider_config is
    // absorbed by the backend's ~1s poll, while cli/config.json carries MCP
    // servers, hooks and plugin enablement, which the agent reads once at start.
    // Reporting `immediate` for a cli-config restore would leave the client
    // never prompting for the restart that change actually needs.
    const effect: Effect = which === "providerConfig" ? "immediate" : "needs-restart";
    return { ok: true as const, effect, restored: backupPath };
  });
}

// ---------- usage / quota / reset cards ----------

const USAGE_RANGES = new Set<UsageRange>(["7d", "30d", "all"]);

async function handleUsage(res: ServerResponse, url: URL): Promise<void> {
  const requested = url.searchParams.get("range") ?? "7d";
  if (!USAGE_RANGES.has(requested as UsageRange)) {
    sendError(res, 400, "range must be one of 7d, 30d, all");
    return;
  }
  await guard(res, async () => ({
    ok: true as const,
    usage: await readUsageStats(requested as UsageRange),
  }));
}

/**
 * Platform usage (the account-level monitor data behind the desktop app's
 * Coding Plan usage tab). The module owns its error states, so the handler is
 * a pure translation like handleQuota.
 */
async function handleUsagePlatform(res: ServerResponse, url: URL): Promise<void> {
  const requested = url.searchParams.get("range") ?? "7d";
  if (!isPlatformUsageRange(requested)) {
    sendError(res, 400, "range must be one of today, 7d, 30d");
    return;
  }
  await guard(res, async () => ({
    ok: true as const,
    platformUsage: await readPlatformUsage(requested as PlatformUsageRange),
  }));
}

async function handleQuota(res: ServerResponse): Promise<void> {
  // Quota is account-level and already has a full result model; it is passed
  // through so a settings screen and the CLI card render the same data.
  await guard(res, async () => ({ ok: true as const, quota: await queryQuota() }));
}

/**
 * Read the reset-card inventory.
 *
 * The `nonce` in the response is what `use` requires. It is generated here, per
 * read, so a client cannot spend a card from a screen it loaded an hour ago
 * without first refreshing.
 */
async function handleResetCards(res: ServerResponse, url: URL): Promise<void> {
  const providerId = url.searchParams.get("providerId") ?? "";
  if (!isCodingPlanProvider(providerId)) {
    sendError(res, 403, "reset cards require an account coding-plan provider id");
    return;
  }
  await guard(res, async () => {
    const resetCards = await readResetStatus(providerId);
    // Register the nonce so the matching `use` call can validate against it.
    rememberResetNonce(providerId, resetCards.nonce);
    return { ok: true as const, resetCards };
  });
}

/**
 * Spend one reset card.
 *
 * The nonce is checked against the one issued by the most recent status read
 * for this provider, and the idempotency key makes a retry safe. Both are
 * required: without the nonce a stale screen could burn a card, and without the
 * key a dropped response would let a retry burn a second one.
 *
 * The nonce is burned only AFTER the backend call settles, never before. The
 * backend burns the card itself keyed on the idempotency key, so a request that
 * reached the server and failed on the way back (timeout, dropped response,
 * credential hiccup) can be retried with the SAME nonce and the SAME key and
 * answer the same outcome. Burning it up front left the store holding a nonce
 * the server had already consumed: every retry answered 409 no matter how many
 * times the user tapped, and the only escape was finding the refresh control by
 * trial and error. A nonce that fails validation up front is still rejected
 * untouched — the burn happens only on a nonce this process actually accepted.
 */
async function handleResetUse(res: ServerResponse, body: Record<string, unknown>): Promise<void> {
  const providerId = str(body, "providerId");
  const resetType = str(body, "resetType");
  const nonce = str(body, "nonce");
  const idempotencyKey = str(body, "idempotencyKey");
  if (!providerId || !isCodingPlanProvider(providerId)) {
    sendError(res, 403, "reset cards require an account coding-plan provider id");
    return;
  }
  if (resetType !== "FIVE_HOUR" && resetType !== "WEEK") {
    sendError(res, 400, "resetType must be FIVE_HOUR or WEEK");
    return;
  }
  if (!nonce || !idempotencyKey) {
    sendError(res, 400, "nonce and idempotencyKey are required");
    return;
  }
  // Validate without burning: the burn happens once the outcome is known. A
  // spend already in flight for this provider rejects outright — without that
  // check the deferred burn reopens the double-spend window, because a second
  // gesture (a double tap, or a different client) reaches useResetCard with its
  // own idempotency key before the first one settles.
  if (!issuedNonces.get(providerId) || issuedNonces.get(providerId) !== nonce) {
    sendError(res, 409, "nonce is stale — refresh the reset card status and try again");
    return;
  }
  if (resetSpendsInFlight.has(providerId)) {
    sendError(res, 409, "a reset for this provider is already in progress");
    return;
  }
  resetSpendsInFlight.add(providerId);
  try {
    await guard(res, async () => {
      const result = await useResetCard(providerId, resetType as ResetType, idempotencyKey);
      // Burn only now: a retry that never reached the backend (a 400/500 thrown
      // above, or a response the client never saw) may reuse this nonce. Delete
      // only if it is still the nonce this request validated — a status read
      // that landed mid-spend minted a newer one, and that one is what the
      // client will send next.
      if (issuedNonces.get(providerId) === nonce) issuedNonces.delete(providerId);
      return { ok: true as const, ...result };
    });
  } finally {
    resetSpendsInFlight.delete(providerId);
  }
}

async function handleResetOpportunity(
  res: ServerResponse,
  body: Record<string, unknown>,
): Promise<void> {
  const providerId = str(body, "providerId");
  const idempotencyKey = str(body, "idempotencyKey");
  if (!providerId || !isCodingPlanProvider(providerId)) {
    sendError(res, 403, "reset cards require an account coding-plan provider id");
    return;
  }
  if (!idempotencyKey) {
    sendError(res, 400, "idempotencyKey is required");
    return;
  }
  await guard(res, async () => ({
    ok: true as const,
    opportunity: await requestResetOpportunity(providerId, idempotencyKey),
  }));
}

async function handleResetHistoryRead(
  res: ServerResponse,
  body: Record<string, unknown>,
): Promise<void> {
  const providerId = str(body, "providerId");
  if (!providerId || !isCodingPlanProvider(providerId)) {
    sendError(res, 403, "reset cards require an account coding-plan provider id");
    return;
  }
  await guard(res, async () => {
    await markResetHistoryRead(providerId);
    return { ok: true as const };
  });
}

/**
 * Nonces issued by the most recent status read, one per provider.
 *
 * In-memory and single-use: a restart clears them, which only costs the user a
 * refresh. There is deliberately no persistence — a nonce that survived a
 * restart would outlive the status it vouched for.
 *
 * The burn is DEFERRED to after the backend call settles (see `handleResetUse`)
 * so a retry after a mid-request failure is not locked out forever. That is
 * safe because the spend itself is idempotent server-side: the same
 * idempotency key answers the same outcome, so re-presenting a still-valid
 * nonce cannot burn a second card. A CONCURRENT gesture is the case the
 * deferred burn does not cover — that one is rejected by
 * `resetSpendsInFlight` before it can race the in-flight spend.
 */
const issuedNonces = new Map<string, string>();

/**
 * Providers with a spend in flight right now, one entry at a time per provider.
 *
 * The deferred burn is safe for a RETRY of the same gesture, whose second
 * request carries the same idempotency key and therefore cannot burn a second
 * card. It is NOT safe for a second, independent gesture (a double tap, or
 * another client that read the same status), which brings its own key — so
 * while a spend is running, every other use for that provider is refused
 * instead of racing it to the backend.
 */
const resetSpendsInFlight = new Set<string>();

/** Record the nonce a status read just issued. */
export function rememberResetNonce(providerId: string, nonce: string): void {
  issuedNonces.set(providerId, nonce);
}

/**
 * Restart the bridge's backend so a `needs-restart` write takes effect.
 *
 * The shape is copied from `applySandboxFlip()`: cancel in-flight turns, close
 * the subprocess, and let the next `ensureBackend()` respawn it. The response
 * reports how many conversations were interrupted so the client can warn
 * BEFORE the user commits to it.
 *
 * Only the loopback mount can do this — the hub proxies it per instance, so a
 * client must name the bridge it means to disturb. The hub's own
 * `/api/settings/*` mount has no backend to restart.
 */
async function handleBackendRestart(
  res: ServerResponse,
  server: ZcodeAcpServer | null,
): Promise<void> {
  if (!server) {
    sendError(res, 501, "this mount has no backend to restart");
    return;
  }
  const cancelled = server.pendingTurns.size;
  server.cancelAllPendingTurns();
  let closed = false;
  try {
    await server.backend?.close();
    closed = true;
  } catch (error) {
    warn(
      `settings: backend restart close failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  // The respawned backend reads MCP servers, hooks and subagent markdown at
  // startup, so everything this process was waiting on is now applied — but
  // only if the old subprocess actually went away. A close that failed while
  // the process survives would leave the needs-restart writes unapplied, so
  // the flag stays armed and the client is told to retry.
  if (closed) pendingRestartWrites = 0;
  sendJson(res, 200, { ok: true, cancelledTurns: cancelled, closed });
}

// ---------- dynamic-workflow management (plan §7, per-instance routes) ----------
//
// These routes proxy the backend's saved-workflow + run surfaces and are
// PER-INSTANCE by construction: the bridge loopback serves them directly and
// the hub re-serves them through the per-instance proxy
// (`/api/instances/{id}/settings/…`, already covered by the hub's settings
// wildcard). The hub's machine-level mount has no backend and no gate, so it
// answers 409 pointing at the per-instance spelling (the pending-restart
// precedent). Every handler also enforces the workflow gate: the upstream v4
// start/resume commands are NOT policy-gated backend-side, so the bridge
// guards with 403 workflow_disabled itself.

/**
 * Run one workflow handler with the mount + gate + error translation applied.
 * Module errors carry their own HTTP code (`WorkflowApiError.code`) and a
 * short `reason` token; anything else is an internal error, never a silent 200.
 */
async function workflowGuard(
  res: ServerResponse,
  server: ZcodeAcpServer | null,
  fn: (server: ZcodeAcpServer) => Promise<OkBody>,
): Promise<void> {
  if (!server) {
    sendError(
      res,
      409,
      "workflow routes are per-bridge — use /api/instances/{id}/settings/workflows",
    );
    return;
  }
  try {
    sendJson(res, 200, await fn(server));
  } catch (error) {
    if (error instanceof WorkflowApiError) {
      sendJson(res, error.code, {
        ok: false as const,
        error: error.reason,
        ...(error.message !== error.reason ? { message: error.message } : {}),
      });
      return;
    }
    warn(
      `settings: workflow route failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    if (!res.writableEnded) sendError(res, 500, "internal error");
  }
}

/** Validate a scope value from a path segment or query parameter. */
function requireWorkflowScope(raw: string): WorkflowScope {
  if (raw === "project" || raw === "global") return raw;
  throw new WorkflowApiError(400, "invalid_scope", "scope must be one of project, global");
}

/** Read an optional integer query parameter; a non-integer is a 400. */
function intQuery(url: URL, key: string): number | undefined {
  const raw = url.searchParams.get(key);
  if (raw === null || raw === "") return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n)) {
    throw new WorkflowApiError(400, "invalid_query", `${key} must be an integer`);
  }
  return n;
}

/** Optional integer query parameter that must be ≥ 0 when present (a cursor). */
function nonNegativeIntQuery(url: URL, key: string): number | undefined {
  const n = intQuery(url, key);
  if (n !== undefined && n < 0) {
    throw new WorkflowApiError(400, "invalid_query", `${key} must not be negative`);
  }
  return n;
}

/** Read a REQUIRED integer query parameter (≥ 0 unless `positive`). */
function requiredIntQuery(url: URL, key: string): number {
  const n = intQuery(url, key);
  if (n === undefined) {
    throw new WorkflowApiError(400, "invalid_query", `${key} is required and must be an integer`);
  }
  if (n < 0) {
    throw new WorkflowApiError(400, "invalid_query", `${key} must not be negative`);
  }
  return n;
}

async function handleWorkflowList(
  res: ServerResponse,
  server: ZcodeAcpServer | null,
  url: URL,
): Promise<void> {
  const scopeRaw = url.searchParams.get("scope");
  await workflowGuard(res, server, async (srv) => {
    const scope = scopeRaw ? requireWorkflowScope(scopeRaw) : undefined;
    return { ok: true as const, ...(await listWorkflows(srv, scope)) };
  });
}

async function handleWorkflowGet(
  res: ServerResponse,
  server: ZcodeAcpServer | null,
  scopeRaw: string,
  name: string,
): Promise<void> {
  await workflowGuard(res, server, async (srv) => {
    const scope = requireWorkflowScope(scopeRaw);
    return { ok: true as const, ...(await getWorkflow(srv, scope, name)) };
  });
}

async function handleWorkflowMeta(
  res: ServerResponse,
  server: ZcodeAcpServer | null,
  scopeRaw: string,
  name: string,
  body: Record<string, unknown>,
): Promise<void> {
  await workflowGuard(res, server, async (srv) => {
    const scope = requireWorkflowScope(scopeRaw);
    return { ok: true as const, ...(await updateWorkflowMeta(srv, scope, name, body)) };
  });
}

async function handleWorkflowDelete(
  res: ServerResponse,
  server: ZcodeAcpServer | null,
  scopeRaw: string,
  name: string,
): Promise<void> {
  await workflowGuard(res, server, async (srv) => {
    const scope = requireWorkflowScope(scopeRaw);
    return { ok: true as const, ...(await deleteWorkflow(srv, scope, name)) };
  });
}

/**
 * Move a saved workflow global→project (the only direction the backend
 * supports; promoting the other way goes through SaveWorkflow in a session).
 */
async function handleWorkflowMove(
  res: ServerResponse,
  server: ZcodeAcpServer | null,
  scopeRaw: string,
  name: string,
): Promise<void> {
  await workflowGuard(res, server, async (srv) => {
    const scope = requireWorkflowScope(scopeRaw);
    return { ok: true as const, ...(await moveWorkflow(srv, scope, name)) };
  });
}

async function handleWorkflowRuns(
  res: ServerResponse,
  server: ZcodeAcpServer | null,
  url: URL,
): Promise<void> {
  const scopeRaw = url.searchParams.get("scope");
  const name = url.searchParams.get("name") ?? undefined;
  await workflowGuard(res, server, async (srv) => {
    // intQuery runs INSIDE the guard so a malformed value answers 400, not
    // the route-level 500 (the handleRunArtifactRead pattern).
    const limit = intQuery(url, "limit");
    const scope = scopeRaw ? requireWorkflowScope(scopeRaw) : undefined;
    return { ok: true as const, ...(await listRuns(srv, { scope, name, limit })) };
  });
}

/** List a session's runs incl. the `resumable` flag (the resume button's source). */
async function handleConversationRuns(
  res: ServerResponse,
  server: ZcodeAcpServer | null,
  url: URL,
): Promise<void> {
  const sessionId = url.searchParams.get("sessionId");
  await workflowGuard(res, server, async (srv) => {
    const limit = intQuery(url, "limit");
    if (!sessionId) throw new WorkflowApiError(400, "invalid_query", "sessionId is required");
    const zcodeSid = resolveWorkflowZcodeSid(srv, sessionId);
    return { ok: true as const, ...(await conversationRuns(srv, zcodeSid, limit)) };
  });
}

async function handleRunEvents(
  res: ServerResponse,
  server: ZcodeAcpServer | null,
  url: URL,
  runId: string,
): Promise<void> {
  const sessionId = url.searchParams.get("sessionId");
  await workflowGuard(res, server, async (srv) => {
    const afterSequence = nonNegativeIntQuery(url, "afterSequence");
    if (!sessionId) throw new WorkflowApiError(400, "invalid_query", "sessionId is required");
    const zcodeSid = resolveWorkflowZcodeSid(srv, sessionId);
    return {
      ok: true as const,
      ...(await runEvents(srv, zcodeSid, runId, afterSequence)),
    };
  });
}

async function handleRunArtifacts(
  res: ServerResponse,
  server: ZcodeAcpServer | null,
  url: URL,
  runId: string,
): Promise<void> {
  const sessionId = url.searchParams.get("sessionId");
  await workflowGuard(res, server, async (srv) => {
    if (!sessionId) throw new WorkflowApiError(400, "invalid_query", "sessionId is required");
    const zcodeSid = resolveWorkflowZcodeSid(srv, sessionId);
    return { ok: true as const, ...(await runArtifacts(srv, zcodeSid, runId)) };
  });
}

async function handleRunArtifactData(
  res: ServerResponse,
  server: ZcodeAcpServer | null,
  url: URL,
  runId: string,
  artifactId: string,
): Promise<void> {
  const sessionId = url.searchParams.get("sessionId");
  await workflowGuard(res, server, async (srv) => {
    const afterSequence = nonNegativeIntQuery(url, "afterSequence");
    const limit = intQuery(url, "limit");
    if (!sessionId) throw new WorkflowApiError(400, "invalid_query", "sessionId is required");
    const zcodeSid = resolveWorkflowZcodeSid(srv, sessionId);
    return {
      ok: true as const,
      ...(await runArtifactData(srv, zcodeSid, runId, artifactId, afterSequence, limit)),
    };
  });
}

async function handleRunArtifactRead(
  res: ServerResponse,
  server: ZcodeAcpServer | null,
  url: URL,
  runId: string,
  artifactId: string,
): Promise<void> {
  const sessionId = url.searchParams.get("sessionId");
  await workflowGuard(res, server, async (srv) => {
    if (!sessionId) throw new WorkflowApiError(400, "invalid_query", "sessionId is required");
    const zcodeSid = resolveWorkflowZcodeSid(srv, sessionId);
    const version = requiredIntQuery(url, "version");
    const offset = requiredIntQuery(url, "offset");
    const limit = intQuery(url, "limit");
    return {
      ok: true as const,
      ...(await runArtifactRead(srv, zcodeSid, runId, artifactId, version, offset, limit)),
    };
  });
}

async function handleRunWorkspace(
  res: ServerResponse,
  server: ZcodeAcpServer | null,
  url: URL,
  runId: string,
): Promise<void> {
  const sessionId = url.searchParams.get("sessionId");
  await workflowGuard(res, server, async (srv) => {
    if (!sessionId) throw new WorkflowApiError(400, "invalid_query", "sessionId is required");
    const zcodeSid = resolveWorkflowZcodeSid(srv, sessionId);
    return { ok: true as const, ...(await runWorkspace(srv, zcodeSid, runId)) };
  });
}

async function handleRunNodeResult(
  res: ServerResponse,
  server: ZcodeAcpServer | null,
  url: URL,
  runId: string,
  siteId: string,
  ordinalRaw: string,
): Promise<void> {
  const sessionId = url.searchParams.get("sessionId");
  await workflowGuard(res, server, async (srv) => {
    if (!sessionId) throw new WorkflowApiError(400, "invalid_query", "sessionId is required");
    const zcodeSid = resolveWorkflowZcodeSid(srv, sessionId);
    const ordinal = Number(ordinalRaw);
    if (!Number.isInteger(ordinal) || ordinal < 0) {
      throw new WorkflowApiError(400, "invalid_query", "ordinal must be a non-negative integer");
    }
    return { ok: true as const, ...(await runNodeResult(srv, zcodeSid, runId, siteId, ordinal)) };
  });
}

/**
 * Launch a saved workflow. No `sessionId` → the bridge creates a session the
 * App can see and attach to; with `sessionId` → launches in that (idle)
 * session. The response carries `acpSessionId` + the ack's `runId`/
 * `toolCallId` so the client can join its progress card immediately.
 */
async function handleWorkflowStart(
  res: ServerResponse,
  server: ZcodeAcpServer | null,
  scopeRaw: string,
  name: string,
  body: Record<string, unknown>,
): Promise<void> {
  const args = body["args"];
  const sessionId = str(body, "sessionId");
  await workflowGuard(res, server, async (srv) => {
    const scope = requireWorkflowScope(scopeRaw);
    if (args !== undefined && (typeof args !== "object" || args === null || Array.isArray(args))) {
      throw new WorkflowApiError(400, "invalid_request", "args must be a JSON object");
    }
    const started = await startSavedWorkflow(srv, {
      scope,
      name,
      ...(sessionId ? { acpSessionId: sessionId } : {}),
      ...(args !== undefined ? { args: args as Record<string, unknown> } : {}),
    });
    return { ok: true as const, ...started };
  });
}

/** Resume a stopped run in the caller-named session. */
async function handleWorkflowResume(
  res: ServerResponse,
  server: ZcodeAcpServer | null,
  runId: string,
  body: Record<string, unknown>,
): Promise<void> {
  const sessionId = str(body, "sessionId");
  const name = str(body, "name");
  await workflowGuard(res, server, async (srv) => {
    if (!sessionId) {
      throw new WorkflowApiError(400, "invalid_request", "sessionId is required");
    }
    await resumeWorkflowRun(srv, {
      runId,
      acpSessionId: sessionId,
      ...(name ? { name } : {}),
    });
    return { ok: true as const };
  });
}

/**
 * Stop a flying run from the management page — `session/cancelBackgroundTask`
 * reached through the hub so a run on ANY instance is stoppable, not just the
 * one the client's ACP socket is bound to.
 */
async function handleWorkflowStop(
  res: ServerResponse,
  server: ZcodeAcpServer | null,
  runId: string,
  body: Record<string, unknown>,
): Promise<void> {
  const sessionId = str(body, "sessionId");
  await workflowGuard(res, server, async (srv) => {
    if (!sessionId) {
      throw new WorkflowApiError(400, "invalid_request", "sessionId is required");
    }
    await stopWorkflowRun(srv, { runId, acpSessionId: sessionId });
    return { ok: true as const };
  });
}

/**
 * Hide one settled run from the bridge's run lists (bridge-side hide list —
 * the journal itself has no delete and stays untouched). 409 while the run
 * is still flying; see dismissWorkflowRun for the semantics.
 */
async function handleWorkflowDismiss(
  res: ServerResponse,
  server: ZcodeAcpServer | null,
  runId: string,
): Promise<void> {
  await workflowGuard(res, server, async (srv) => dismissWorkflowRun(srv, runId));
}

/** Hide every SETTLED run of one session (body `{sessionId}`, the ACP id). */
async function handleWorkflowDismissFinished(
  res: ServerResponse,
  server: ZcodeAcpServer | null,
  body: Record<string, unknown>,
): Promise<void> {
  const sessionId = str(body, "sessionId");
  await workflowGuard(res, server, async (srv) => {
    if (!sessionId) {
      throw new WorkflowApiError(400, "invalid_request", "sessionId is required");
    }
    return dismissFinishedSessionRuns(srv, sessionId);
  });
}

/** Batch hide by explicit ids (body `{runIds}`); still-running ids are skipped. */
async function handleWorkflowDismissBatch(
  res: ServerResponse,
  server: ZcodeAcpServer | null,
  body: Record<string, unknown>,
): Promise<void> {
  const runIds = body["runIds"];
  await workflowGuard(res, server, async (srv) => {
    if (!Array.isArray(runIds) || runIds.some((id) => typeof id !== "string")) {
      throw new WorkflowApiError(400, "invalid_request", "runIds (string[]) is required");
    }
    return dismissWorkflowRuns(srv, runIds as string[]);
  });
}

/**
 * Amend a run's settings (three-state per field: absent = keep, `null` =
 * revert to default, value = set). The body carries ONLY the settings delta —
 * the session is addressed by `?sessionId=`, the run by the path segment
 * (the run-query family on this prefix). The response's `runId` is the run
 * that continues the work; `supersededRunId` appears only when the amendment
 * stopped and replaced a flying run, and the client re-points its view then.
 */
async function handleRunSettingsAmend(
  res: ServerResponse,
  server: ZcodeAcpServer | null,
  runId: string,
  body: Record<string, unknown>,
  url: URL,
): Promise<void> {
  const sessionId = url.searchParams.get("sessionId");
  await workflowGuard(res, server, async (srv) => {
    if (!sessionId) throw new WorkflowApiError(400, "invalid_query", "sessionId is required");
    // Three-state extraction is by KEY PRESENCE — reading through str()/num()
    // would map the documented `null` clears to "absent" and make them unreachable.
    const hasModel = "subagentModel" in body;
    const hasConcurrency = "maxConcurrency" in body;
    const model = body["subagentModel"];
    const concurrency = body["maxConcurrency"];
    if (hasModel && model !== null && (typeof model !== "string" || model.length === 0)) {
      throw new WorkflowApiError(
        400,
        "invalid_request",
        "subagentModel must be a non-empty string or null",
      );
    }
    if (
      hasConcurrency &&
      concurrency !== null &&
      (typeof concurrency !== "number" || !Number.isInteger(concurrency) || concurrency < 1)
    ) {
      throw new WorkflowApiError(
        400,
        "invalid_request",
        "maxConcurrency must be an integer >= 1 or null",
      );
    }
    const amended = await amendRunSettings(srv, {
      runId,
      acpSessionId: sessionId,
      ...(hasModel ? { subagentModel: model as string | null } : {}),
      ...(hasConcurrency ? { maxConcurrency: concurrency as number | null } : {}),
    });
    return { ok: true as const, ...amended };
  });
}

/**
 * The desktop's prefilled "create via conversation" prompt — the App puts
 * this in the composer draft; it is prefill only, never auto-sent.
 */
async function handleWorkflowCreatePrompt(
  res: ServerResponse,
  server: ZcodeAcpServer | null,
  url: URL,
): Promise<void> {
  const scopeRaw = url.searchParams.get("scope");
  await workflowGuard(res, server, async (srv) => {
    await requireWorkflowEnabled(srv);
    const scope = scopeRaw ? requireWorkflowScope(scopeRaw) : undefined;
    return { ok: true as const, prompt: workflowCreatePrompt(scope) };
  });
}

// ---------- app update (ZCode desktop) ----------

const APP_UPDATE_CHANNELS = new Set<ReleaseChannel>(["stable", "preview"]);

/**
 * Check the ZCode desktop app for a newer version.
 *
 * `channel=preview` opts into the preview stream (the app's own setting); the
 * default is stable. A machine with no app installed is not an error — the
 * response says so and `updateAvailable` stays false, so the client hides the
 * row instead of showing a failure.
 */
async function handleAppUpdate(res: ServerResponse, url: URL): Promise<void> {
  const requested = url.searchParams.get("channel") ?? "stable";
  if (!APP_UPDATE_CHANNELS.has(requested as ReleaseChannel)) {
    sendError(res, 400, "channel must be one of stable, preview");
    return;
  }
  await guard(res, async () => {
    const check = await checkForAppUpdate({ channel: requested as ReleaseChannel });
    return {
      ok: true as const,
      appUpdate: {
        updateAvailable: check.updateAvailable,
        currentVersion: check.currentVersion,
        latestVersion: check.latestVersion,
        channel: check.channel,
        platform: check.platform,
        appPath: appBundlePath(),
        releaseName: check.release?.releaseName ?? null,
        releaseNotes: check.release?.releaseNotes ?? null,
        files: check.release?.files ?? [],
        install: appUpdateState(),
      },
    };
  });
}

/**
 * Download and install a newer ZCode app build.
 *
 * The version and artifact URL are re-fetched from the release manifest here
 * rather than trusted from the request, so the client cannot install a build the
 * feed does not currently offer. That closes two holes a client-supplied URL
 * would leave open: installing an OLD version (a silent downgrade that the
 * manifest's `sha512` would happily verify), and skipping the checksum entirely.
 *
 * The work runs in the background and the response is the immediate state; the
 * client polls `GET /settings/app-update` (or re-reads this route's `install`
 * field) for progress.
 */
async function handleAppUpdateInstall(
  res: ServerResponse,
  body: Record<string, unknown>,
): Promise<void> {
  const version = str(body, "version");
  const url = str(body, "url");
  const channel = str(body, "channel") ?? "stable";
  if (!version) {
    sendError(res, 400, "version is required");
    return;
  }
  if (!url) {
    sendError(res, 400, "url is required");
    return;
  }
  if (!APP_UPDATE_CHANNELS.has(channel as ReleaseChannel)) {
    sendError(res, 400, "channel must be one of stable, preview");
    return;
  }
  // Only the official CDN may serve the artifact. Accepting an arbitrary URL
  // would turn this endpoint into a fetch-and-execute primitive.
  if (!/^https:\/\/cdn-zcode\.z\.ai\//u.test(url)) {
    sendError(res, 400, "url must be an official ZCode CDN artifact");
    return;
  }
  if (appUpdateState().stage === "downloading" || appUpdateState().stage === "installing") {
    sendJson(res, 409, { ok: false, error: "an update is already in progress" });
    return;
  }
  let file: ReleaseFile | undefined;
  let latest: string | null = null;
  let current: string | null = null;
  try {
    // Read the manifest DIRECTLY rather than through `checkForAppUpdate`: that
    // helper omits the file list when the installed version is already current,
    // which would make an already-up-to-date machine report "no such artifact"
    // instead of the real reason.
    const manifest = await fetchReleaseManifest(channel as ReleaseChannel);
    latest = manifest.version;
    const appPath = appBundlePath();
    current = appPath ? await installedAppVersion(appPath) : null;
    const match = (manifest.files ?? []).find((f) => f.url === url);
    if (!match) {
      sendError(res, 409, "that artifact is not in the current release manifest");
      return;
    }
    if (!match.sha512) {
      // A manifest entry with no checksum cannot be verified; refuse rather than
      // downloading an unverifiable binary into the install path.
      sendError(res, 409, "the release manifest lists no checksum for that artifact");
      return;
    }
    file = match;
  } catch (error) {
    sendError(res, 502, `could not read the release manifest: ${messageOf(error)}`);
    return;
  }
  // The manifest is the authority on what is current, so a request for anything
  // else is refused instead of silently downgrading the installed app.
  if (file === undefined || latest === null || version !== latest) {
    sendError(res, 409, `latest ${channel} version is ${latest ?? "unknown"}, not ${version}`);
    return;
  }
  if (current !== null && !isNewerVersion(latest, current)) {
    sendJson(res, 409, { ok: false, error: `version ${latest} is not newer than ${current}` });
    return;
  }
  // Do not await: a 250 MB download must not hold the request open.
  void startAppUpdate(file, version, { channel: channel as ReleaseChannel });
  sendJson(res, 202, { ok: true, install: appUpdateState() });
}

/** Test seam: drop the install state so a suite starts from a known one. */
export function resetAppUpdateStateForTest(): void {
  resetAppUpdateForTest();
}
