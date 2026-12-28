/**
 * Face-neutral session lifecycle cores shared by the ACP V1 and V2 faces:
 * `session/close`, `session/archive`, `session/unarchive`,
 * `session/set_title` and the archive filter of `session/list`.
 *
 * A lifecycle operation acts on behalf of ONE connection: a V2 ClientHandle
 * keeps the connection's view in its attached/closed sets, a V1 connection
 * only holds registry attachments. `LifecycleConnection` is that difference;
 * holder checks compare connections by their stable connection root.
 */

import type * as acp from "@agentclientprotocol/sdk/unstable";
import { RequestError } from "@agentclientprotocol/sdk/unstable";

import { readArchiveFlags, setSessionArchived } from "../archive-store.js";
import { clearClosedSessionIds } from "../closed-sessions.js";
import { ZCODE_KIND } from "../engines/registry.js";
import type { ClientHandle } from "../remote/client-handle.js";
import { announceSessionClosed, retireSession } from "../remote/session-close-endpoint.js";
import type { ZcodeAcpServer } from "../server.js";
import { clientConnectionRoot, log } from "../utils.js";
import { forgetBackground } from "../v2/background.js";
import { forgetPendingRewind } from "../v2/pending-rewind.js";
import { releaseV4Conversation } from "../v2/queue.js";
import { emitV2 } from "../v2/state.js";
import { listSessions } from "./session.js";
import { renameSessionCore } from "./session-titles.js";
import { forgetTokenUsage } from "./token-usage.js";

/** One page on the session/list wire. */
const LIST_PAGE_SIZE = 50;

/** The requesting connection's view of the sessions it opened. */
export interface LifecycleConnection {
  /** The handler's client context (V1 AgentContext or V2 ClientHandle). */
  readonly client: unknown;
  /** The connection stops viewing `sid` (V2 mutes further sends for it). */
  closeView(sid: string): void;
  /** Clear a closed view of `sid` (V2 only; V1 tracks no closed set). */
  reopenClosed(sid: string): void;
}

/** The V2 handle behind a lifecycle call. */
export function v2LifecycleConnection(handle: ClientHandle): LifecycleConnection {
  return {
    client: handle,
    closeView: (sid) => {
      handle.attached.delete(sid);
      handle.closed.add(sid);
    },
    reopenClosed: (sid) => {
      handle.closed.delete(sid);
    },
  };
}

/** The V1 connection behind a lifecycle call: the registry's attachments only. */
export function v1LifecycleConnection(
  server: ZcodeAcpServer,
  cx: acp.AgentContext,
): LifecycleConnection {
  return {
    client: cx,
    closeView: (sid) => server.clients.detach(cx, sid),
    reopenClosed: () => {},
  };
}

function sameConnection(a: unknown, b: unknown): boolean {
  const root = clientConnectionRoot(b);
  return root !== undefined ? clientConnectionRoot(a) === root : a === b;
}

/**
 * `session/close`: this connection's view of the session ends. The work stops
 * only when no other connection — either face — still holds the conversation:
 * then it is retired exactly like the hub's close endpoint. Closing an unknown
 * session succeeds. Returns whether the session was retired.
 */
