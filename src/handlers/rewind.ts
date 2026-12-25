/**
 * Rewind for the latest turn — edit-and-resend and regenerate (ADR-0012 in
 * zcode-acp-app) — mapped onto the v4 conversation commands `editUserQuery` /
 * `retryTurn` (spec: zcode-acp-app .zcode/docs/session-rewind-backend-
 * requirements.md). Served as the standard `session/rewind`: the cut is
 * recorded by `rewindSessionV2` and carried by the client's next
 * `session/prompt` as an edit or regenerate (`sendFusedRewind`).
 *
 * Upstream wire facts these handlers depend on (source-verified against
 * ~/Develop/NoBackup/ZCode @ 3.18.2):
 * - Both commands are CAS + row-targeting: the `v4/command` envelope MUST
 *   carry `baseRevision` AND `baseLogEpoch` (command.ts
 *   COMMANDS_REQUIRING_BASE_REVISION / ROW_TARGETING_COMMANDS; the inbox
 *   rejects a missing pair and answers `proto.staleRevision` /
 *   `proto.staleLogEpoch` / `proto.staleTarget` on drift). The read-only
 *   `v4/conversation/rowsRange` response carries both values (`atRevision` /
 *   `atLogEpoch`) plus the row projection — one read provides the target and
 *   the CAS pair atomically.
 * - Row addressing: a persisted message's `entityId` IS its store messageId
 *   (product-projection.ts `entityId = messageId ?? pendingInputId`;
 *   transcript-hydration.ts `entityId: String(message.info.id)`), i.e. the
 *   same id the bridge replays as `_meta.zcode.mid` / top-level `messageId`.
 *   A message's id is also carried by the turn's OTHER rows (4.0 opens a turn
 *   with a `turnHeader` under the user message's id; a reply's `reasoning`
 *   row carries the reply's id) — a handle is resolved by kind too
 *   (`rowsOfMessage`), never by the first id match (which made every edit on
 *   4.0 answer "only the latest user message can be edited").
 * - `editUserQuery` is latest-real-user-query only, `retryTurn` latest
 *   assistant row only (upstream guards `latestQueryEditOnly` /
 *   `latestAssistantRetryOnly`); the rows' `actions.canEdit` / `canRetry`
 *   flags are the same verdict the gateway will enforce, so refusing locally
 *   saves the round trip.
 * - A `blocked` edit (unsafe workspace rewind combination) rides an ACCEPTED
 *   ack as `result.disposition: "blocked"` — checked explicitly below.
 * - `rewindSessionV2` records the cut and the client's next `session/prompt`
 *   carries it as the edit — that turn loop owns the replacement turn (the
 *   backend starts it, but the loop is the one that streams it back).
 */

import { randomUUID } from "node:crypto";

import type * as acp from "@agentclientprotocol/sdk/unstable";
import { RequestError } from "@agentclientprotocol/sdk/unstable";
import type * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";

import type { ZcodeMessage } from "../backend/types.js";
import { rewindCursorMessageId } from "../v2/ops.js";
import {
  forgetPendingRewind,
  type PendingRewind,
  pendingRewindOf,
  setPendingRewind,
} from "../v2/pending-rewind.js";
import { emitV2 } from "../v2/state.js";
import { ProjectionDiffer } from "../translators/projection-differ.js";
import type { ZcodeAcpServer } from "../server.js";
import { log, warn } from "../utils.js";
import { fetchMessages } from "./replay.js";
import { cancel, ensureRealSession } from "./session.js";

/** v4/command budget — the edit path includes a preempt stop barrier (the
 * backend waits for a running turn to unwind) before the rewind cut and
 * admission, so this is deliberately longer than steering's admission ack. */
const REWIND_COMMAND_TIMEOUT_MS = 60_000;

/** rowsRange tail window. The editable/retryable rows are latest-only, so the
 * last window (no beforeRowId cursor) always contains them; 200 is the
 * protocol max (PROTOCOL_V4_LIMITS.rowsRangeMaxLimit). */
const ROWS_RANGE_LIMIT = 200;

/** One stale-retry: the rowsRange read and the command admission race every
 * other writer (a notification turn, a concurrent client) — a single refresh
 * covers the realistic contention; more would just burn CAS round trips. */
const REWIND_STALE_RETRIES = 1;

interface RewindRow {
  rowId: number;
  entityId: string;
  kind: string;
  canEdit: boolean;
  canRetry: boolean;
}

interface RowsRangeSnapshot {
  rows: RewindRow[];
  atRevision: number;
  atLogEpoch: string;
}

