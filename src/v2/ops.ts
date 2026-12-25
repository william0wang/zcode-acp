/**
 * V2 face session operations (ADR-0039 B9): list, archive, fork.
 *
 * Kept thin on purpose — the product clients browse sessions through the
 * hub's REST surface; these exist so the protocol face is complete under the
 * capabilities it advertises (`session/list` is V2 baseline, the archive
 * capability implies its filter, `session/fork` carries the fork cursors).
 */

import type * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { RequestError } from "@agentclientprotocol/sdk/unstable";

import { readArchiveFlags, setSessionArchived } from "../archive-store.js";
import { buildConfigOptions, configPublishedWhileSaving } from "../config/options.js";
import { clearClosedSessionIds } from "../closed-sessions.js";
import { ZCODE_KIND } from "../engines/registry.js";
import { fork } from "../handlers/extensions.js";
import { listSessions } from "../handlers/session.js";
import { renameSessionCore } from "../handlers/session-titles.js";
import { closeSessionV2 } from "./session.js";
import type { ClientHandle } from "../remote/client-handle.js";
import type { ZcodeAcpServer } from "../server.js";
import { log } from "../utils.js";
import type { CommandList } from "./app.js";
import { emitV2 } from "./state.js";
import { projectCommand, projectConfigOption, type WireUpdate } from "./project.js";
import { attachV4Conversation } from "./tools.js";

/** One page on the V2 wire. */
const LIST_PAGE_SIZE = 50;

/** The V2 command list for a session answer (new / resume / fork). */
export function commandList(allCommands: CommandList): v2.AvailableCommand[] {
  return allCommands.map(
    (c) =>
      projectCommand({
        name: c.name,
        description: c.description,
        ...(c.input ? { input: c.input } : {}),
      }) as v2.AvailableCommand,
  );
}

/** `session/list`: the shared listing with the archive filter and V2 rows. */
export async function listSessionsV2(
  server: ZcodeAcpServer,
  params: v2.ListSessionsRequest,
): Promise<v2.ListSessionsResponse> {
  let offset = 0;
  if (params.cursor !== null && params.cursor !== undefined) {
    const match = typeof params.cursor === "string" ? /^offset_(\d+)$/.exec(params.cursor) : null;
    offset = Number(match?.[1]);
    if (!Number.isSafeInteger(offset)) {
      throw new RequestError(-32602, "invalid session/list cursor");
    }
  }
  // The backend accepts a limit but no offset and otherwise returns just 50 stored sessions.
  // Archive filtering and timestamp ties can both move rows across that boundary.
  const result = await listSessions(
    server,
    { cwd: params.cwd ?? undefined },
    Number.MAX_SAFE_INTEGER,
  );
  const filter = params.archived ?? "exclude";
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
      } as v2.SessionInfo;
    })
    .filter((s) =>
      filter === "include" ? true : filter === "only" ? s.archived === true : s.archived !== true,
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
    ...(nextOffset < sessions.length
      ? { nextCursor: `offset_${nextOffset}` as v2.SessionListCursor }
      : {}),
  };
}

/**
 * `session/archive` / `session/unarchive`: the flag, plus — on archive — the
 * close a client's "archive" gesture implies (the work stops when nobody
 * else holds the conversation). Repeating either succeeds; an unknown session
 * answers -32002.
 */
export async function archiveSessionV2(
  server: ZcodeAcpServer,
  params: v2.ArchiveSessionRequest,
  handle: ClientHandle,
  archive: boolean,
): Promise<v2.ArchiveSessionResponse> {
  const acpSid = params.sessionId;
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
    await closeSessionV2(server, { sessionId: acpSid }, handle);
  } else {
    // Unarchiving re-opens the view this connection had before archiving, and
    // the conversation itself: the archive's retirement stamp would refuse
    // its next automatic load.
    for (const sid of server.sessionAliases(acpSid)) handle.closed.delete(sid);
    clearClosedSessionIds([...server.sessionAliases(acpSid), zcodeSid]);
    await emitV2(server, acpSid, {
      sessionUpdate: "session_info_update",
      _meta: { zcode: { archived: false } },
    });
  }
  log(`session/${archive ? "archive" : "unarchive"} [v2]: ${acpSid.slice(0, 8)}`);
  return {};
}