export async function closeSessionCore(
  server: ZcodeAcpServer,
  acpSid: string,
  conn: LifecycleConnection,
): Promise<{ retired: boolean }> {
  // Closing a non-owner alias of a live conversation (e.g. a history indexer
  // that loaded the conversation under its backend `sess_*` id and now closes
  // it) must only detach that alias view — retiring the conversation would
  // cancel the in-flight turn owned by another alias on the same connection.
  const liveZcodeSid = server.resolveSid(acpSid);
  const liveTurnAliases =
    liveZcodeSid === undefined
      ? []
      : [...server.pendingTurns.values()]
          .filter((t) => t.zcodeSid === liveZcodeSid && typeof t.acpSid === "string")
          .map((t) => t.acpSid as string);
  if (liveTurnAliases.length > 0 && !liveTurnAliases.includes(acpSid)) {
    conn.closeView(acpSid);
    const owners = liveTurnAliases.map((sid) => sid.slice(0, 8)).join(",");
    log(
      `session/close: ${acpSid.slice(0, 8)} is a non-owner alias of a live conversation ` +
        `(turn owner ${owners}) — detach only`,
    );
    return { retired: false };
  }
  const aliases = server.sessionAliases(acpSid);
  for (const sid of aliases) conn.closeView(sid);
  const others = server.clients.holdersOf(aliases).filter((cx) => !sameConnection(cx, conn.client));
  if (others.length > 0) {
    log(`session/close: ${acpSid.slice(0, 8)} still held by ${others.length} connection(s)`);
    return { retired: false };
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
  if ("error" in outcome) return { retired: false };
  const zcodeSid = server.resolveSid(acpSid);
  if (zcodeSid) {
    server.v2.forget(zcodeSid);
    forgetBackground(zcodeSid);
    forgetTokenUsage(server, zcodeSid);
    forgetPendingRewind(server, zcodeSid);
    await releaseV4Conversation(server, zcodeSid).catch(() => undefined);
  }
  await announceSessionClosed(server, outcome);
  return { retired: true };
}

/**
 * `session/archive` / `session/unarchive`: the flag, plus — on archive — the
 * close a client's "archive" gesture implies (the work stops when nobody else
 * holds the conversation). Repeating either succeeds; an unknown session
 * answers -32002.
 */
export async function archiveSessionCore(
  server: ZcodeAcpServer,
  acpSid: string,
  conn: LifecycleConnection,
  archive: boolean,
): Promise<void> {
  const zcodeSid = server.resolveSid(acpSid) ?? acpSid;
  if (!server.sessionMap.has(acpSid) && !server.acpSidByZcodeSid.has(acpSid)) {
    throw new RequestError(-32002, `session not found: ${acpSid}`, { sessionId: acpSid });
  }
  if (!(await setSessionArchived(zcodeSid, archive))) {
    throw new RequestError(-32603, "archive store unavailable", { sessionId: acpSid });
  }
  if (archive) {
    // Announced before the close: the close ends this connection's view of
    // the session, and the client needs to learn why it ended.
    await emitV2(server, acpSid, {
      sessionUpdate: "session_info_update",
      _meta: { zcode: { archived: true } },
    });
    await closeSessionCore(server, acpSid, conn);
  } else {
    // Unarchiving re-opens the view this connection had before archiving, and
    // the conversation itself: the archive's retirement stamp would refuse
    // its next automatic load.
    for (const sid of server.sessionAliases(acpSid)) conn.reopenClosed(sid);
    clearClosedSessionIds([...server.sessionAliases(acpSid), zcodeSid]);
    await emitV2(server, acpSid, {
      sessionUpdate: "session_info_update",
      _meta: { zcode: { archived: false } },
    });
  }
  log(`session/${archive ? "archive" : "unarchive"}: ${acpSid.slice(0, 8)}`);
}

/**
 * `session/set_title`: the shared rename. The standard forbids refusing a
 * session merely because this connection does not hold it, so any session
 * this bridge knows is renamed; an unknown one answers -32002, a title that
 * normalizes to nothing -32602. The title is stored before the answer (see
 * renameSessionCore).
 */
export async function setSessionTitleCore(
  server: ZcodeAcpServer,
  acpSid: string,
  rawTitle: string,
): Promise<{ title: string }> {
  const known =
    server.sessionMap.has(acpSid) ||
    server.acpSidByZcodeSid.has(acpSid) ||
    server.pendingSessions.has(acpSid);
  if (!known) {
    throw new RequestError(-32002, `session not found: ${acpSid}`, { sessionId: acpSid });
  }
  if (typeof rawTitle !== "string" || !rawTitle.trim()) {
    throw new RequestError(-32602, "set_title requires a non-empty title");
  }
  try {
    return await renameSessionCore(server, acpSid, rawTitle);
  } catch (e) {
    throw new RequestError(-32602, e instanceof Error ? e.message : String(e));
  }
}

export type SessionArchiveFilter = "exclude" | "include" | "only";

/** Validate a `session/list` `archived` value; omitted/null mean exclude. */
export function parseSessionArchiveFilter(raw: unknown): SessionArchiveFilter {
  if (raw === undefined || raw === null) return "exclude";
  if (raw === "exclude" || raw === "include" || raw === "only") return raw;
  throw new RequestError(-32602, `unsupported session/list archived filter: ${String(raw)}`);
}

export interface ArchivedSessionInfo {
  sessionId: string;
  cwd: string;
  title?: string;
  updatedAt?: string;
  archived: boolean;
}

/**
 * `session/list`: the shared listing with the archive filter, the `archived`
 * flag on every row, a stable newest-first order and 50-row offset pages.
 */
export async function listArchivedSessions(
  server: ZcodeAcpServer,
  query: { cwd?: string | null; cursor?: string | null; filter: SessionArchiveFilter },
): Promise<{ sessions: ArchivedSessionInfo[]; nextCursor?: string }> {
  let offset = 0;
  if (query.cursor !== null && query.cursor !== undefined) {
    const match = typeof query.cursor === "string" ? /^offset_(\d+)$/.exec(query.cursor) : null;
    offset = Number(match?.[1]);
    if (!Number.isSafeInteger(offset)) {
      throw new RequestError(-32602, "invalid session/list cursor");
    }
  }
  // The backend accepts a limit but no offset and otherwise returns just 50 stored sessions.
  // Archive filtering and timestamp ties can both move rows across that boundary.
  const result = await listSessions(
    server,
    { cwd: query.cwd ?? undefined },
    Number.MAX_SAFE_INTEGER,
  );
  const rows = result.sessions as Array<{
    sessionId: string;
    cwd: string;
    title?: string;
    updatedAt?: string;
  }>;
  const isArchived = rows.length > 0 ? readArchiveFlags(ZCODE_KIND) : undefined;
  const sessions = rows
    .map((s) => {
      const sid = server.resolveSid(s.sessionId) ?? s.sessionId;
      const archived = typeof sid === "string" && sid.length > 0 && isArchived!(sid);
      return {
        sessionId: s.sessionId,
        cwd: s.cwd,
        ...(s.title !== undefined ? { title: s.title } : {}),
        ...(s.updatedAt !== undefined ? { updatedAt: s.updatedAt } : {}),
        archived,
      };
    })
    .filter((s) =>
      query.filter === "include"
        ? true
        : query.filter === "only"
          ? s.archived === true
          : s.archived !== true,
    );
  sessions.sort((a, b) => {
    const newestFirst = String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? ""));
    if (newestFirst) return newestFirst;
    if (a.sessionId === b.sessionId) return 0;
    return a.sessionId < b.sessionId ? -1 : 1;
  });
  const nextOffset = offset + LIST_PAGE_SIZE;
  return {
    sessions: sessions.slice(offset, nextOffset),
    ...(nextOffset < sessions.length ? { nextCursor: `offset_${nextOffset}` } : {}),
  };
}