/** Upstream ack shape (commandAckSchema) — only the fields the bridge reads. */
interface RewindAck {
  status?: string;
  reasonCode?: string;
  message?: string;
  result?: { type?: string; disposition?: string; reasonCode?: string };
}

/**
 * Read the conversation row projection's tail window. Read-only, stateless,
 * resend-safe upstream; a backend without the v4 face answers -32601 (older
 * than desktop 3.14.3 — the first tag whose source tree carries the command
 * set), which surfaces as a clean error to the caller.
 */
async function fetchRowsRange(
  server: ZcodeAcpServer,
  zcodeSid: string,
): Promise<RowsRangeSnapshot> {
  const backend = await server.ensureBackend();
  const resp = await backend.request(
    server.nextId(),
    "v4/conversation/rowsRange",
    { sessionId: zcodeSid, limit: ROWS_RANGE_LIMIT },
    15_000,
  );
  if (resp.error) {
    throw new RequestError(
      -32603,
      `rewind unavailable on this backend: ${resp.error.message ?? "rowsRange rejected"}`,
    );
  }
  const result = (resp.result ?? {}) as {
    rows?: Array<Record<string, unknown>>;
    atRevision?: unknown;
    atLogEpoch?: unknown;
  };
  if (typeof result.atRevision !== "number" || typeof result.atLogEpoch !== "string") {
    throw new RequestError(-32603, "rewind unavailable: rowsRange answered an unknown shape");
  }
  const rows: RewindRow[] = (result.rows ?? []).flatMap((raw) => {
    const rowId = raw["rowId"];
    const entityId = raw["entityId"];
    if (typeof rowId !== "number" || typeof entityId !== "string" || !entityId) return [];
    const actions = (raw["actions"] ?? {}) as Record<string, unknown>;
    return [
      {
        rowId,
        entityId,
        kind: typeof raw["kind"] === "string" ? raw["kind"] : "",
        canEdit: actions["canEdit"] === true,
        canRetry: actions["canRetry"] === true,
      },
    ];
  });
  return { rows, atRevision: result.atRevision, atLogEpoch: result.atLogEpoch };
}

function rowNotFound(messageId: string): RequestError {
  return new RequestError(
    -32602,
    `message ${messageId} not found in the current conversation (it may already have been rewound away)`,
  );
}

/**
 * The history as a pending rewind leaves it: everything before the rewound
 * message. A message the store no longer lists cuts nothing — the next
 * prompt's edit refuses then, and the view heals with it.
 */
export function cutAtPendingRewind(
  server: ZcodeAcpServer,
  zcodeSid: string,
  messages: ZcodeMessage[],
): ZcodeMessage[] {
  const pending = pendingRewindOf(server, zcodeSid);
  if (!pending) return messages;
  const index = messages.findIndex((m) => m.info?.id === pending.messageId);
  return index < 0 ? messages : messages.slice(0, index);
}

/** Every row of the message a client handle names. A turn's rows share the
 * entityId of the message they belong to — 4.0 leads a turn with a
 * `turnHeader` row under the user message's id, and a reply's reasoning row
 * carries the reply's id — so a handle is addressed by kind too, never by
 * the first id match. */
function rowsOfMessage(snapshot: RowsRangeSnapshot, messageId: string): RewindRow[] {
  return snapshot.rows.filter((r) => r.entityId === messageId);
}

/** The edit target: the userInput row whose entityId is the client-supplied
 * message handle, and which the projection still marks editable. */
function resolveEditRow(snapshot: RowsRangeSnapshot, messageId: string): RewindRow {
  const own = rowsOfMessage(snapshot, messageId);
  if (own.length === 0) throw rowNotFound(messageId);
  const row = own.find((r) => r.kind === "userInput");
  if (!row || !row.canEdit) {
    throw new RequestError(
      -32602,
      "only the latest user message can be edited (backend guard: guard.actionUnavailable)",
    );
  }
  return row;
}

/** The first retryable assistant row after row `from` (the array's order is
 * the conversation's): the reply a regenerate re-runs, or none. */
function retryableRowAfter(snapshot: RowsRangeSnapshot, from: number): RewindRow | undefined {
  for (let i = from + 1; i < snapshot.rows.length; i++) {
    const row = snapshot.rows[i];
    if (row.kind === "assistantText" && row.canRetry) return row;
  }
  return undefined;
}