/**
 * `session/fork`: the shared fork behind a V2 answer. A `cursorId` is one of
 * the `cursor_update`s the bridge announced on the session (`after:<message
 * id>`): the fork's history is the source's history through that message.
 */
export async function forkV2(
  server: ZcodeAcpServer,
  params: v2.ForkSessionRequest,
  handle: ClientHandle,
  allCommands: CommandList,
): Promise<v2.ForkSessionResponse> {
  let target: Record<string, unknown> | undefined;
  if (params.cursorId) {
    const match = /^after:(.+)$/.exec(params.cursorId);
    if (!match) {
      throw new RequestError(-32602, `unknown cursor: ${params.cursorId}`);
    }
    target = { kind: "message", messageId: match[1] };
  }
  const writes: Promise<void>[] = [];
  const result = (await fork(
    server,
    {
      sessionId: params.sessionId,
      ...(target ? { target } : {}),
      ...(params.mcpServers ? { mcpServers: params.mcpServers } : {}),
    },
    writes,
  )) as { forkedSessionId?: string };
  const forkedId = result.forkedSessionId;
  if (!forkedId) throw new RequestError(-32603, "fork returned no session");
  handle.attached.add(forkedId);
  await attachV4Conversation(server, forkedId);
  const options = await buildConfigOptions(server, forkedId, undefined).catch(() => []);
  const latest = await configPublishedWhileSaving(server, forkedId, writes);
  return {
    sessionId: forkedId,
    configOptions: (latest ?? options).map(projectConfigOption) as never,
    availableCommands: commandList(allCommands),
  };
}

/**
 * `session/set_title`: the shared rename behind a V2 answer. The standard
 * forbids refusing a session merely because this connection does not hold
 * it, so any session this bridge knows is renamed; an unknown one answers
 * -32002, a title that normalizes to nothing -32602. The title is stored
 * before the answer (see renameSessionCore).
 */
export async function setSessionTitleV2(
  server: ZcodeAcpServer,
  params: v2.SetSessionTitleRequest,
): Promise<v2.SetSessionTitleResponse> {
  const acpSid = params.sessionId;
  const known =
    server.sessionMap.has(acpSid) ||
    server.acpSidByZcodeSid.has(acpSid) ||
    server.pendingSessions.has(acpSid);
  if (!known) {
    throw new RequestError(-32002, `session not found: ${acpSid}`, { sessionId: acpSid });
  }
  if (typeof params.title !== "string" || !params.title.trim()) {
    throw new RequestError(-32602, "set_title requires a non-empty title");
  }
  try {
    return await renameSessionCore(server, acpSid, params.title);
  } catch (e) {
    throw new RequestError(-32602, e instanceof Error ? e.message : String(e));
  }
}

/** The cursor a fork may target after a user message (announced with every one). */
export function userMessageCursor(
  messageId: string,
): WireUpdate & { sessionUpdate: "cursor_update" } {
  return {
    sessionUpdate: "cursor_update",
    cursorId: `after:${messageId}`,
    anchor: { type: "user_message", messageId: messageId as v2.MessageId, position: "after" },
    capabilities: { fork: {} },
  };
}

/** `session/rewind`'s cursor before a user message: the cut removes that message and all after it. */
export function rewindCursorId(messageId: string): string {
  return `before:${messageId}`;
}

/** The user message a rewind cursor cuts before; undefined for any other cursor id. */
export function rewindCursorMessageId(cursorId: string): string | undefined {
  return /^before:(.+)$/.exec(cursorId)?.[1];
}

/**
 * The cursor `session/rewind` targets before a user message. Announced for
 * the latest user message alone — the backend edits the latest user query
 * only — and read by the connections that declared `capabilities.session.rewind`.
 */
export function userRewindCursor(
  messageId: string,
): WireUpdate & { sessionUpdate: "cursor_update" } {
  return {
    sessionUpdate: "cursor_update",
    cursorId: rewindCursorId(messageId),
    anchor: { type: "user_message", messageId: messageId as v2.MessageId, position: "before" },
    capabilities: { rewind: {} },
  };
}

/** A later `cursor_update` that takes a cursor's rewind capability back. */
export function clearRewindCursor(
  cursorId: string,
): WireUpdate & { sessionUpdate: "cursor_update" } {
  return { sessionUpdate: "cursor_update", cursorId, capabilities: { rewind: null } };
}
