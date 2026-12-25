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

import { buildConfigOptions, configPublishedWhileSaving } from "../config/options.js";
import { fork } from "../handlers/extensions.js";
import {
  archiveSessionCore,
  listArchivedSessions,
  setSessionTitleCore,
  v2LifecycleConnection,
  type SessionArchiveFilter,
} from "../handlers/session-lifecycle.js";
import type { ClientHandle } from "../remote/client-handle.js";
import type { ZcodeAcpServer } from "../server.js";
import type { CommandList } from "./app.js";
import { projectCommand, projectConfigOption, type WireUpdate } from "./project.js";
import { attachV4Conversation } from "./tools.js";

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
  const result = await listArchivedSessions(server, {
    cwd: params.cwd,
    cursor: params.cursor,
    filter: (params.archived ?? "exclude") as SessionArchiveFilter,
  });
  return {
    sessions: result.sessions as unknown as v2.SessionInfo[],
    ...(result.nextCursor !== undefined
      ? { nextCursor: result.nextCursor as v2.SessionListCursor }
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
  await archiveSessionCore(server, params.sessionId, v2LifecycleConnection(handle), archive);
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
  return setSessionTitleCore(server, params.sessionId, params.title);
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