/** The text of the user message a rewind names, or null when it cannot be read. */
async function rewoundText(
  server: ZcodeAcpServer,
  zcodeSid: string,
  messageId: string,
): Promise<string | null> {
  try {
    const messages = await fetchMessages(server, zcodeSid);
    const parts = messages.find((m) => m.info?.id === messageId)?.parts ?? [];
    return parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("");
  } catch (e) {
    warn(
      `session/rewind: the rewound message's text could not be read (${
        e instanceof Error ? e.message : String(e)
      }) — its prompt is an edit`,
    );
    return null;
  }
}

/** Send one v4 rewind command envelope and classify the ack. Returns the
 * accepted ack, throws a RequestError carrying the backend's message
 * verbatim, or returns null on a CAS-stale verdict (caller refreshes). */
async function sendRewindCommand(
  server: ZcodeAcpServer,
  zcodeSid: string,
  type: "editUserQuery" | "retryTurn",
  payload: Record<string, unknown>,
  baseRevision: number,
  baseLogEpoch: string,
): Promise<RewindAck | null> {
  const backend = await server.ensureBackend();
  const envelope = {
    commandId: randomUUID(),
    clientId: "zcode-acp-server",
    sessionId: zcodeSid,
    baseRevision,
    baseLogEpoch,
    type,
    payload,
    issuedAt: Date.now(),
  };
  const resp = await backend.request(
    server.nextId(),
    "v4/command",
    envelope,
    REWIND_COMMAND_TIMEOUT_MS,
  );
  if (resp.error) {
    throw new RequestError(-32603, `rewind failed: ${resp.error.message ?? "unknown error"}`);
  }
  const ack = (resp.result ?? {}) as RewindAck;
  if (ack.status === "stale") return null;
  if (ack.status !== "accepted") {
    const detail = ack.message ?? ack.reasonCode ?? ack.status ?? "not accepted";
    throw new RequestError(-32603, `rewind rejected by backend: ${detail}`);
  }
  if (ack.result?.type === type && ack.result.disposition === "blocked") {
    // Upstream still answers `accepted` for a blocked workspace-rewind
    // combination — surface it as the failure it is.
    const detail = ack.result.reasonCode ?? ack.reasonCode ?? "blocked";
    throw new RequestError(-32603, `rewind blocked by backend: ${detail}`);
  }
  return ack;
}

/**
 * Post-rewind re-baseline (best-effort): the store history was rewritten in
 * place — the discarded branch is gone. Seed the hydration watermark like
 * fork does (entry presence = observed-settled, so the client-triggered
 * reload's replay read skips the generation's settle poll), and re-anchor the
 * projection differ: its `historyAnchor` may point into the discarded branch,
 * and a gone `afterMessageId` cursor makes the backend answer the FULL store
 * (fetchMessages), so the next turn's diff would needlessly scan it all.
 */
async function rebaseAfterRewind(server: ZcodeAcpServer, zcodeSid: string): Promise<void> {
  server.hydrationWatermark.set(zcodeSid, 0);
  // Ensure a differ exists (the rewind may be the first action on a freshly
  // attached session) — same as the compact path — so the anchor is correct
  // for the next turn even though no bridge turn ever ran here.
  let differ = server.differs.get(zcodeSid);
  if (!differ) {
    differ = new ProjectionDiffer();
    server.differs.set(zcodeSid, differ);
  }
  differ.resetTurn();
  // Rewind rebuilds the client transcript from the rewound store: the
  // live-delivery record describes text the OLD branch delivered, and keeping
  // it would suppress the re-delivery the rewind is asking for.
  differ.resetLiveDelivery();
  try {
    const messages = await fetchMessages(server, zcodeSid);
    if (messages.length > 0) differ.markSeen(messages);
  } catch (e) {
    warn(
      `rewind: differ re-baseline read failed (ignored): ${
        e instanceof Error ? e.message : String(e)
      }`,
    );
  }
}

/** What one rewind command wants sent, resolved against a fresh row snapshot. */
interface RewindRequest {
  type: "editUserQuery" | "retryTurn";
  payload: Record<string, unknown>;
  /** The mid that was rewound (reported back to the client). */
  rewoundMessageId: string;
}

/**
 * `session/rewind {sessionId, cursorId}` — the standard V2 rewind. The only
 * cursor that advertises it is `before:<message id>` of the latest user
 * message, the one row the backend edits. The verdict the next prompt's edit
 * gets is read first, so a cursor that is no longer rewindable answers -32602
 * and cancels nothing; then foreground work stops as `session/cancel` would,
 * the cut is recorded for the client's next prompt, and `session_rewound`
 * reaches every holder that declared `capabilities.session.rewind` before the
 * answer. No listener claim: no turn starts here.
 */
