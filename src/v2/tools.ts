/**
 * The V2 face's private surface (ADR-0039 §4.5): everything a product client
 * needs that V2 beta.4 has no carrier for. All names start with `_zcode/`
 * (the SDK types custom methods with a `_` prefix; `$/` is reserved by the
 * protocol in V2).
 *
 * - earlier history pages, edit-and-resend, retry (the shared V1 handlers);
 * - the prompt queue as upstream keeps it (read, edit, reorder, send now,
 *   delete, auto-drain, follow-up mode, the in-place edit lock) plus
 *   `_zcode/queue_changed` pushes;
 * - draft completion / next-input suggestions (`v4/conversation/inputPrediction`);
 * - per-turn file change detail and file rewind (preview + apply);
 * - the desktop's selection side chat (`createSelectionSideSession`);
 * - MCP server authorization (URL elicitation, browser fallback).
 */

import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import process from "node:process";

import { RequestError } from "@agentclientprotocol/sdk/unstable";
import { z } from "zod";

import { buildConfigOptions } from "../config/options.js";
import { pendingBackgroundWork } from "../handlers/pending-background-work.js";
import { pushAskNotice, pushSourceLabel } from "../push/push.js";
import type { ClientHandle } from "../remote/client-handle.js";
import type { ZcodeAcpServer } from "../server.js";
import { log } from "../utils.js";
import type { CommandList } from "./app.js";
import { commandList } from "./ops.js";
import { projectConfigOption } from "./project.js";
import {
  conversationOf,
  ensureV4Conversation,
  onV4Frames,
  onV4StateReleased,
  revisionSource,
} from "./queue.js";
import { sendV4Command, sendV4Query, type V4Ack } from "./commands.js";
import { emitV2, emitV2Private } from "./state.js";

// ---------------------------------------------------------------------------
// history / rewind addressing
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// queue
// ---------------------------------------------------------------------------

/** The queue view a client needs, all computed by upstream. */
export function queueViewOf(zcodeSid: string): Record<string, unknown> | null {
  const state = conversationOf(zcodeSid);
  if (!state) return null;
  return {
    queue: state.queue ?? { items: [], autoDrain: true },
    inputRouting: state.inputRouting ?? { mode: "startNow" },
    availability: state.availability ?? {},
    followupMode: (state.config as { followupMode?: string } | null)?.followupMode ?? "queue",
    control: state.control,
    revision: state.revision,
    logEpoch: state.logEpoch,
  };
}

async function queueCommand(
  server: ZcodeAcpServer,
  params: Record<string, unknown>,
  type: string,
  payload: (p: Record<string, unknown>) => Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const zcodeSid = server.resolveSid(String(params.sessionId)) ?? String(params.sessionId);
  // A command on a just-created session can precede the topic's snapshot; the
  // CAS watermark is required upstream, not optional.
  await awaitConversationSnapshot(server, zcodeSid);
  // A noop is the state the command asked for already holding (the item is
  // gone, the lock absent): the ack says so and the view carries the truth.
  const ack = await sendV4Command(server, zcodeSid, type, payload(params), {
    revision: revisionSource(zcodeSid),
    noopOk: true,
  });
  return { ack, view: queueViewOf(zcodeSid) };
}

/**
 * Attach the session's topic and wait for its snapshot (a respawned backend
 * resets the tracker): the revision watermark that guarded reads and commands
 * send is required upstream, not optional.
 */
