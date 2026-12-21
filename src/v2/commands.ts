/**
 * v4 conversation commands (the backend's `v4/command` channel), as the V2
 * face uses them (ADR-0039 B5/B11).
 *
 * `steering.ts` already speaks this channel for `_session/steering`; this
 * module is the shared sender for the V2 face: one envelope shape, the
 * compare-and-set retry for revision-guarded commands, and typed errors that
 * carry upstream's `reasonCode` so clients can act on a rejection
 * (a held queue needs a disposition, a stale confirmation needs a refresh).
 */

import { randomUUID } from "node:crypto";

import { RequestError } from "@agentclientprotocol/sdk/unstable";

import type { ZcodeAcpServer } from "../server.js";

/** ACK of one v4 command (`result.result`). */
export interface V4Ack {
  commandId: string;
  /** `noop`: upstream had nothing to do (the item is already gone, the lock absent). */
  status: "accepted" | "rejected" | "failed" | "stale" | "noop";
  revisionAtDecision: number;
  result?: Record<string, unknown>;
  reasonCode?: string;
  message?: string;
}

const COMMAND_TIMEOUT_MS = 30_000;
/** CAS retries: the revision moves with every event, so a command sent while a turn runs goes stale. */
const CAS_RETRIES = 4;
const CAS_RETRY_DELAY_MS = 120;

/** An upstream rejection, with its reason code for the client. */
export class V4CommandError extends RequestError {
  readonly reasonCode: string;
  constructor(reasonCode: string, message: string, code = -32603) {
    super(code, message, { type: "zcode_command_rejected", reasonCode });
    this.name = "V4CommandError";
    this.reasonCode = reasonCode;
  }
}

/** Read `data.reasonCode` off an error thrown by this module (undefined otherwise). */
export function v4ReasonCodeOf(error: unknown): string | undefined {
  return error instanceof V4CommandError ? error.reasonCode : undefined;
}

/** Whether a backend error is its revision guard talking (our watermark is behind). */
function isStaleWatermark(message: string): boolean {
  return message.includes("proto.staleRevision") || message.includes("proto.staleLogEpoch");
}

/** Returns the current revision watermark for a CAS command, when known. */
export type RevisionSource = () => { revision: number; logEpoch: string } | undefined;

const NOT_RESUMED = "the session's conversation state is not known yet — resume it first";

/**
 * One revision-guarded READ of the v4 conversation (`fileChanges`,
 * `fileRewindPreview`). Unlike a command it has no `stale` ACK: the gateway
 * refuses a watermark that is not exactly the current revision with an error,
 * so a stale answer is retried with a refreshed watermark like a CAS command.
 * A session whose topic delivered no snapshot yet answers -32602.
 */
export async function sendV4Query<T = Record<string, unknown>>(
  server: ZcodeAcpServer,
  method: string,
  params: (wm: { revision: number; logEpoch: string }) => Record<string, unknown>,
  revision: RevisionSource,
): Promise<T> {
  if (!revision()) throw new RequestError(-32602, NOT_RESUMED);
  const backend = await server.ensureBackend();
  for (let attempt = 0; ; attempt++) {
    const resp = await backend.request(
      server.nextId(),
      method,
      params(revision()!),
      COMMAND_TIMEOUT_MS,
    );
    if (!resp.error) return (resp.result ?? {}) as T;
    const message = resp.error.message ?? `${method} failed`;
    if (isStaleWatermark(message) && attempt < CAS_RETRIES) {
      await new Promise((r) => setTimeout(r, CAS_RETRY_DELAY_MS));
      continue;
    }
    throw new RequestError(-32603, message);
  }
}

interface V4CommandOptions {
  commandId?: string;
  revision?: RevisionSource;
  noopOk?: boolean;
}

type SkippableV4CommandOptions = V4CommandOptions & {
  revision: RevisionSource;
  skipIfNoRevision: true;
};

/**
 * Send one v4 command and return its ACK. A `stale` answer on a CAS command
 * is retried with a refreshed watermark (bounded); any other rejection
 * throws a {@link V4CommandError}. A `noop` answer is returned as such when
 * the caller asks for it (a queue command whose target already reached that
 * state), and thrown otherwise. With `skipIfNoRevision`, a revision source
 * can return undefined immediately before dispatch to skip an obsolete attempt.
 */