export async function rewindSessionV2(
  server: ZcodeAcpServer,
  params: v2.RewindSessionRequest,
): Promise<v2.RewindSessionResponse> {
  const messageId = rewindCursorMessageId(params.cursorId);
  if (!messageId) {
    throw new RequestError(-32602, `unknown cursor: ${params.cursorId}`);
  }
  const acpSid = params.sessionId;
  const zcodeSid = await ensureRealSession(server, acpSid);
  const snapshot = await fetchRowsRange(server, zcodeSid);
  const row = resolveEditRow(snapshot, messageId);
  const text = await rewoundText(server, zcodeSid, messageId);
  // Recorded BEFORE the cancel: the stopped turn's settle-time drain nudge
  // reads the registry and stands down (nudgeV4QueueDrain) — a queued item
  // must not run on the branch this rewind is about to cut, or the edit
  // refuses and the prompt fails with `rewindLost`.
  setPendingRewind(server, zcodeSid, {
    messageId,
    cursorId: params.cursorId,
    text,
    // The reply a regenerate re-runs, when the rewound turn already gave one.
    retry: retryableRowAfter(snapshot, snapshot.rows.indexOf(row))?.entityId ?? null,
  });
  try {
    await cancel(server, { sessionId: acpSid } as acp.CancelNotification);
  } catch (e) {
    forgetPendingRewind(server, zcodeSid);
    throw e;
  }
  await emitV2(server, acpSid, { sessionUpdate: "session_rewound", cursorId: params.cursorId });
  log(
    `session/rewind [v2]: ${acpSid.slice(0, 8)} before ${messageId.slice(-8)} — the next prompt carries the edit`,
  );
  return {};
}

/**
 * The edit a pending rewind fuses into a prompt: the text replaces the
 * rewound user message and the backend starts the replacement turn, which the
 * caller's loop then runs. Returns at admission with the cut spent and the
 * differ re-baselined.
 *
 * A prompt carrying the rewound message's own text is the regenerate — the
 * standard has no command of its own for it — and is sent as a `retryTurn`
 * command: the backend re-runs the turn with its original input, attachments
 * included, where an edit could carry the text alone. A turn that gave no
 * reply yet has nothing to retry and is edited instead.
 *
 * A refusal leaves nothing pending: the conversation changed after the rewind
 * (a notification turn, another writer), and the prompt fails with
 * `rewindLost` — appended, it would land behind a branch the client has cut.
 */
export async function sendFusedRewind(
  server: ZcodeAcpServer,
  zcodeSid: string,
  pending: PendingRewind,
  newText: string,
): Promise<void> {
  const retry =
    pending.text !== null && pending.text.trim() === newText.trim() ? pending.retry : null;
  try {
    for (let attempt = 0; ; attempt++) {
      const snapshot = await fetchRowsRange(server, zcodeSid);
      const row = resolveEditRow(snapshot, pending.messageId);
      const reply = retry ? snapshot.rows.find((r) => r.entityId === retry) : undefined;
      const request: RewindRequest = reply
        ? {
            type: "retryTurn",
            payload: { target: { rowId: reply.rowId, entityId: reply.entityId } },
            rewoundMessageId: pending.messageId,
          }
        : {
            type: "editUserQuery",
            payload: {
              target: { rowId: row.rowId, entityId: row.entityId },
              newText,
              workspaceMode: "preserve",
            },
            rewoundMessageId: pending.messageId,
          };
      const ack = await sendRewindCommand(
        server,
        zcodeSid,
        request.type,
        request.payload,
        snapshot.atRevision,
        snapshot.atLogEpoch,
      );
      if (ack) {
        setPendingRewind(server, zcodeSid, null);
        log(`rewind ${request.type} (fused) → accepted (rewound ${pending.messageId.slice(-8)})`);
        await rebaseAfterRewind(server, zcodeSid);
        return;
      }
      if (attempt >= REWIND_STALE_RETRIES) {
        throw new Error("rewind rejected by backend: conversation kept changing (stale)");
      }
      log(`rewind ${request.type} (fused) → stale projection, refreshing target and retrying`);
    }
  } catch (e) {
    forgetPendingRewind(server, zcodeSid);
    throw new RequestError(
      -32603,
      `the rewound message can no longer be edited (${
        e instanceof Error ? e.message : String(e)
      }) — reload the session`,
      { type: "zcode_prompt_failed", reasonCode: "rewindLost" },
    );
  }
}
