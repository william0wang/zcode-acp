/**
 * The V2 face's session surface (ADR-0039 B3/B5): the methods a product
 * client calls, each one the shared handler behind a V2-shaped answer.
 *
 * A V2 connection learns a conversation through `session/new` or
 * `session/resume` on that connection, so the handle records what it opened
 * (holders — who keeps a conversation alive across `session/close`) and what
 * it closed (nothing more is sent for it there).
 */

import { randomUUID } from "node:crypto";

import type * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type * as acp from "@agentclientprotocol/sdk/unstable";
import { RequestError } from "@agentclientprotocol/sdk/unstable";

import type { TurnStartedInfo } from "../server.js";
import type { ZcodeAcpServer } from "../server.js";
import { log, warn } from "../utils.js";
import {
  cancel,
  finishSessionMenu,
  newSession,
  prompt,
  resolveSessionForRequest,
  setConfigOptionHandler,
  type PromptRunOptions,
} from "../handlers/session.js";
import { reportInsertedUserMessage } from "../handlers/io.js";
import { forgetTokenUsage } from "../handlers/token-usage.js";
import { forgetPendingRewind, pendingRewindOf } from "./pending-rewind.js";
import { noteUserActivity } from "../push/push.js";
import type { ClientHandle } from "../remote/client-handle.js";
import { announceSessionClosed, retireSession } from "../remote/session-close-endpoint.js";
import { asClientContext, type CommandList } from "./app.js";
import { submitV4Prompt } from "./commands.js";
import { projectCommand, projectConfigOption } from "./project.js";
import { lookupPromptKey, rememberPromptKey } from "./prompt-keys.js";
import { hasQueuedInput, isV4ForegroundActive, releaseV4Conversation } from "./queue.js";
import { attachV4Conversation, checkMcpAuthorization } from "./tools.js";
import { cancelV2Background, forgetBackground, parentOfChild } from "./background.js";

/**
 * How long `session/prompt` waits for the backend's `turn.started` once the
 * input was admitted: that event carries the persisted message id the
 * response answers with. A turn that does not start within the window (a
 * slow cold backend) answers with a bridge-minted id instead.
 */
const INSERTED_TIMEOUT_MS = 10_000;

// A lazy prompt owns the placeholder object. Creation writes its backend id
// before publishing the mapping, so aliases can join even during create setup.
type PromptTarget = string | { materializedSid?: string };

interface PromptSubmission {
  target: PromptTarget;
  response: Promise<v2.PromptResponse>;
}

const pendingSubmissions = new WeakMap<ZcodeAcpServer, Map<string, Set<PromptSubmission>>>();

function backendSidOf(target: PromptTarget): string | undefined {
  return typeof target === "string" ? target : target.materializedSid;
}

function duplicatePrompt(messageId: string): v2.PromptResponse {
  return { messageId, _meta: { zcode: { duplicate: true } } };
}

/** The client's delivery hints (`_meta.zcode` on `session/prompt`). */
interface PromptMeta {
  requestedDelivery?: "startNow" | "queue" | "guide";
  heldQueueDisposition?: "clearQueueAndSend" | "keepQueueAndSend";
  expectedHeldQueueItemIds?: string[];
}

function promptMetaOf(params: v2.PromptRequest): PromptMeta {
  const meta = (params._meta as { zcode?: PromptMeta } | null | undefined)?.zcode;
  return meta && typeof meta === "object" ? meta : {};
}

/** The text of a prompt's text blocks (what the backend receives as input). */
function textOf(promptBlocks: unknown): string {
  if (!Array.isArray(promptBlocks)) return "";
  return promptBlocks
    .map((b) =>
      b && typeof b === "object" && (b as { type?: string }).type === "text"
        ? ((b as { text?: string }).text ?? "")
        : "",
    )
    .join("\n")
    .trim();
}

/** A bridge-minted id for an input the backend never turned into a message. */
function provisionalId(commandId?: string): string {
  return `uprompt_${commandId ?? randomUUID()}`;
}

