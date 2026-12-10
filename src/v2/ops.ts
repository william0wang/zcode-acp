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

import { buildConfigOptions } from "../config/options.js";
import { fork } from "../handlers/extensions.js";
import { clearClosedSessionIds } from "../closed-sessions.js";
import { closeSessionV2 } from "./session.js";
import { listSessions } from "../handlers/session.js";
import { isArchivedSession, setSessionArchived } from "../archive-store.js";
import type { ClientHandle } from "../remote/client-handle.js";
import type { ZcodeAcpServer } from "../server.js";
import { log } from "../utils.js";
import type { CommandList } from "./app.js";
import { emitV2 } from "./state.js";
import { projectCommand, projectConfigOption, type WireUpdate } from "./project.js";
import { attachV4Conversation } from "./tools.js";

/** One page of `session/list` (upstream pages at 50). */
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
  const result = await listSessions(server, { cwd: params.cwd ?? undefined } as never);
  const filter = params.archived ?? "exclude";
  const sessions = (result.sessions as Array<{ sessionId: string; cwd: string; title?: string; updatedAt?: string }>)
    .map((s) => {
      const archived = isArchivedSession(server.resolveSid(s.sessionId) ?? s.sessionId);
      return {
        sessionId: s.sessionId,
        cwd: s.cwd,
        ...(s.title !== undefined ? { title: s.title } : {}),
        ...(s.updatedAt !== undefined ? { updatedAt: s.updatedAt } : {}),
        archived,
      } as v2.SessionInfo;
    })
    .filter((s) => (filter === "include" ? true : filter === "only" ? s.archived === true : s.archived !== true));
  // Newest first; one page, the rest behind an opaque cursor.
  sessions.sort((a, b) => String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? "")));
  const page = sessions.slice(0, LIST_PAGE_SIZE);
  return {
    sessions: page,
    ...(sessions.length > LIST_PAGE_SIZE
      ? { nextCursor: `offset_${LIST_PAGE_SIZE}` as v2.SessionListCursor }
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
  const result = (await fork(server, {
    sessionId: params.sessionId,
    ...(target ? { target } : {}),
    ...(params.mcpServers ? { mcpServers: params.mcpServers } : {}),
  })) as { forkedSessionId?: string };
  const forkedId = result.forkedSessionId;
  if (!forkedId) throw new RequestError(-32603, "fork returned no session");
  handle.attached.add(forkedId);
  await attachV4Conversation(server, forkedId);
  const options = await buildConfigOptions(server, forkedId, undefined).catch(() => []);
  return {
    sessionId: forkedId,
    configOptions: options.map(projectConfigOption) as never,
    availableCommands: commandList(allCommands),
  };
}

/** The cursor a fork may target after a user message (announced with every one). */
export function userMessageCursor(messageId: string): WireUpdate & { sessionUpdate: "cursor_update" } {
  return {
    sessionUpdate: "cursor_update",
    cursorId: `after:${messageId}`,
    anchor: { type: "user_message", messageId: messageId as v2.MessageId, position: "after" },
    capabilities: { fork: {} },
  };
}
