/**
 * V2 face `session/resume` (ADR-0039 B4): the shared load path (`loadSession`)
 * behind the V2 replay contract.
 *
 * - `replayFrom` omitted: a state-only sync (the V1 limit-0 attach) — nothing
 *   is replayed, the client gets the current snapshot and the option lists.
 * - `{type: "start"}`: the whole history; `{type: "_zcode_tail", limit}`: the
 *   last N messages aligned to turn boundaries (a custom cursor type — V2
 *   requires the `_` prefix for those).
 *
 * The replay itself is the V1 one: it runs inside the session's replay batch,
 * which holds every other update of the session until the batch ends, and the
 * batch's own sends are projected update by update. What V2 adds around it:
 * a `replay_complete` right after the batch, the background items' current
 * state, then the `state_update` snapshot — in that order — and the option
 * lists on the response (they replace the client's).
 */

import type * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type * as acp from "@agentclientprotocol/sdk/unstable";
import { RequestError } from "@agentclientprotocol/sdk/unstable";

import { loadSession } from "../handlers/session.js";
import { resendPendingInteractions } from "../handlers/server-requests.js";
import type { ClientHandle } from "../remote/client-handle.js";
import type { ZcodeAcpServer } from "../server.js";
import { asClientContext, type CommandList } from "./app.js";
import { projectCommand, projectConfigOption } from "./project.js";
import { attachV4Conversation, checkMcpAuthorization } from "./tools.js";
import { parentOfChild, replayBackground } from "./background.js";
import { emitV2, emitV2State, markV2Resuming } from "./state.js";

/** What loadSession really answers (the SDK's V1 type lacks the bridge's additions). */
type LoadResult = acp.LoadSessionResponse & {
  replayMeta?: Record<string, unknown>;
};

/** How the client asked to be brought up to date. */
export type ReplayKind = { kind: "none" } | { kind: "full" } | { kind: "tail"; limit: number };

const MAX_TAIL = 500;

/** Map V2 `replayFrom` onto the bridge's replay kinds; unknown shapes are rejected. */
export function replayKindOf(replayFrom: v2.ResumeSessionRequest["replayFrom"]): ReplayKind {
  if (replayFrom === null || replayFrom === undefined) return { kind: "none" };
  const type = (replayFrom as { type?: string }).type;
  if (type === "start") return { kind: "full" };
  if (type === "_zcode_tail") {
    const limit = (replayFrom as { limit?: unknown }).limit;
    if (typeof limit !== "number" || !Number.isFinite(limit) || limit <= 0) {
      throw new RequestError(-32602, "_zcode_tail replay needs a positive limit");
    }
    return { kind: "tail", limit: Math.min(Math.floor(limit), MAX_TAIL) };
  }
  throw new RequestError(-32602, `unsupported replay cursor: ${String(type)}`);
}

export async function resumeSessionV2(
  server: ZcodeAcpServer,
  params: v2.ResumeSessionRequest,
  handle: ClientHandle,
  allCommands: CommandList,
): Promise<v2.ResumeSessionResponse> {
  const acpSid = params.sessionId;
  if (parentOfChild(acpSid) || parentOfChild(server.resolveSid(acpSid) ?? "")) {
    // A subagent child is known through its parent (subagent_update), never resumed.
    throw new RequestError(-32602, `session is a subagent child: ${acpSid}`);
  }
  server.clients.attach(handle, acpSid);
  for (const sid of server.sessionAliases(acpSid)) handle.closed.delete(sid);
  const replay = replayKindOf(params.replayFrom);

  // A loading indicator until the real snapshot lands: a cold backend's
  // resume flight takes seconds, and the state store replaces this as soon
  // as the session is attached (ADR-0039 B4 loading state).
  await emitV2(server, acpSid, {
    sessionUpdate: "state_update",
    state: "_zcode_loading",
    loading: { stage: "resume" },
  });

  const zcode =
    (params._meta as { zcode?: Record<string, unknown> } | null | undefined)?.zcode ?? {};
  const v1Params = {
    sessionId: acpSid,
    cwd: params.cwd,
    ...(params.mcpServers ? { mcpServers: params.mcpServers } : {}),
    _meta: {
      ...(params._meta ?? {}),
      zcode: {
        ...zcode,
        // The V1 tail contract: 0 = metadata-only attach, absent = full replay.
        ...(replay.kind === "none"
          ? { limit: 0 }
          : replay.kind === "tail"
            ? { limit: replay.limit }
            : {}),
      },
    },
  } as unknown as acp.LoadSessionRequest;
  const resumeKey = server.resolveSid(acpSid) ?? acpSid;
  markV2Resuming(resumeKey, true);
  let result: acp.LoadSessionResponse;
  try {
    result = await loadSession(server, v1Params, asClientContext(handle));
  } finally {
    markV2Resuming(resumeKey, false);
  }

  // Replay first, then the marker, then the snapshot — never interleaved.
  if (replay.kind !== "none") {
    await emitV2(server, acpSid, {
      sessionUpdate: "replay_complete",
      _meta: { zcode: { replayMeta: (result as LoadResult).replayMeta } },
    });
  }
  const zcodeSid = server.resolveSid(acpSid);
  if (zcodeSid) {
    await attachV4Conversation(server, zcodeSid);
    void checkMcpAuthorization(server, acpSid).catch(() => undefined);
  }
  // Replay, then the background items' current state, then the snapshot.
  await replayBackground(server, acpSid, handle);
  await emitV2State(server, acpSid);
  // An ask that fired while this client was offline becomes answerable here.
  resendPendingInteractions(server, handle, acpSid);

  const meta = (result._meta ?? {}) as { zcode?: Record<string, unknown> };
  const commands = allCommands.map((c) =>
    projectCommand({
      name: c.name,
      description: c.description,
      ...(c.input ? { input: c.input } : {}),
    }),
  );
  return {
    configOptions: (result.configOptions ?? []).map(projectConfigOption) as never,
    availableCommands: commands as never,
    _meta: {
      ...meta,
      zcode: { ...(meta.zcode ?? {}), replayMeta: (result as LoadResult).replayMeta },
    } as v2.ResumeSessionResponse["_meta"],
  };
}
