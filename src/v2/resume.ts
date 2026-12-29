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
 * a `replay_complete` as the batch's last frame, before any live updates.
 * The requester's current state, background items, and final snapshot follow,
 * and the response's option lists replace the client's.
 */

import type * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type * as acp from "@agentclientprotocol/sdk/unstable";
import { RequestError } from "@agentclientprotocol/sdk/unstable";

import { configPublishedWhileSaving } from "../config/options.js";
import { resendPendingInteractions } from "../handlers/server-requests.js";
import { loadSession, type OpeningView, trackResumingAlias } from "../handlers/session.js";
import { lookupLazySession } from "../lazy-sessions.js";
import type { ClientHandle } from "../remote/client-handle.js";
import { runningZcodeSids } from "../remote/status-endpoint.js";
import type { ZcodeAcpServer } from "../server.js";
import { asClientContext, type CommandList } from "./app.js";
import { parentOfChild, replayBackground } from "./background.js";
import { loadingStateUpdate, projectCommand, projectConfigOption } from "./project.js";
import { emitV2To, markV2Resuming } from "./state.js";
import { attachV4Conversation, checkMcpAuthorization } from "./tools.js";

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
    if (typeof limit !== "number" || !Number.isFinite(limit) || limit < 1) {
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
  const resumeView: OpeningView = { acpSid, owner: handle.connectionContext };
  const durableIds = new Map<string, string>();
  const identityOf = (sid: string): string => {
    const resident = server.resolveSid(sid);
    if (resident) return resident;
    if (sid === acpSid && resumeView.selectedSid) return resumeView.selectedSid;
    const cached = durableIds.get(sid);
    if (cached) return cached;
    const identity = lookupLazySession(sid)?.zcodeSid ?? sid;
    durableIds.set(sid, identity);
    return identity;
  };
  const initialSid = identityOf(acpSid);
  if (parentOfChild(acpSid) || parentOfChild(initialSid)) {
    // A subagent child is known through its parent (subagent_update), never resumed.
    throw new RequestError(-32602, `session is a subagent child: ${acpSid}`);
  }
  const replay = replayKindOf(params.replayFrom);
  let limit: number | null = null;
  if (replay.kind === "none") limit = 0;
  if (replay.kind === "tail") limit = replay.limit;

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
        // Only replayFrom selects the V2 slice, not a legacy _meta limit.
        limit,
      },
    },
  } as unknown as acp.LoadSessionRequest;
  const matchesSession = (sid: string): boolean =>
    sid === acpSid || identityOf(sid) === identityOf(acpSid);
  const view = server.clients.beginV2Resume(handle, acpSid, {
    matchesSession,
    parentOf: (sid) => parentOfChild(sid)?.zcodeSid,
    replay: replay.kind !== "none",
  });
  if (!view) throw new RequestError(-32000, `session resume already pending: ${acpSid}`);

  // Every attach opens with the loading snapshot, to the requester alone
  // (ADR-0039 B4): a client tells the idle snapshot that CLOSES an attach from
  // a turn's end by what came first (zcode-acp-app appStore.ts, `attachLoading`).
  // A replay's copy writes on the load's own channel — through the gate it
  // would wait for the history to be done, which the snapshot exists to precede.
  const loading = loadingStateUpdate({ stage: "resume" });
  let stopProgress: (() => void) | undefined;
  let loaded = false;
  const aliasWrites: Promise<void>[] = [];
  let finishAttach: (() => void) | undefined;
  let menu: Promise<acp.SessionConfigOption[] | undefined> | undefined;
  let options: acp.SessionConfigOption[];
  let response: Omit<v2.ResumeSessionResponse, "configOptions">;
  const releaseAlias = trackResumingAlias(server, resumeView);
  try {
    await (replay.kind === "none"
      ? emitV2To(handle, acpSid, loading)
      : view.client.notify("session/update", { sessionId: acpSid, update: loading }));
    // The backend's startup progress is shown while a cold state-only attach
    // has nothing else to show; a replay shows its history.
    if (replay.kind === "none") stopProgress = markV2Resuming(server, handle, acpSid);
    const result = await loadSession(
      server,
      v1Params,
      asClientContext(view.client),
      replay.kind === "none"
        ? { aliasWrites, resumeView }
        : {
            aliasWrites,
            resumeView,
            // The batch already owns the FIFO. Enqueuing would wait on itself.
            onReplayComplete: (replayMeta) =>
              view.completeReplay({
                sessionUpdate: "replay_complete",
                _meta: { zcode: { replayMeta } },
              }),
          },
    );
    loaded = true;
    options = result.configOptions ?? [];
    // Either the replay view or the save may finish first. A publication
    // before both have finished still precedes the response.
    if (aliasWrites.length) {
      const attached = new Promise<void>((resolve) => {
        finishAttach = resolve;
      });
      menu = configPublishedWhileSaving(server, acpSid, [attached, ...aliasWrites]);
    }
    stopProgress?.();

    const zcodeSid = server.resolveSid(acpSid);
    if (zcodeSid) {
      await attachV4Conversation(server, zcodeSid);
      void checkMcpAuthorization(server, acpSid).catch(() => undefined);
    }
    // Replay, then the background items' current state, then the snapshot.
    await replayBackground(server, acpSid, handle);
    const snapshot = server.v2.snapshot(server, acpSid);
    const replayMeta = {
      ...result.replayMeta,
      // The marker describes the replay cut. The response describes the live view.
      turnActive: zcodeSid ? runningZcodeSids(server).has(zcodeSid) : result.replayMeta.turnActive,
    };
    await emitV2To(handle, acpSid, snapshot);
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
    response = {
      availableCommands: commands as never,
      _meta: {
        ...meta,
        zcode: { ...(meta.zcode ?? {}), replayMeta },
      } as v2.ResumeSessionResponse["_meta"],
    };
  } catch (error) {
    stopProgress?.();
    if (!loaded) {
      const attached = view.rollback();
      // Drop the failed selection before yielding to any waiting delivery.
      releaseAlias(false);
      if (attached) await emitV2To(handle, acpSid, server.v2.snapshot(server, acpSid));
    }
    throw error;
  } finally {
    if (loaded) releaseAlias(true);
    stopProgress?.();
    await view.finish().finally(finishAttach);
  }
  // Finish the attach and release the replay view before waiting for disk.
  return {
    ...response,
    configOptions: ((await menu) ?? options).map(projectConfigOption) as never,
  };
}