/** `session/new`: the shared handler, answered with V2-shaped option lists. */
export async function newSessionV2(
  server: ZcodeAcpServer,
  params: v2.NewSessionRequest,
  handle: ClientHandle,
  allCommands: CommandList,
): Promise<v2.NewSessionResponse> {
  const writes: Promise<void>[] = [];
  const result = await newSession(
    server,
    params as unknown as acp.NewSessionRequest,
    asClientContext(handle),
    writes,
  );
  const sessionId = result.sessionId;
  handle.attached.add(sessionId);
  for (const sid of server.sessionAliases(sessionId)) handle.closed.delete(sid);
  const zcodeSid = server.resolveSid(sessionId);
  if (zcodeSid) {
    writes.push(
      attachV4Conversation(server, zcodeSid).then(() => {
        void checkMcpAuthorization(server, sessionId).catch(() => undefined);
      }),
    );
  }
  await finishSessionMenu(server, sessionId, result, writes);
  return {
    sessionId,
    ...(result.configOptions
      ? { configOptions: result.configOptions.map(projectConfigOption) as never }
      : {}),
    availableCommands: allCommands.map(
      (c) =>
        projectCommand({
          name: c.name,
          description: c.description,
          ...(c.input ? { input: c.input } : {}),
        }) as never,
    ),
    ...(result._meta ? { _meta: result._meta as v2.NewSessionResponse["_meta"] } : {}),
  };
}

/** `session/set_config_option`: the shared handler, options in V2 shape. */
export async function setConfigOptionV2(
  server: ZcodeAcpServer,
  params: v2.SetSessionConfigOptionRequest,
): Promise<v2.SetSessionConfigOptionResponse> {
  const result = await setConfigOptionHandler(server, params as never, server.clients.broadcast());
  return {
    configOptions: (result.configOptions ?? []).map(projectConfigOption) as never,
    ...(result._meta ? { _meta: result._meta as never } : {}),
  };
}

/**
 * `session/prompt` (ADR-0039 B5): answers `{messageId}` as soon as the input
 * is inserted — the turn runs on. Which submit path an input takes:
 *
 * - idle session, nothing queued: the existing prompt pipeline over the legacy
 *   send (a fresh session's first message must go this way — the v4 command
 *   fails on a session the store does not know yet);
 * - running or paused queue with no bridge turn to carry it: the same
 *   pipeline, submitted through the v4 `sendText` command (the held-queue
 *   disposition exists only there);
 * - a bridge turn already running: the v4 command alone — the running loop
 *   finishes its turn, the backend-owned turn that follows is picked up by
 *   the full turn path (src/v2/orphan.ts).
 *
 * The message id is the backend's persisted one, announced by the turn's
 * `turn.started` — the same id the history replay carries. An input the
 * backend queued or guided gets a provisional id (it becomes a message when
 * it runs; its `user_message` arrives then).
 */