async function awaitConversationSnapshot(server: ZcodeAcpServer, zcodeSid: string): Promise<void> {
  await attachV4Conversation(server, zcodeSid);
  for (
    const deadline = Date.now() + 2_000;
    !conversationOf(zcodeSid) && Date.now() < deadline;
  ) {
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** Push the queue view whenever upstream changed it (the single queue source). */
async function notifyQueueChanged(server: ZcodeAcpServer, zcodeSid: string): Promise<void> {
  const acpSid = server.resolveAcpSid(zcodeSid);
  const view = queueViewOf(zcodeSid);
  if (!acpSid || !view || !server.v2?.held(server, acpSid)) return;
  await emitV2Private(server, acpSid, "_zcode/queue_changed", view);
}

/** The keys of the v4 state the queue view is made of. */
const QUEUE_KEYS = ["queue", "inputRouting", "availability", "config", "control"];

/** A finished turn's header row: the "changed N files" summary and its query handle. */
interface TurnHeaderSummary {
  rowId: number;
  entityId: string;
  turnId?: string;
  fileChanges: unknown;
  outputTokens?: number;
}

/**
 * The turn headers with file changes that the session's row window holds, by
 * row id. Live ones are pushed as they land; the window's are what a
 * re-entering client reads back (`_zcode/turn_summaries`).
 */
const turnHeaders = new Map<string, Map<number, TurnHeaderSummary>>();

function noteTurnHeader(zcodeSid: string, row: unknown): TurnHeaderSummary | null {
  if (!row || typeof row !== "object") return null;
  const r = row as Record<string, unknown>;
  if (r.kind !== "turnHeader" || !r.fileChanges) return null;
  if (typeof r.rowId !== "number" || typeof r.entityId !== "string") return null;
  const header: TurnHeaderSummary = {
    rowId: r.rowId,
    entityId: r.entityId,
    ...(typeof r.turnId === "string" ? { turnId: r.turnId } : {}),
    fileChanges: r.fileChanges,
    ...(typeof r.outputTokens === "number" ? { outputTokens: r.outputTokens } : {}),
  };
  // Upstream upserts a finished turn's header several times in a row (one per
  // settled facet); an unchanged summary is not news — emit only on change.
  const headers = turnHeaders.get(zcodeSid);
  const known = headers?.get(header.rowId);
  if (known && JSON.stringify(known) === JSON.stringify(header)) return null;
  if (!headers) turnHeaders.set(zcodeSid, new Map([[header.rowId, header]]));
  else headers.set(header.rowId, header);
  return header;
}

/** Register the queue/turn-summary consumers for a session's v4 topic (idempotent). */
const observed = new Set<string>();
/** The registered consumers' unsubscribe handles, by session (release drops them). */
const observers = new Map<string, () => void>();
export function observeV4Conversation(server: ZcodeAcpServer, zcodeSid: string): void {
  if (observed.has(zcodeSid)) return;
  observed.add(zcodeSid);
  const stop = onV4Frames(zcodeSid, (frame) => {
    const payload = (frame as { frame?: { payload?: Record<string, unknown> } })?.frame?.payload;
    if (!payload) return;
    if (payload.kind === "snapshot") {
      // A new generation of the window: what it holds replaces what we noted.
      turnHeaders.delete(zcodeSid);
      const window = (payload.snapshot as { rows?: { window?: unknown } } | undefined)?.rows
        ?.window;
      for (const row of Array.isArray(window) ? window : []) noteTurnHeader(zcodeSid, row);
    }
    let queueTouched = payload.kind === "snapshot";
    if (payload.kind === "deltas" && Array.isArray(payload.deltas)) {
      for (const delta of payload.deltas as Array<Record<string, unknown>>) {
        if (delta.op === "state.updated" && delta.patch) {
          if (QUEUE_KEYS.some((k) => k in (delta.patch as object))) queueTouched = true;
        }
        const row = delta.row as Record<string, unknown> | undefined;
        // A finished turn's header carries its file-change summary: the
        // "changed N files" affordance, and the handle for the detail query.
        const header =
          delta.op === "row.upserted" ? noteTurnHeader(zcodeSid, row) : null;
        if (header) {
          const acpSid = server.resolveAcpSid(zcodeSid);
          if (acpSid && server.v2?.held(server, acpSid)) {
            void emitV2(server, acpSid, {
              sessionUpdate: "_zcode_turn_summary",
              ...header,
            }).catch(() => undefined);
          }
        }
      }
    }
    if (queueTouched) void notifyQueueChanged(server, zcodeSid).catch(() => undefined);
  });
  observers.set(zcodeSid, stop);
}

/**
 * Drop a session's v4 observation: the frame consumer is unregistered and the
 * noted turn headers go with it (a closed session must not leave its
 * consumer and summaries resident; omit `zcodeSid` to drop every session —
 * the backend-respawn face of `clearV4ConversationState`). Wired into the
 * tracker's release paths through `onV4StateReleased` at import time.
 */
function releaseV4Observation(zcodeSid?: string): void {
  if (zcodeSid === undefined) {
    for (const stop of observers.values()) stop();
    observers.clear();
    observed.clear();
    turnHeaders.clear();
    return;
  }
  observers.get(zcodeSid)?.();
  observers.delete(zcodeSid);
  observed.delete(zcodeSid);
  turnHeaders.delete(zcodeSid);
}
onV4StateReleased(releaseV4Observation);

/**
 * `_zcode/turn_summaries {sessionId}`: the file-change summaries of the
 * turns in the conversation's row window, after the topic's snapshot. Live
 * summaries reach the holders of the moment only — this is how a client
 * that re-enters gets them for the turns that finished while it was away.
 */
export async function turnSummariesV2(server: ZcodeAcpServer, acpSid: string): Promise<unknown> {
  const zcodeSid = server.resolveSid(acpSid) ?? acpSid;
  await attachV4Conversation(server, zcodeSid);
  for (
    const deadline = Date.now() + 2_000;
    !conversationOf(zcodeSid) && Date.now() < deadline;
  ) {
    await new Promise((r) => setTimeout(r, 20));
  }
  const summaries = [...(turnHeaders.get(zcodeSid)?.values() ?? [])].sort(
    (a, b) => a.rowId - b.rowId,
  );
  return { summaries };
}

// ---------------------------------------------------------------------------
// prediction
// ---------------------------------------------------------------------------

/** Upstream's host switch for input prediction (same env, same semantics). */
function inputPredictionEnabled(): boolean {
  const value = (process.env.ZCODE_REMOTE_INPUT_PREDICTION ?? "").trim();
  return value === "" || value === "1";
}

type PredictionResult = Record<string, unknown> | null;

/** True when any session on this backend has foreground work in flight. */
function backendHasForegroundWork(server: ZcodeAcpServer): boolean {
  return (
    server.pendingTurns.size > 0 ||
    server.foreignActiveTurns.size > 0 ||
    server.autoCompactInFlight.size > 0
  );
}

/** One read-only query; every failure is "no prediction". */
async function requestPrediction(
  server: ZcodeAcpServer,
  zcodeSid: string,
  draft: string | undefined,
  requestId: string,
): Promise<PredictionResult> {
  if (!inputPredictionEnabled()) return null;
  // Upstream runs `v4/conversation/inputPrediction` inside the single serial
  // stdio processing queue (transport.ts), where a 13–20s model call stalls
  // every subsequent session/subscribe, session/load, and session/send on this
  // backend. Skip predictions while foreground work is already running.
  if (backendHasForegroundWork(server)) return null;
  const backend = await server.ensureBackend();
  const state = conversationOf(zcodeSid);
  const resp = await backend.request(
    server.nextId(),
    "v4/conversation/inputPrediction",
    {
      sessionId: zcodeSid,
      revision: state?.revision ?? 0,
      ...(draft ? { draft } : {}),
      requestId,
    },
    25_000,
  );
  if (resp.error) {
    log(`input prediction unavailable: ${resp.error.message ?? ""}`);
    return null;
  }
  return (resp.result ?? null) as PredictionResult;
}

/** The session's prediction in flight, and the newest ask waiting for it. */
const predictionInFlight = new Map<string, Promise<PredictionResult>>();
const predictionWaiting = new Map<
  string,
  {
    draft: string | undefined;
    requestId: string;
    settle: (result: PredictionResult | PromiseLike<PredictionResult>) => void;
  }
>();

/**
 * One prediction per session in flight, the newest draft wins. Upstream
 * aborts an older request's MODEL call when a newer one arrives, but every
 * request first loads the WHOLE transcript from the store, and that load is
 * neither abortable nor cheap on a big session: the app asks after every
 * typing pause, and on a 4900-message session those loads queued ahead of
 * the reads a re-attach and a prompt depend on (session/messages and
 * session/subscribe read the same store — observed as 45s and 11s timeouts
 * and a failed turn). A superseded ask is released at once with no
 * prediction: its caller has moved on to the newer draft.
 */
function inputPrediction(
  server: ZcodeAcpServer,
  zcodeSid: string,
  draft: string | undefined,
  requestId: string,
): Promise<PredictionResult> {
  if (predictionInFlight.has(zcodeSid)) {
    predictionWaiting.get(zcodeSid)?.settle(null);
    return new Promise((settle) => predictionWaiting.set(zcodeSid, { draft, requestId, settle }));
  }
  const running = requestPrediction(server, zcodeSid, draft, requestId).finally(() => {
    predictionInFlight.delete(zcodeSid);
    const next = predictionWaiting.get(zcodeSid);
    if (!next) return;
    predictionWaiting.delete(zcodeSid);
    next.settle(inputPrediction(server, zcodeSid, next.draft, next.requestId));
  });
  predictionInFlight.set(zcodeSid, running);
  return running;
}

/**
 * `_zcode/input_prediction {sessionId, draft, requestId?}`: continue the draft
 * (the bridge fills the revision; a client's own request id is echoed back,
 * else one is minted).
 */
export async function inputPredictionV2(
  server: ZcodeAcpServer,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const zcodeSid = server.resolveSid(String(params.sessionId)) ?? String(params.sessionId);
  const own =
    typeof params.requestId === "string" && params.requestId
      ? params.requestId.slice(0, 128)
      : randomUUID();
  const result = await inputPrediction(server, zcodeSid, String(params.draft ?? ""), own);
  return result ?? { decision: "unavailable", candidates: [] };
}

/** On idle: offer next-input suggestions to holders that asked for them. */
export async function offerPromptSuggestions(
  server: ZcodeAcpServer,
  acpSid: string,
): Promise<void> {
  if (!inputPredictionEnabled() || !server.v2) return;
  const holders = server.v2.holders(server, acpSid).filter((h) => {
    const caps = h.handle.capabilities as { session?: { promptSuggestions?: unknown } } | null;
    return caps?.session?.promptSuggestions != null;
  });
  if (holders.length === 0 || server.v2.phaseOf(server, acpSid) !== "idle") return;
  const zcodeSid = server.resolveSid(acpSid) ?? acpSid;
  const result = await inputPrediction(server, zcodeSid, undefined, randomUUID());
  const candidates = Array.isArray(result?.candidates)
    ? (result!.candidates as Array<{ text?: string }>)
    : [];
  const suggestions =
    result?.decision === "show"
      ? candidates
          .filter((c) => typeof c.text === "string" && c.text.length > 0)
          .map((c) => ({ prompt: [{ type: "text", text: c.text as string }] }))
      : [];
  await emitV2(server, acpSid, { sessionUpdate: "prompt_suggestions_update", suggestions });
}

// ---------------------------------------------------------------------------
// file changes + rewind
// ---------------------------------------------------------------------------

function workspaceOf(server: ZcodeAcpServer, acpSid: string): Record<string, unknown> {
  const cwd = server.sessionCwds.get(acpSid) ?? server.projectCwd();
  return { workspacePath: cwd, workspaceKey: cwd };
}

const targetSchema = z.object({
  sessionId: z.string().min(1),
  rowId: z.number().int(),
  entityId: z.string().min(1),
});

/**
 * The two revision-guarded reads of a turn's files. Both need the topic's
 * snapshot first: the watermark is required upstream, not optional.
 */
async function queryTarget(server: ZcodeAcpServer, raw: unknown) {
  const params = targetSchema.parse(raw);
  const zcodeSid = server.resolveSid(params.sessionId) ?? params.sessionId;
  await awaitConversationSnapshot(server, zcodeSid);
  const base = {
    workspace: workspaceOf(server, params.sessionId),
    sessionId: zcodeSid,
    target: { rowId: params.rowId, entityId: params.entityId },
  };
  return {
    zcodeSid,
    params: (wm: { revision: number; logEpoch: string }) => ({
      ...base,
      baseRevision: wm.revision,
      baseLogEpoch: wm.logEpoch,
    }),
  };
}

/** `_zcode/rewind/file_changes`: per-file detail of one turn's changes. */
export async function fileChangesV2(server: ZcodeAcpServer, raw: unknown): Promise<unknown> {
  const { zcodeSid, params } = await queryTarget(server, raw);
  return sendV4Query(server, "v4/conversation/fileChanges", params, revisionSource(zcodeSid));
}

async function rewindPreview(server: ZcodeAcpServer, raw: unknown): Promise<Record<string, unknown>> {
  const { zcodeSid, params } = await queryTarget(server, raw);
  return sendV4Query(server, "v4/conversation/fileRewindPreview", params, revisionSource(zcodeSid));
}

/** `_zcode/rewind/preview`: safe / unsafe / ignored buckets for restoring a turn\u0027s files. */
export const rewindPreviewV2 = async (server: ZcodeAcpServer, raw: unknown) =>
  rewindPreview(server, targetSchema.parse(raw));

/** `_zcode/rewind/apply`: restore the turn\u0027s files (the replacement turn runs through the full path). */
export async function rewindApplyV2(
  server: ZcodeAcpServer,
  raw: unknown,
): Promise<Record<string, unknown>> {
  const params = targetSchema.parse(raw);
  const zcodeSid = server.resolveSid(params.sessionId) ?? params.sessionId;
  const ack: V4Ack = await sendV4Command(
    server,
    zcodeSid,
    "applyFileRewind",
    { target: { rowId: params.rowId, entityId: params.entityId } },
    { revision: revisionSource(zcodeSid) },
  );
  return { ack };
}

// ---------------------------------------------------------------------------
// selection side chat
// ---------------------------------------------------------------------------

/** `_zcode/side_chat/create`: a child conversation that inherits the parent\u0027s context. */
export async function sideChatCreateV2(
  server: ZcodeAcpServer,
  raw: unknown,
  handle: ClientHandle,
  allCommands: CommandList,
): Promise<Record<string, unknown>> {
  const params = z
    .object({
      sessionId: z.string().min(1),
      firstInput: z.object({ text: z.string().min(1) }).optional(),
    })
    .passthrough()
    .parse(raw);
  const zcodeSid = server.resolveSid(params.sessionId) ?? params.sessionId;
  const ack = await sendV4Command(server, zcodeSid, "createSelectionSideSession", {
    ...(params.firstInput ? { firstInput: { text: params.firstInput.text } } : {}),
  });
  const childId = (ack.result as { sessionId?: string } | undefined)?.sessionId;
  if (!childId) throw new RequestError(-32603, "side chat was not created");
  server.registerSession(childId, childId);
  server.markBackendLoaded(childId);
  handle.attached.add(childId);
  await ensureV4Conversation(server, childId).catch(() => undefined);
  const options = await buildConfigOptions(server, childId, undefined).catch(() => []);
  return {
    sessionId: childId,
    configOptions: options.map(projectConfigOption),
    availableCommands: commandList(allCommands),
    _meta: { zcode: { sideChat: true, parentSessionId: params.sessionId } },
  };
}

// ---------------------------------------------------------------------------
// MCP authorization
// ---------------------------------------------------------------------------

const MCP_AUTH_POLL_MS = 1_000;
const MCP_AUTH_TIMEOUT_MS = 300_000;

interface PendingMcpAuth {
  elicitationId: string;
  url: string;
  serverName: string;
  startedAt: number;
  /** Handles that accepted the URL form (they complete it with elicitation/complete). */
  accepted: Set<ClientHandle>;
  openedLocal: boolean;
  /** The "nobody answered" browser fallback; cancelled when the flow ends. */
  openFallback?: ReturnType<typeof setTimeout>;
  /** The flow ended (completed / expired / failed): no browser after that. */
  finished?: boolean;
}

const pendingMcpAuths = new Map<string, PendingMcpAuth>();

/** One server of `mcp/list mode:"status"` that currently needs an authorization. */
function pendingAuthorizationOf(
  list: unknown,
): { serverName: string; url: string; startedAt?: number } | null {
  const servers =
    (
      list as {
        servers?: Array<{
          name?: string;
          authorization?: { authorizationUrl?: string; startedAt?: number };
        }>;
      } | null
    )?.servers ?? [];
  for (const s of servers) {
    const url = s.authorization?.authorizationUrl;
    if (typeof url === "string" && url) {
      return { serverName: s.name ?? "MCP server", url, startedAt: s.authorization?.startedAt };
    }
  }
  return null;
}

async function mcpStatus(server: ZcodeAcpServer, zcodeSid: string): Promise<unknown> {
  const backend = await server.ensureBackend();
  const resp = await backend.request(
    server.nextId(),
    "mcp/list",
    { sessionId: zcodeSid, mode: "status" },
    10_000,
  );
  return resp.error ? null : (resp.result ?? null);
}

/** Open the URL in the bridge machine\u0027s browser (the OAuth callback is the backend\u0027s loopback). */
function openLocalBrowser(url: string): void {
  const [cmd, args] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["cmd", ["/c", "start", "", url]]
        : ["xdg-open", [url]];
  try {
    spawn(cmd, args, { stdio: "ignore", detached: true })
      .on("error", () => undefined)
      .unref();
  } catch {
    /* best-effort */
  }
}

/**
 * Look for an MCP server that waits for the user to authorize in a browser
 * (an OAuth flow whose callback runs inside the backend, so the browser must
 * be on THIS machine). Called after a session is set up or resumed, and after
 * a tool call failed for lack of authentication.
 */
export async function checkMcpAuthorization(server: ZcodeAcpServer, acpSid: string): Promise<void> {
  const zcodeSid = server.resolveSid(acpSid) ?? acpSid;
  if (pendingMcpAuths.has(zcodeSid) || !server.v2?.held(server, acpSid)) return;
  const pending = pendingAuthorizationOf(await mcpStatus(server, zcodeSid));
  if (!pending) return;
  const elicitationId = `mcpauth_${randomUUID()}`;
  const entry: PendingMcpAuth = {
    elicitationId,
    url: pending.url,
    serverName: pending.serverName,
    startedAt: pending.startedAt ?? Date.now(),
    accepted: new Set(),
    openedLocal: false,
  };
  pendingMcpAuths.set(zcodeSid, entry);
  const expiresAt = entry.startedAt + MCP_AUTH_TIMEOUT_MS;
  await emitV2Private(server, acpSid, "_zcode/mcp_authorization", {
    serverName: entry.serverName,
    authorizationUrl: entry.url,
    startedAt: entry.startedAt,
    expiresAt,
    openedLocal: false,
  });
  // The URL form goes to clients that declared it AND run on this machine
  // (the OAuth callback is the backend's loopback, so the browser must be
  // here); nobody answers in time → the bridge opens it. A client without
  // the `url` capability is never asked, whatever machine it is on.
  const local = server.v2.holders(server, acpSid).filter((h) => {
    const caps = h.handle.capabilities as
      | { elicitation?: { url?: unknown }; _meta?: { zcode?: { sameMachine?: unknown } } }
      | null;
    return caps?.elicitation?.url != null && caps?._meta?.zcode?.sameMachine === true;
  });
  let settled = false;
  let openFallback: ReturnType<typeof setTimeout> | undefined;
  // Nobody local takes the URL: open it here (the callback is the backend's
  // loopback) and tell the holders — the same way whether nobody was asked,
  // everybody declined, or ten seconds went by.
  const openHere = () => {
    if (settled || entry.finished) return;
    settled = true;
    clearTimeout(openFallback);
    entry.openedLocal = true;
    openLocalBrowser(entry.url);
    pushAskNotice({
      kind: "permission",
      label: pushSourceLabel(server, acpSid),
      title: "MCP authorization required",
      body: `Authorize "${entry.serverName}" in browser`,
    });
    void emitV2Private(server, acpSid, "_zcode/mcp_authorization", {
      serverName: entry.serverName,
      openedLocal: true,
    }).catch(() => undefined);
  };
  openFallback = setTimeout(openHere, 10_000);
  openFallback.unref?.();
  entry.openFallback = openFallback;
  void Promise.allSettled(
    local.map(({ handle, sessionId }) =>
      handle
        .request("elicitation/create", {
          mode: "url",
          elicitationId,
          url: entry.url,
          sessionId,
          message: `Authorize the MCP server "${entry.serverName}" in your browser`,
        })
        .then(
          (response) => {
            const action = (response as { action?: string } | null)?.action;
            if (action === "accept") entry.accepted.add(handle);
            return null;
          },
          () => null,
        ),
    ),
  ).then(() => {
    if (entry.accepted.size === 0) openHere();
  });
  // No completion event exists upstream: poll until the authorization is gone.
  const startedAt = Date.now();
  const poll = async (): Promise<void> => {
    while (pendingMcpAuths.get(zcodeSid) === entry) {
      if (Date.now() - startedAt > MCP_AUTH_TIMEOUT_MS) {
        finishMcpAuth(server, acpSid, zcodeSid, entry, "expired");
        return;
      }
      await new Promise((r) => setTimeout(r, MCP_AUTH_POLL_MS));
      const still = pendingAuthorizationOf(await mcpStatus(server, zcodeSid));
      if (!still || still.url !== entry.url) {
        finishMcpAuth(server, acpSid, zcodeSid, entry, "completed");
        return;
      }
    }
  };
  void poll().catch(() => finishMcpAuth(server, acpSid, zcodeSid, entry, "failed"));
}

function finishMcpAuth(
  server: ZcodeAcpServer,
  acpSid: string,
  zcodeSid: string,
  entry: PendingMcpAuth,
  outcome: "completed" | "expired" | "failed",
): void {
  if (pendingMcpAuths.get(zcodeSid) !== entry) return;
  pendingMcpAuths.delete(zcodeSid);
  entry.finished = true;
  clearTimeout(entry.openFallback);
  for (const handle of entry.accepted) {
    void handle
      .notify("elicitation/complete", { elicitationId: entry.elicitationId })
      .catch(() => undefined);
  }
  void emitV2Private(server, acpSid, "_zcode/mcp_authorization", {
    serverName: entry.serverName,
    outcome,
  }).catch(() => undefined);
  log(`mcp authorization ${outcome} for ${entry.serverName}`);
}

/** Test seam. */
export function resetToolsForTests(): void {
  releaseV4Observation();
  pendingMcpAuths.clear();
  predictionInFlight.clear();
  predictionWaiting.clear();
}

/** Test seam: whether the session's v4 observation is registered and what it noted. */
export function v4ObservationForTests(zcodeSid: string): {
  observed: boolean;
  summaries: TurnHeaderSummary[];
} {
  return {
    observed: observed.has(zcodeSid),
    summaries: [...(turnHeaders.get(zcodeSid)?.values() ?? [])].sort((a, b) => a.rowId - b.rowId),
  };
}

// ---------------------------------------------------------------------------

/** Subscribe a session's v4 topic and start its queue / turn-summary consumers. */
export async function attachV4Conversation(
  server: ZcodeAcpServer,
  zcodeSid: string,
): Promise<void> {
  observeV4Conversation(server, zcodeSid);
  await ensureV4Conversation(server, zcodeSid).catch(() => undefined);
}

/** The private request table: method → params parser + handler factory. */
export function privateMethods(server: ZcodeAcpServer) {
  const sid = (p: Record<string, unknown>): string =>
    server.resolveSid(String(p.sessionId)) ?? String(p.sessionId);
  const pick = (keys: string[]) => (p: Record<string, unknown>) =>
    Object.fromEntries(keys.filter((k) => p[k] !== undefined).map((k) => [k, p[k]]));
  const passthrough = z.object({ sessionId: z.string().min(1) }).passthrough();
  return {
    "_zcode/queue/get": {
      parser: passthrough,
      run: async (p: Record<string, unknown>) => {
        const zcodeSid = sid(p);
        await awaitConversationSnapshot(server, zcodeSid);
        return { view: queueViewOf(zcodeSid) };
      },
    },
    "_zcode/turn_summaries": {
      parser: passthrough,
      run: (p: Record<string, unknown>) => turnSummariesV2(server, String(p.sessionId)),
    },
    // Read-only pending-background-work probe (t3code idle-teardown contract,
    // 2026-11-30): answers whether background subagent work is still
    // outstanding so a host releasing an idle session can pin it instead of
    // tearing the bridge + backend tree down under the work. Strictly
    // read-only — an unknown session answers empty, never materializes a
    // lazy placeholder. Declared in `_meta.zcode` on BOTH faces (the V1
    // initialize in server.ts and v2AgentCapabilities below-side twin) so a
    // host can query it on whichever face it negotiated.
    "_zcode/pendingBackgroundWork": {
      parser: passthrough,
      run: (p: Record<string, unknown>) =>
        pendingBackgroundWork(server, { sessionId: String(p.sessionId) }),
    },
    "_zcode/queue/edit": {
      parser: passthrough,
      run: (p: Record<string, unknown>) =>
        queueCommand(
          server,
          p,
          "editQueueItem",
          pick(["queueItemId", "newText", "editorId", "modelSelection", "mode", "planEnabled"]),
        ),
    },
    "_zcode/queue/sendNow": {
      parser: passthrough,
      run: (p: Record<string, unknown>) =>
        queueCommand(server, p, "sendQueuedNow", pick(["queueItemId", "modelSelection"])),
    },
    "_zcode/queue/reorder": {
      parser: passthrough,
      run: (p: Record<string, unknown>) =>
        queueCommand(server, p, "reorderQueueItem", pick(["queueItemId", "beforeQueueItemId"])),
    },
    "_zcode/queue/delete": {
      parser: passthrough,
      run: (p: Record<string, unknown>) =>
        queueCommand(server, p, "deleteQueueItem", pick(["queueItemId"])),
    },
    // The in-place edit lock (upstream docs/ui/composer-edit-mode.md): the
    // item stays in the queue, frozen — auto-drain stops before it — while an
    // editor rewrites it from its composer. Any client may release a lock.
    "_zcode/queue/lockEdit": {
      parser: passthrough,
      run: (p: Record<string, unknown>) =>
        queueCommand(server, p, "lockQueueItemEdit", pick(["queueItemId", "editorId"])),
    },
    "_zcode/queue/releaseEdit": {
      parser: passthrough,
      run: (p: Record<string, unknown>) =>
        queueCommand(server, p, "releaseQueueItemEdit", pick(["queueItemId"])),
    },
    "_zcode/queue/setAutoDrain": {
      parser: passthrough,
      run: (p: Record<string, unknown>) =>
        queueCommand(server, p, "setAutoDrain", pick(["autoDrain"])),
    },
    "_zcode/queue/setMode": {
      parser: passthrough,
      run: (p: Record<string, unknown>) =>
        queueCommand(server, p, "setFollowupMode", pick(["mode"])),
    },
    "_zcode/queue/applyConfig": {
      parser: passthrough,
      run: (p: Record<string, unknown>) =>
        queueCommand(
          server,
          p,
          "applyQueueItemsConfig",
          pick(["queueItemIds", "modelSelection", "mode"]),
        ),
    },
  } as const;
}
