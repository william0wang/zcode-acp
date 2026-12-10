import { setTimeout as delay } from "node:timers/promises";

import { clearArchivedSessions } from "../archive-store.js";
import { hardDeleteArmed } from "../config/user-config.js";
import type { ZcodeAcpServer } from "../server.js";
import {
  markTasksPurgeQueued,
  type PurgeIndexProof,
  type PurgeTaskIdentity,
  type PurgeTaskSnapshot,
  verifyUniqueTaskWorkspace,
} from "../tasks-index.js";
import { warn } from "../utils.js";
import {
  type ExecuteDisposition,
  isPurgeSessionId,
  ownedIds,
  ownerIsDead,
  PURGE_EXECUTE_CAP,
  type PurgeIntent,
  purgeQueue,
  purgeWorkspaceKey,
  type QueuedPurgeRequest,
  type QueuedPurgeResponse,
  type StoreMutationResult,
} from "./purge-queue.js";
import { liveZcodeSids } from "./session-list-endpoint.js";

const RPC_TIMEOUT = 30_000;
const UPDATED_AT_GRACE_MS = 60_000;
const UPDATED_REASON = "session updated after purge was recorded";
const SCOPE_REASON = "preview includes unauthorized or post-enqueue session";
type Backend = Awaited<ReturnType<ZcodeAcpServer["ensureBackend"]>>;
export type CheckPurgeLiveness = (ids: readonly string[]) => Promise<boolean>;
interface DispatchContext {
  server: ZcodeAcpServer;
  backend: Backend;
  generation: number;
  checkLive: CheckPurgeLiveness;
  renew(): Promise<void>;
}

class ClaimUnavailable extends Error {
  constructor(readonly result: Exclude<StoreMutationResult<unknown>, { kind: "ok" }>) {
    super(result.kind);
  }
}

export interface PurgePreview {
  ids: string[];
  revision?: string;
  blockedReason?: string;
  completed: boolean;
  incomplete: boolean;
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function validIds(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((id) => typeof id === "string" && isPurgeSessionId(id))
  );
}

export function readPurgePreview(value: unknown, root: string): PurgePreview | undefined {
  const result = object(value);
  if (
    !isPurgeSessionId(root) ||
    !result ||
    result["sessionId"] !== root ||
    !validIds(result["sessionIds"])
  ) {
    return undefined;
  }
  const { revision, blockedReason, completed, incomplete, sessionIds } = result;
  if (
    (revision !== undefined && typeof revision !== "string") ||
    (blockedReason !== undefined && typeof blockedReason !== "string") ||
    (completed !== undefined && typeof completed !== "boolean") ||
    (incomplete !== undefined && typeof incomplete !== "boolean") ||
    (completed === true && (incomplete === true || blockedReason !== undefined))
  )
    return undefined;
  return {
    ids: [...new Set([root, ...sessionIds])],
    revision,
    blockedReason,
    completed: completed === true,
    incomplete: incomplete === true,
  };
}

function params(sessionId: string, workspacePath: string) {
  return { sessionId, workspace: { workspacePath } };
}

async function previewSession(
  server: ZcodeAcpServer,
  backend: Backend,
  sessionId: string,
  workspacePath: string,
) {
  const reply = await backend.request(
    server.nextId(),
    "v4/storage/sessionData/deletionPreview",
    params(sessionId, workspacePath),
    RPC_TIMEOUT,
  );
  return reply.error
    ? { error: reply.error.message ?? "preview unavailable" }
    : { preview: readPurgePreview(reply.result, sessionId) };
}

function status<T>(result: StoreMutationResult<T>, disposition: string): QueuedPurgeResponse {
  return result.kind === "ok" ? { kind: "ok", value: { disposition } } : result;
}

function bindingFor(intent: PurgeIntent): QueuedPurgeRequest {
  return {
    intentId: intent.intent_id,
    sessionId: intent.session_id,
    claimToken: intent.claim_token!,
  };
}

function localLive(server: ZcodeAcpServer, ids: readonly string[]): boolean {
  const live = liveZcodeSids(server);
  return ids.some((id) => live.has(id));
}

type GuardResult =
  | {
      kind: "allowed";
      identities: PurgeTaskIdentity[];
      creationTimes: Record<string, number>;
      indexProof: PurgeIndexProof[];
    }
  | { kind: "unsupported_backend"; reason: string; backendGeneration: number }
  | { kind: "unavailable" | "blocked"; reason: string };