export async function promptV2(
  server: ZcodeAcpServer,
  params: v2.PromptRequest,
  handle: ClientHandle,
): Promise<v2.PromptResponse> {
  if (!Array.isArray(params.prompt) || params.prompt.length === 0) {
    throw new RequestError(-32602, "prompt must not be empty");
  }
  noteUserActivity(server);
  const acpSid = params.sessionId;
  const zcodeSid = server.resolveSid(acpSid);
  const key = params.idempotencyKey;
  // Submit immediately so a following prompt sees the running turn and
  // queues behind it. Only the successful answer waits for the lazy alias.
  if (key == null) {
    const result = await submitPrompt(server, params, handle, zcodeSid);
    await server.pendingAliasWrites.get(acpSid);
    return result;
  }

  // Require a live mapping or a known session/new placeholder. The key
  // cannot opt an unknown session into the shared pipeline's lazy recovery.
  const target = zcodeSid ?? server.pendingSessions.get(acpSid);
  if (target === undefined) {
    throw new RequestError(-32002, `session not found: ${acpSid}`, { sessionId: acpSid });
  }

  let pending = pendingSubmissions.get(server);
  const sameKey = pending?.get(key);
  for (const earlier of sameKey ?? []) {
    if (
      earlier.target === target ||
      (zcodeSid !== undefined && backendSidOf(earlier.target) === zcodeSid)
    ) {
      return duplicatePrompt((await earlier.response).messageId);
    }
  }
  if (zcodeSid !== undefined) {
    const known = lookupPromptKey(zcodeSid, key);
    if (known !== undefined) return duplicatePrompt(known);
  }

  const ensureSession = async () => {
    const current = server.resolveSid(acpSid) ?? server.pendingSessions.get(acpSid);
    if (current !== (backendSidOf(target) ?? target)) {
      throw new RequestError(-32002, `session changed before prompt submission: ${acpSid}`, {
        sessionId: acpSid,
      });
    }
    return (await resolveSessionForRequest(server, acpSid)).zcodeSid;
  };
  // Publish the flight before starting any of the async submission paths.
  const response = Promise.resolve().then(async () => {
    const result = await submitPrompt(server, params, handle, zcodeSid, ensureSession);
    const submittedSid = backendSidOf(target);
    if (submittedSid !== undefined) await rememberPromptKey(submittedSid, key, result.messageId);
    await server.pendingAliasWrites.get(acpSid);
    return result;
  });
  if (!pending) {
    pending = new Map();
    pendingSubmissions.set(server, pending);
  }
  const submissions = sameKey ?? new Set<PromptSubmission>();
  const submission = { target, response };
  submissions.add(submission);
  pending.set(key, submissions);
  try {
    return await response;
  } finally {
    submissions.delete(submission);
    if (submissions.size === 0) pending.delete(key);
    if (pending.size === 0) pendingSubmissions.delete(server);
  }
}

async function submitPrompt(
  server: ZcodeAcpServer,
  params: v2.PromptRequest,
  handle: ClientHandle,
  zcodeSid: string | undefined,
  ensureSession?: PromptRunOptions["ensureSession"],
): Promise<v2.PromptResponse> {
  const acpSid = params.sessionId;
  server.clients.attach(handle, acpSid);
  for (const sid of server.sessionAliases(acpSid)) handle.closed.delete(sid);
  if (zcodeSid) await attachV4Conversation(server, zcodeSid);

  const meta = promptMetaOf(params);
  const bridgeTurnRunning =
    zcodeSid !== undefined &&
    [...server.pendingTurns.values()].some(
      (t) => t.zcodeSid === zcodeSid && !(t.face === "v2" && t.holding),
    );
  const held =
    (zcodeSid !== undefined && (hasQueuedInput(zcodeSid) || isV4ForegroundActive(zcodeSid))) ||
    server.v2.busy(server, acpSid);
  // A standard rewind waits for this prompt: it must run the turn pipeline,
  // where the text is sent as the edit of the rewound message (runOneTurn's
  // send step) — never the bare v4 command a running loop would take.
  const pendingRewind = zcodeSid ? pendingRewindOf(server, zcodeSid) : undefined;
  // The v4 `sendText` carries text alone — its attachments are host-registered
  // refs the bridge cannot mint — so an input with images that would ride it
  // is refused rather than stripped: the client keeps it for the legacy send
  // once the session is free.
  if ((bridgeTurnRunning || held) && hasNonTextBlocks(params.prompt)) {
    throw new RequestError(
      -32603,
      "attachments cannot be queued or preempt; send them once the session is free",
      {
        type: "zcode_prompt_failed",
        reasonCode: "attachmentsNotQueued",
      },
    );
  }
  // An edit replaces the rewound message with text alone too.
  if (pendingRewind && hasNonTextBlocks(params.prompt)) {
    throw new RequestError(
      -32603,
      "the rewound message is replaced by your next prompt, which carries text alone",
      { type: "zcode_prompt_failed", reasonCode: "rewindNeedsText" },
    );
  }

  if (bridgeTurnRunning && zcodeSid && !pendingRewind) {
    // A loop owns the session: the v4 command alone carries the input. The
    // waiter is armed BEFORE the command — the turn can start at once.
    const expectedInput = textOf(params.prompt);
    const inputId = randomUUID();
    const started = server.waitForTurnStarted(
      zcodeSid,
      INSERTED_TIMEOUT_MS,
      (info) =>
        (info.inputSource === undefined || info.inputSource === "user_prompt") &&
        (info.inputId === inputId || (info.inputId === undefined && info.input === expectedInput)),
    );
    let outcome;
    try {
      outcome = await submitV4Prompt(server, zcodeSid, expectedInput, meta, inputId);
    } catch (e) {
      started.cancel();
      throw e;
    }
    if (outcome.kind === "queued") {
      started.cancel();
      return {
        messageId: provisionalId(outcome.commandId),
        _meta: { zcode: { delivery: "queued", queueItemId: outcome.queueItemId } },
      };
    }
    if (outcome.kind === "guided") {
      started.cancel();
      return {
        messageId: provisionalId(outcome.commandId),
        _meta: { zcode: { delivery: "guided" } },
      };
    }
    const info = await started.promise;
    return {
      messageId: info?.messageId ?? provisionalId(outcome.commandId),
      _meta: { zcode: { delivery: "started" } },
    };
  }

  // No loop to carry it: the shared prompt pipeline. Through the v4 command
  // when the session is not plainly idle (a paused queue, backend-owned work).
  const v4Send: PromptRunOptions["v4Send"] = held
    ? {
        requestedDelivery: meta.requestedDelivery,
        heldQueueDisposition: meta.heldQueueDisposition,
        expectedHeldQueueItemIds: meta.expectedHeldQueueItemIds,
      }
    : undefined;
  return runTurnPrompt(server, params, handle, v4Send, ensureSession);
}