/** V1 `session/close`: cancels the session's work when no other holder remains, then releases it. */
export async function closeSessionV1(
  server: ZcodeAcpServer,
  params: acp.CloseSessionRequest,
  cx: acp.AgentContext,
): Promise<acp.CloseSessionResponse> {
  await closeSessionCore(server, params.sessionId, v1LifecycleConnection(server, cx));
  return {};
}

/** V1 `session/archive` / `session/unarchive`. */
export async function archiveSessionV1(
  server: ZcodeAcpServer,
  params: acp.ArchiveSessionRequest | acp.UnarchiveSessionRequest,
  cx: acp.AgentContext,
  archive: boolean,
): Promise<acp.ArchiveSessionResponse> {
  await archiveSessionCore(server, params.sessionId, v1LifecycleConnection(server, cx), archive);
  return {};
}

/** V1 `session/set_title`. */
export async function setSessionTitleV1(
  server: ZcodeAcpServer,
  params: acp.SetSessionTitleRequest,
): Promise<acp.SetSessionTitleResponse> {
  return setSessionTitleCore(server, params.sessionId, params.title);
}

/** V1 `session/list`: official archive filter and `archived` rows. */
export async function listSessionsV1(
  server: ZcodeAcpServer,
  params: acp.ListSessionsRequest,
): Promise<acp.ListSessionsResponse> {
  const filter = parseSessionArchiveFilter(params.archived);
  const result = await listArchivedSessions(server, {
    cwd: params.cwd ?? undefined,
    cursor: params.cursor ?? undefined,
    filter,
  });
  return result;
}