interface SessionTimes {
  updatedAt: number;
  createdAt?: number;
  workspacePath?: string;
}

function time(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

async function readSessionTimes(context: DispatchContext, ids: readonly string[]) {
  const { server, backend, generation } = context;
  if (generation !== server.backendGeneration) return { kind: "unavailable" } as const;
  if (server.sessionIdsQueryRejected === true)
    return { kind: "unsupported_backend", backendGeneration: generation } as const;
  const sessions = new Map<string, SessionTimes>();
  for (let at = 0; at < ids.length; at += 64) {
    await context.renew();
    const chunk = ids.slice(at, at + 64);
    const reply = await backend.request(
      server.nextId(),
      "session/list",
      { sessionIds: chunk },
      RPC_TIMEOUT,
    );
    if (generation !== server.backendGeneration) return { kind: "unavailable" } as const;
    if (reply.error) {
      if (
        /unrecognized key/i.test(reply.error.message ?? "") &&
        /sessionIds/i.test(reply.error.message ?? "")
      ) {
        server.sessionIdsQueryRejected = true;
        return { kind: "unsupported_backend", backendGeneration: generation } as const;
      }
      return { kind: "unavailable" } as const;
    }
    const result = object(reply.result);
    if (
      !result ||
      !Array.isArray(result["sessions"]) ||
      (result["nextCursor"] !== undefined && result["nextCursor"] !== null) ||
      (result["hasMore"] !== undefined && result["hasMore"] !== false) ||
      (result["truncated"] !== undefined && result["truncated"] !== false)
    ) {
      return { kind: "unavailable" } as const;
    }
    // Upstream answers fewer sessions than asked for one whose soft delete it
    // persisted (`time.deleted`, the desktop App's delete) although the
    // deletion preview still owns it. Such an id carries no backend times
    // and is authorized by its index row alone (guardPreview); the direct
    // purge path reads no listing at all.
    for (const value of result["sessions"]) {
      const session = object(value);
      const id = session?.["sessionId"];
      const updatedAt = session?.["updatedAt"];
      const createdAt = session?.["createdAt"];
      const workspace = session?.["workspace"];
      const workspacePath = object(workspace)?.["workspacePath"];
      if (
        typeof id !== "string" ||
        !chunk.includes(id) ||
        sessions.has(id) ||
        !time(updatedAt) ||
        (createdAt !== undefined && !time(createdAt)) ||
        (workspace !== undefined && (typeof workspacePath !== "string" || !workspacePath))
      ) {
        return { kind: "unavailable" } as const;
      }
      sessions.set(id, {
        updatedAt,
        createdAt,
        workspacePath: typeof workspacePath === "string" ? workspacePath : undefined,
      });
    }
  }
  server.sessionIdsQueryRejected = false;
  return { kind: "allowed", sessions } as const;
}

async function guardPreview(
  context: DispatchContext,
  intent: PurgeIntent,
  preview: PurgePreview,
): Promise<GuardResult> {
  const listing = preview.completed
    ? { kind: "allowed" as const, sessions: new Map<string, SessionTimes>() }
    : await readSessionTimes(context, preview.ids);
  if (listing.kind !== "allowed") return { ...listing, reason: listing.kind };
  const authorized = new Map(
    (JSON.parse(intent.authorized_rows_json) as PurgeTaskSnapshot[]).map((row) => [
      row.taskId,
      row,
    ]),
  );
  const confirmed = new Map(
    (JSON.parse(intent.confirmed_owned_identities_json ?? "[]") as PurgeTaskIdentity[]).map(
      (row) => [row.sessionId, row],
    ),
  );
  if (intent.projection_identity_json) {
    const root = JSON.parse(intent.projection_identity_json) as PurgeTaskIdentity;
    confirmed.set(root.sessionId, root);
  }
  const originalOwned = intent.owned_session_ids_json ? new Set(ownedIds(intent)) : undefined;
  if (
    originalOwned &&
    (preview.ids.length !== originalOwned.size || preview.ids.some((id) => !originalOwned.has(id)))
  ) {
    return { kind: "blocked", reason: SCOPE_REASON };
  }
  const cutoff =
    Math.max(intent.recorded_at, intent.snapshot_updated_at ?? 0) + UPDATED_AT_GRACE_MS;
  for (const times of listing.sessions.values()) {
    if (times.updatedAt > cutoff || (times.createdAt ?? 0) > cutoff) {
      return { kind: "blocked", reason: UPDATED_REASON };
    }
  }
  const creationTimes: Record<string, number> = Object.assign(
    Object.create(null) as Record<string, number>,
    JSON.parse(intent.owned_created_at_json ?? "{}"),
  );
  const indexProof: PurgeIndexProof[] = [];
  const legacy = intent.intent_id.startsWith("legacy:");
  for (const [position, id] of preview.ids.entries()) {
    if (position % 16 === 0) await context.renew();
    const times = listing.sessions.get(id);
    if (
      (times?.createdAt !== undefined && times.createdAt > intent.recorded_at) ||
      (times && creationTimes[id] !== undefined && times.createdAt !== creationTimes[id])
    ) {
      return { kind: "blocked", reason: SCOPE_REASON };
    }
    if (times?.createdAt !== undefined) creationTimes[id] = times.createdAt;
    if (times?.workspacePath && purgeWorkspaceKey(times.workspacePath) !== intent.workspace_key) {
      return { kind: "blocked", reason: SCOPE_REASON };
    }

    const row = await verifyUniqueTaskWorkspace(id, intent.workspace_path);
    if (row.status === "unavailable")
      return { kind: "unavailable", reason: "tasks index unavailable" };
    if (row.status === "mismatch" || row.status === "ambiguous") {
      return { kind: "blocked", reason: SCOPE_REASON };
    }
    const captured = authorized.get(id);
    const identity = confirmed.get(id);
    if (row.status === "ok") {
      if (row.updatedAt > cutoff) return { kind: "blocked", reason: UPDATED_REASON };
      indexProof.push({
        sessionId: id,
        row,
        requireTombstone: legacy ? (id === intent.session_id ? "deleted" : undefined) : "retired",
      });
      // Indexed conversations must have been in the recorded selection, or
      // be part of the already-admitted legacy preview. A same-workspace row
      // outside the selection does not inherit the root's authorization.
      if (
        (!captured && !identity) ||
        row.createdAt !== (identity?.createdAt ?? captured?.createdAt)
      ) {
        return { kind: "blocked", reason: SCOPE_REASON };
      }
      if (!identity && captured && !legacy) {
        // Never mutate a child during validation: its own intent owns the
        // projection. A later SID may still invalidate the entire preview.
        if (row.updatedAt !== captured.updatedAt) return { kind: "blocked", reason: SCOPE_REASON };
        if (row.deleted !== 1 || row.archived !== 1) {
          return { kind: "unavailable", reason: "owned index projection pending" };
        }
        confirmed.set(id, {
          sessionId: id,
          workspacePath: intent.workspace_path,
          createdAt: row.createdAt,
          projectionUpdatedAt: row.updatedAt,
        });
      }
    } else if (times && times.createdAt === undefined) {
      return {
        kind: "unavailable",
        reason: "missing backend creation time for an unindexed session",
      };
    } else if (!captured && !originalOwned?.has(id) && id !== intent.session_id) {
      // Preview proves tree membership. An unindexed child additionally needs
      // its own creation time to prove it belonged to the original tree.
      if (times?.createdAt === undefined || times.createdAt > intent.recorded_at) {
        return { kind: "blocked", reason: SCOPE_REASON };
      }
    }
    if (row.status === "missing") indexProof.push({ sessionId: id });
  }
  return { kind: "allowed", identities: [...confirmed.values()], creationTimes, indexProof };
}

function interpretExecute(value: unknown, intent: PurgeIntent): ExecuteDisposition {
  const result = object(value);
  const ids = ownedIds(intent);
  if (!result || result["sessionId"] !== intent.session_id || !validIds(result["sessionIds"])) {
    return { kind: "unconfirmed", reason: "invalid execute response" };
  }
  const reason = typeof result["reason"] === "string" ? result["reason"] : "upstream refusal";
  if (result["status"] === "blocked") {
    // A new upstream snapshot can include an extra SID when the revision
    // check returns "changed". This response confirms zero admission.
    if (
      ["busy", "running", "in-use", "changed", "revision-mismatch", "revision_mismatch"].includes(
        reason,
      )
    ) {
      return { kind: "refused", reason };
    }
    if (["not-found", "identity-mismatch", "policy", "policy-refused"].includes(reason)) {
      return { kind: "terminal", reason };
    }
  }
  if (result["sessionIds"].some((id) => !ids.includes(id))) {
    return { kind: "unconfirmed", reason: "execute owned set changed" };
  }
  switch (result["status"]) {
    case "deleted":
      if (ids.every((id) => (result["sessionIds"] as string[]).includes(id)))
        return { kind: "completed" };
      break;
    case "incomplete":
      if (ids.every((id) => (result["sessionIds"] as string[]).includes(id))) {
        return { kind: "incomplete", reason, receipt: result };
      }
      break;
  }
  return { kind: "unconfirmed", reason };
}

async function cleanup(intent: PurgeIntent): Promise<QueuedPurgeResponse> {
  const identities = JSON.parse(
    intent.confirmed_owned_identities_json ?? "[]",
  ) as PurgeTaskIdentity[];
  const binding = bindingFor(intent);
  const rows = await purgeQueue.deleteCleanupRows(binding);
  if (rows.kind === "superseded") return rows;
  if (rows.kind !== "ok") {
    return status(
      await purgeQueue.finishCleanup(binding, "retryable_error: tasks index cleanup", true),
      "completed",
    );
  }
  let retry = false;
  const warnings: string[] = [];
  const indexed = new Set(identities.map(({ sessionId }) => sessionId));
  // Preview-owned IDs can lack a tasks row but still have an archive flag.
  // The store rechecks absence under its index lock before clearing it.
  const eligible = ownedIds(intent).filter((id) => !indexed.has(id));
  for (const [id, outcome] of rows.value) {
    if (outcome === "identity_changed") warnings.push("identity_changed: " + id);
    else eligible.push(id);
  }
  const archiveCleared = await clearArchivedSessions(eligible, "zcode", async (clear) => {
    const result = await purgeQueue.clearCleanupArchives(binding, eligible, clear);
    if (result.kind !== "ok") return false;
    for (const id of result.value) warnings.push("identity_changed: " + id);
    return true;
  });
  if (!archiveCleared) {
    retry = true;
    warnings.push("archive cleanup unavailable");
  }
  if (warnings.length) warn("purge cleanup " + intent.intent_id + ": " + warnings.join(", "));
  return status(
    await purgeQueue.finishCleanup(binding, warnings.join(", ") || null, retry),
    "completed",
  );
}

export async function executeAdmittedPurge(
  server: ZcodeAcpServer,
  backend: Backend,
  intent: PurgeIntent,
  generation: number,
): Promise<QueuedPurgeResponse> {
  if (intent.state === "cleanup_pending") return cleanup(intent);
  const binding = bindingFor(intent);
  const attempt = intent.active_attempt_op_id!;
  let disposition: ExecuteDisposition;
  try {
    if (generation !== server.backendGeneration || backend.isDead || server.backend !== backend) {
      disposition = { kind: "refused", reason: "backend replaced before execute" };
    } else if (!hardDeleteArmed()) {
      disposition = { kind: "refused", reason: "disarmed" };
    } else {
      const reply = await backend.request(
        server.nextId(),
        "v4/storage/sessionData/deletionExecute",
        {
          ...params(intent.session_id, intent.workspace_path),
          revision: intent.revision,
          operationId: attempt,
        },
        RPC_TIMEOUT,
      );
      disposition = reply.error
        ? { kind: "unconfirmed", reason: reply.error.message ?? "execute failed" }
        : interpretExecute(reply.result, intent);
    }
  } catch (error) {
    disposition = { kind: "unconfirmed", reason: String(error) };
  }
  let result = await purgeQueue.settleExecute(binding, attempt, disposition);
  for (const ms of [100, 250, 500]) {
    if (result.kind !== "lock_busy") break;
    await delay(ms);
    result = await purgeQueue.settleExecute(binding, attempt, disposition);
  }
  if (result.kind !== "ok") return result;
  if (disposition.kind === "completed") return cleanup(intent);
  if (disposition.kind === "incomplete" || disposition.kind === "unconfirmed") {
    return { kind: "ok", value: { disposition: disposition.kind, reason: disposition.reason } };
  }
  return status(
    result,
    disposition.kind === "refused" || disposition.kind === "terminal"
      ? disposition.reason
      : disposition.kind,
  );
}

async function reconcile(
  context: DispatchContext,
  intent: PurgeIntent,
  preview: PurgePreview | undefined,
  error: string,
): Promise<QueuedPurgeResponse> {
  const { server, backend, generation, checkLive } = context;
  const binding = bindingFor(intent);
  const attempt = intent.active_attempt_op_id!;
  const locked = ownedIds(intent);
  if (preview?.completed && preview.ids.every((id) => locked.includes(id))) {
    let complete = true;
    for (const id of locked.filter((id) => !preview.ids.includes(id))) {
      await context.renew();
      const child = await previewSession(server, backend, id, intent.workspace_path);
      if (!child.preview?.completed || child.preview.ids.some((id) => !locked.includes(id))) {
        complete = false;
        break;
      }
    }
    if (complete && generation === server.backendGeneration) {
      const result = await purgeQueue.settleRecovery(binding, attempt, "completed", "");
      return result.kind === "ok" ? cleanup(intent) : result;
    }
  }
  if (preview?.revision && !preview.blockedReason) {
    const ownerGone = ownerIsDead(intent.owner_pid);
    if (
      preview.incomplete &&
      intent.receipt_json &&
      ownerGone &&
      locked.length === preview.ids.length &&
      locked.every((id) => preview.ids.includes(id)) &&
      generation === server.backendGeneration
    ) {
      return status(
        await purgeQueue.settleRecovery(binding, attempt, "incomplete", "resumable receipt"),
        "incomplete",
      );
    }
    if (
      !preview.incomplete &&
      !intent.receipt_json &&
      !intent.replayed_attempt &&
      intent.execute_attempts < PURGE_EXECUTE_CAP &&
      ownerGone &&
      preview.revision === intent.revision &&
      hardDeleteArmed()
    ) {
      const checked = await guardPreview(context, intent, preview);
      if (checked.kind === "allowed") {
        if (await checkLive(preview.ids)) {
          return status(await purgeQueue.defer(binding, "live session"), "unavailable");
        }
        const admitted = await purgeQueue.admitExecute(
          binding,
          attempt,
          {
            ids: preview.ids,
            revision: preview.revision,
            identities: checked.identities,
            creationTimes: checked.creationTimes,
            indexProof: checked.indexProof,
            replay: true,
          },
          hardDeleteArmed,
          (ids) => generation !== server.backendGeneration || localLive(server, ids),
        );
        return admitted.kind === "ok"
          ? executeAdmittedPurge(server, backend, admitted.value, generation)
          : admitted;
      }
      if (checked.kind === "unsupported_backend") {
        // This bridge can still prove completion by preview. If the preview
        // was inconclusive and replay cannot be guarded, spend a recovery
        // attempt rather than deferring the same inconclusive read forever.
        const result = await purgeQueue.settleRecovery(
          binding,
          attempt,
          "inconclusive",
          checked.reason,
        );
        return result.kind === "ok"
          ? {
              kind: "ok",
              value: {
                disposition: "unsupported_backend",
                backendGeneration: checked.backendGeneration,
              },
            }
          : result;
      }
      error = checked.reason;
    }
  }
  return status(
    await purgeQueue.settleRecovery(
      binding,
      attempt,
      "inconclusive",
      preview?.blockedReason ?? error,
    ),
    "unconfirmed",
  );
}

async function reportUnsupported(binding: QueuedPurgeRequest, backendGeneration: number) {
  const result = await purgeQueue.defer(
    binding,
    "unsupported_backend",
    "defer",
    "unsupported_backend",
  );
  return result.kind === "ok"
    ? { kind: "ok" as const, value: { disposition: "unsupported_backend", backendGeneration } }
    : result;
}

export async function purgeQueuedZcodeSession(
  server: ZcodeAcpServer,
  binding: QueuedPurgeRequest,
  workspacePath: string,
  checkLive: CheckPurgeLiveness = async () => false,
): Promise<QueuedPurgeResponse> {
  if (server.backendKind !== "zcode" || !isPurgeSessionId(binding.sessionId)) {
    return { kind: "superseded" };
  }
  const loaded = await purgeQueue.beginDispatch(workspacePath, binding);
  if (loaded.kind !== "ok") return loaded;
  const intent = loaded.value;
  if (intent.state === "cleanup_pending") return cleanup(intent);

  const refuse = async (
    reason: string,
    disposition = "unavailable",
    outcome: "defer" | "blocked" | "terminal" = "defer",
  ) => status(await purgeQueue.defer(binding, reason, outcome, disposition), disposition);
  if (intent.state === "claiming" && !hardDeleteArmed())
    return refuse("disarmed", "terminal", "terminal");
  if (intent.state === "claiming" && localLive(server, ownedIds(intent)))
    return refuse("live session");

  try {
    if (!intent.projection_applied) {
      const rows = await markTasksPurgeQueued(
        [
          {
            taskId: intent.session_id,
            createdAt: intent.snapshot_created_at,
            updatedAt: intent.snapshot_updated_at!,
          },
        ],
        intent.workspace_path,
      );
      const projection = rows.get(intent.session_id)!;
      if (projection.status === "unavailable") return refuse("projection unavailable");
      const projected = await purgeQueue.recordProjections([
        { intentId: intent.intent_id, result: projection },
      ]);
      if (projected.kind !== "ok") return projected;
      if (projection.status === "attribution_conflict") return status(projected, "terminal");
      intent.projection_identity_json =
        "identity" in projection ? JSON.stringify(projection.identity) : null;
    }
    const backend = await server.ensureBackend();
    const generation = server.backendGeneration;
    const context: DispatchContext = {
      server,
      backend,
      generation,
      checkLive,
      renew: async () => {
        const result = await purgeQueue.renewClaim(binding);
        if (result.kind !== "ok") throw new ClaimUnavailable(result);
      },
    };
    await context.renew();
    const { preview, error } = await previewSession(
      server,
      backend,
      intent.session_id,
      intent.workspace_path,
    );
    if (
      intent.state === "reconciling" ||
      (intent.state === "incomplete_retry" && preview?.completed)
    ) {
      return await reconcile(context, intent, preview, error ?? "inconclusive preview");
    }
    if (intent.state === "incomplete_retry" && !hardDeleteArmed()) {
      return refuse("disarmed");
    }
    if (!preview) {
      const terminal = error === "session-data.identity-mismatch";
      return refuse(
        error ?? "invalid preview response",
        terminal ? "terminal" : "unavailable",
        terminal ? "terminal" : "defer",
      );
    }
    if (!preview.completed && preview.blockedReason) {
      if (preview.blockedReason === "not-found" && intent.state === "incomplete_retry") {
        return status(
          await purgeQueue.settleRecovery(
            binding,
            intent.active_attempt_op_id!,
            "inconclusive",
            "not-found",
          ),
          "unconfirmed",
        );
      }
      const terminal =
        preview.blockedReason === "not-found" || preview.blockedReason === "identity-mismatch";
      return refuse(
        preview.blockedReason,
        terminal ? "terminal" : "blocked",
        terminal ? "terminal" : "defer",
      );
    }
    if (!preview.completed && !preview.revision) return refuse("preview returned no revision");
    // An incomplete receipt without a prior admission is not authorization to
    // take over another caller's deletion.
    if (!preview.completed && preview.incomplete && !intent.receipt_json) {
      return refuse("unowned deletion receipt", "blocked", "blocked");
    }
    if (!preview.completed && intent.receipt_json && !preview.incomplete) {
      return status(
        await purgeQueue.settleRecovery(
          binding,
          intent.active_attempt_op_id!,
          "inconclusive",
          "deletion receipt not reported by preview",
        ),
        "unconfirmed",
      );
    }
    // A first observation of an old receipt confers no authority over
    // current child rows. Only a prior durable admission binds those IDs.
    const eligible = preview.completed ? { ...preview, ids: [intent.session_id] } : preview;
    const checked = await guardPreview(context, intent, eligible);
    if (checked.kind === "unsupported_backend")
      return reportUnsupported(binding, checked.backendGeneration);
    if (checked.kind !== "allowed") {
      return refuse(checked.reason, checked.kind, checked.kind === "blocked" ? "blocked" : "defer");
    }
    if (await checkLive(eligible.ids)) return refuse("live session");
    // The backend rechecks persisted runtime presence and revision under
    // its writer transaction after the Hub's raw registry check above.
    if (generation !== server.backendGeneration) return refuse("backend replaced during preview");
    const admitted = await purgeQueue.admitExecute(
      binding,
      intent.active_attempt_op_id,
      {
        ids: eligible.ids,
        identities: checked.identities,
        creationTimes: checked.creationTimes,
        indexProof: checked.indexProof,
        revision: preview.revision ?? "",
        completed: preview.completed,
      },
      hardDeleteArmed,
      (ids) => generation !== server.backendGeneration || localLive(server, ids),
    );
    return admitted.kind === "ok"
      ? executeAdmittedPurge(server, backend, admitted.value, generation)
      : admitted;
  } catch (error) {
    if (error instanceof ClaimUnavailable) return error.result;
    if (intent.state === "reconciling") {
      return status(
        await purgeQueue.settleRecovery(
          binding,
          intent.active_attempt_op_id!,
          "inconclusive",
          String(error),
        ),
        "unconfirmed",
      );
    }
    return refuse(String(error));
  }
}