/** True when the prompt carries anything but text (an image, a resource). */
function hasNonTextBlocks(prompt: unknown): boolean {
  return (
    Array.isArray(prompt) &&
    prompt.some((b) => !b || typeof b !== "object" || (b as { type?: string }).type !== "text")
  );
}

/**
 * The shared pipeline, detached: the request answers at insertion (the
 * turn's `turn.started`) or, when the pipeline ends without a backend turn (a
 * slash command, a queued/guided input, a failure before the send), with the
 * pipeline's own outcome.
 */
async function runTurnPrompt(
  server: ZcodeAcpServer,
  params: v2.PromptRequest,
  handle: ClientHandle,
  v4Send: PromptRunOptions["v4Send"],
  ensureSession: PromptRunOptions["ensureSession"],
): Promise<v2.PromptResponse> {
  const acpSid = params.sessionId;
  let inserted!: (messageId: string) => void;
  const insertedPromise = new Promise<string>((resolve) => {
    inserted = resolve;
  });
  let reported = false;
  let cancelledBeforeSend = false;
  let delivery: "started" | "queued" | "guided" | undefined;
  const blocks = params.prompt as unknown as acp.ContentBlock[];
  const text = textOf(params.prompt);
  const inputId = randomUUID();
  const run = prompt(
    server,
    params as unknown as acp.PromptRequest,
    server.clients.broadcast(),
    `v2-${randomUUID()}`,
    asClientContext(handle),
    {
      face: "v2",
      inputId,
      ensureSession,
      ...(v4Send
        ? {
            v4Send: {
              requestedDelivery: v4Send.requestedDelivery,
              heldQueueDisposition: v4Send.heldQueueDisposition,
              expectedHeldQueueItemIds: v4Send.expectedHeldQueueItemIds,
            },
          }
        : {}),
      onDelivery: (d) => {
        delivery = d;
      },
      onCancelledBeforeSend: () => {
        cancelledBeforeSend = true;
      },
      onTurnStarted: (info: TurnStartedInfo) => {
        if (reported) return;
        reported = true;
        const messageId = info.messageId ?? provisionalId();
        void reportInsertedUserMessage(server, acpSid, messageId, blocks, text).catch((e) =>
          warn(`v2 user_message failed: ${e instanceof Error ? e.message : String(e)}`),
        );
        inserted(messageId);
      },
    },
  );
  // The pipeline keeps running after an inserted answer; its eventual result
  // is the turn's, not this request's.
  run.catch(() => undefined);
  const outcome = await Promise.race([
    insertedPromise.then((messageId) => ({ kind: "inserted" as const, messageId })),
    run.then(
      (result) => ({ kind: "ended" as const, result }),
      (error: unknown) => ({ kind: "failed" as const, error }),
    ),
  ]);
  if (outcome.kind === "inserted") {
    log(`session/prompt [v2]: inserted ${outcome.messageId} on ${acpSid.slice(0, 8)}`);
    return { messageId: outcome.messageId, _meta: { zcode: { delivery: "started" } } };
  }
  if (outcome.kind === "failed") {
    // The pipeline raises plain Errors for backend failures; the SDK would
    // answer those as a bare "Internal error" — carry the reason instead.
    const error = outcome.error;
    if (error instanceof RequestError) throw error;
    throw new RequestError(-32603, error instanceof Error ? error.message : String(error), {
      type: "zcode_prompt_failed",
    });
  }
  if (delivery === "queued" || delivery === "guided") {
    const zcodeMeta = (
      outcome.result._meta as { zcode?: { commandId?: string; queueItemId?: string } } | undefined
    )?.zcode;
    return {
      messageId: provisionalId(zcodeMeta?.commandId),
      _meta: {
        zcode: {
          delivery,
          ...(zcodeMeta?.queueItemId ? { queueItemId: zcodeMeta.queueItemId } : {}),
        },
      },
    };
  }
  // A keyed success here would remember an id for an input the backend never
  // accepted and suppress a real retry.
  if (params.idempotencyKey != null && cancelledBeforeSend) {
    throw new RequestError(-32603, "Prompt cancelled before submission", {
      type: "zcode_prompt_failed",
      reasonCode: "cancelledBeforeSend",
    });
  }
  // A local command completed or an accepted send produced no turn.started.
  return { messageId: provisionalId() };
}