export function sendV4Command(
  server: ZcodeAcpServer,
  sessionId: string,
  type: string,
  payload: Record<string, unknown>,
  opts: SkippableV4CommandOptions,
): Promise<V4Ack | undefined>;
// eslint-disable-next-line no-redeclare -- TypeScript overload for commands that always return an ACK.
export function sendV4Command(
  server: ZcodeAcpServer,
  sessionId: string,
  type: string,
  payload?: Record<string, unknown>,
  opts?: V4CommandOptions & { skipIfNoRevision?: false },
): Promise<V4Ack>;
// eslint-disable-next-line no-redeclare -- Implementation of the TypeScript overloads above.
export async function sendV4Command(
  server: ZcodeAcpServer,
  sessionId: string,
  type: string,
  payload: Record<string, unknown> = {},
  opts: V4CommandOptions & { skipIfNoRevision?: boolean } = {},
): Promise<V4Ack | undefined> {
  // A revision-guarded command without a watermark would go out bare, and
  // upstream rejects it with its own validation error (observed live on
  // `_zcode/queue/setAutoDrain` right after session/new): say so instead.
  if (opts.revision && !opts.skipIfNoRevision && !opts.revision()) {
    throw new RequestError(-32602, NOT_RESUMED);
  }
  const backend = await server.ensureBackend();
  for (let attempt = 0; ; attempt++) {
    const wm = opts.revision?.();
    if (opts.skipIfNoRevision && !wm) return undefined;
    const envelope = {
      commandId: opts.commandId ?? randomUUID(),
      clientId: "zcode-acp-server",
      sessionId,
      type,
      payload,
      issuedAt: Date.now(),
      ...(wm ? { baseRevision: wm.revision, baseLogEpoch: wm.logEpoch } : {}),
    };
    const resp = await backend.request(server.nextId(), "v4/command", envelope, COMMAND_TIMEOUT_MS);
    if (resp.error) {
      throw new V4CommandError(
        "fault.command.transport",
        resp.error.message ?? "v4 command failed",
      );
    }
    const ack = (resp.result ?? {}) as V4Ack;
    if (ack.status === "stale" && opts.revision && attempt < CAS_RETRIES) {
      await new Promise((r) => setTimeout(r, CAS_RETRY_DELAY_MS));
      continue;
    }
    if (ack.status === "noop" && opts.noopOk) return ack;
    if (ack.status !== "accepted") {
      throw new V4CommandError(
        ack.reasonCode ?? `fault.command.${ack.status}`,
        ack.message ?? `${type} ${ack.status}`,
      );
    }
    return ack;
  }
}

/** How the V2 face asks for delivery (mirrors the client's `_meta.zcode`). */
export interface V4PromptSend {
  /** Omitted: upstream routes by the session's follow-up mode. */
  requestedDelivery?: "startNow" | "queue" | "guide";
  heldQueueDisposition?: "clearQueueAndSend" | "keepQueueAndSend";
  expectedHeldQueueItemIds?: string[];
}

export type V4PromptOutcome =
  | { kind: "started"; commandId: string }
  | { kind: "queued"; commandId: string; queueItemId: string }
  | { kind: "guided"; commandId: string };

/**
 * Submit one prompt through v4 `sendText`. Admission is atomic upstream: the
 * ACK says whether the input started a turn, joined the queue, or was guided
 * into the running turn. A rejection throws (held queue without a disposition
 * → `heldQueueDispositionRequired`, see the probes note).
 */
export async function submitV4Prompt(
  server: ZcodeAcpServer,
  zcodeSid: string,
  text: string,
  send: V4PromptSend,
  requestedCommandId: string = randomUUID(),
): Promise<V4PromptOutcome> {
  const ack = await sendV4Command(
    server,
    zcodeSid,
    "sendText",
    {
      text,
      ...(send.requestedDelivery ? { requestedDelivery: send.requestedDelivery } : {}),
      ...(send.heldQueueDisposition ? { heldQueueDisposition: send.heldQueueDisposition } : {}),
      ...(send.expectedHeldQueueItemIds
        ? { expectedHeldQueueItemIds: send.expectedHeldQueueItemIds }
        : {}),
    },
    { commandId: requestedCommandId },
  );
  const result = ack.result as { type?: string; delivery?: string; inputId?: string } | undefined;
  const commandId = result?.inputId ?? ack.commandId;
  if (result?.type === "inputAccepted") {
    if (result.delivery === "queue") {
      return { kind: "queued", commandId, queueItemId: `queue_${commandId}` };
    }
    if (result.delivery === "guide") return { kind: "guided", commandId };
    return { kind: "started", commandId };
  }
  throw new V4CommandError(
    "fault.command.unexpectedAck",
    `sendText answered ${JSON.stringify(result ?? null)}`,
  );
}