/** `session/cancel` (notification): the shared cancel; the loop settles idle with `cancelled`. */
export async function cancelV2(
  server: ZcodeAcpServer,
  params: v2.CancelSessionNotification,
): Promise<void> {
  const child = parentOfChild(params.sessionId);
  if (child) {
    // A child session is stopped through its subagent task (ADR-0039 B6).
    await cancelV2Background(server, { childSessionId: params.sessionId });
    return;
  }
  await cancel(server, { sessionId: params.sessionId } as acp.CancelNotification);
}

/**
 * `session/close` (ADR-0039 B5): this connection's view of the session ends.
 * The work stops only when no other connection — either face — still holds
 * the conversation: then it is retired exactly like the hub's close endpoint.
 * Closing an unknown session succeeds.
 */
export async function closeSessionV2(
  server: ZcodeAcpServer,
  params: v2.CloseSessionRequest,
  handle: ClientHandle,
): Promise<v2.CloseSessionResponse> {
  const acpSid = params.sessionId;
  const aliases = server.sessionAliases(acpSid);
  for (const sid of aliases) {
    handle.attached.delete(sid);
    handle.closed.add(sid);
  }
  const others = server.clients.holdersOf(aliases).filter((cx) => cx !== handle);
  if (others.length > 0) {
    log(`session/close [v2]: ${acpSid.slice(0, 8)} still held by ${others.length} connection(s)`);
    return {};
  }
  const outcome = await retireSession(server, acpSid, {
    force: true,
    // The spellings as they stand at the recheck: a connection attaching in
    // the settle window is held under the id it quoted — the backend's, a
    // fresh alias — before the bridge maps it to this conversation.
    shouldRetire: () => {
      const zcodeSid = server.resolveSid(acpSid);
      const live = new Set(server.sessionAliases(acpSid));
      if (zcodeSid) live.add(zcodeSid);
      return server.clients.holdersOf([...live]).length === 0;
    },
  });
  if ("error" in outcome) return {};
  const zcodeSid = server.resolveSid(acpSid);
  if (zcodeSid) {
    server.v2.forget(zcodeSid);
    forgetBackground(zcodeSid);
    forgetTokenUsage(server, zcodeSid);
    forgetPendingRewind(server, zcodeSid);
    await releaseV4Conversation(server, zcodeSid).catch(() => undefined);
  }
  await announceSessionClosed(server, outcome);
  return { _meta: { zcode: { retired: true } } };
}
