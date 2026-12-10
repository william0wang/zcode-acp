/**
 * Remote session delete endpoint, served on the bridge's loopback HTTP server
 * and byte-proxied by the hub at POST /api/instances/{id}/sessions/{sessionId}/delete.
 *
 * "Delete" is by default the upstream App's soft delete: the tasks-index row
 * gets deleted=1, every listing (this bridge's /sessions history, the hub's
 * project list, the desktop App sidebar) hides the session, and the backend
 * store keeps the conversation bytes — reversible, never a purge. The id is
 * the RAW backend sid (the /sessions listing's currency, same as the
 * pass-through resume). Live conversations are refused (409): a delete
 * reaching one means a stale client — the listing never offers them.
 *
 * `{"purge": true}` (opt-in, and only when the machine is armed via
 * `delete.purge` in the user config or ZCODE_ACP_DELETE_PURGE=1) physically
 * destroys the bytes through the upstream 3.18+ v4 face —
 * `storage/sessionData/deletionPreview` → `deletionExecute` with its sha256
 * revision guard, busy/in-use blocking and retained-artifact allowlist
 * (ADR-0031's 2026-11-12 revision: the bridge never mints deletes itself;
 * physical delete goes through the upstream face only). The tombstone is
 * written FIRST (hide before the slow purge), so any purge failure degrades
 * to the plain soft delete; a completed purge removes the tasks row (its
 * bytes are gone — the row would be a zombie every reader filters around).
 */

import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

import { clearArchivedSessions } from "../archive-store.js";
import { hardDeleteArmed } from "../config/user-config.js";
import type { ZcodeAcpServer } from "../server.js";
import {
  captureDirtyPurgeTombstone,
  capturePurgeTombstone,
  clearPurgeTombstoneArchive,
  markTasksPurgeQueued,
  type PurgeIndexProof,
  type PurgeTaskSnapshot,
  softDeleteTask,
  verifyUniqueTaskWorkspace,
} from "../tasks-index.js";
import { log } from "../utils.js";
import type { BridgeDeleteOutcome, RemoteBridgeTarget } from "./bridge-target.js";
import {
  capturePurgeRpcProcess,
  type CheckPurgeLiveness,
  executeAdmittedPurge,
  readPurgePreview,
} from "./purge-executor.js";
import { isPurgeSessionId, purgeQueue, purgeWorkspaceKey, SESSION_ID_RE } from "./purge-queue.js";
import { liveZcodeSids } from "./session-list-endpoint.js";

/** The v4 deletion face moves files — give preview and execute room. */
const DELETION_RPC_TIMEOUT_MS = 30000;

function sendText(res: ServerResponse, code: number, message: string): void {
  if (res.writableEnded) return;
  res.writeHead(code, { "Content-Type": "text/plain" });
  res.end(message);
}

function sendJson(res: ServerResponse, code: number, body: Record<string, unknown>): void {
  const payload = JSON.stringify(body);
  res.writeHead(code, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

/** Read one small optional JSON body (`{"purge": true}`); absent or non-JSON
 * reads as undefined — older clients send no body at all. */
async function readOptionalJson(
  req: IncomingMessage,
): Promise<Record<string, unknown> | undefined> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(chunk as Buffer);
    if (chunks.reduce((n, c) => n + c.length, 0) > 65536) {
      return undefined; // oversized — not a body shape we defined
    }
  }
  if (!chunks.length) return undefined;
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/** Outcome of a purge attempt: `blocked` maps to HTTP 409 (upstream guards),
 * everything else answers 200 with an honest `purged` flag — the tombstone
 * already stands, so a degraded purge is a soft delete, not a failure. */
type PurgeOutcome =
  | { kind: "purged" }
  | { kind: "degraded"; reason: string; cleanupOwned?: true }
  | { kind: "blocked"; reason: string; cleanupOwned?: true };

async function purgeSessionBytes(
  server: ZcodeAcpServer,
  root:
    | (PurgeTaskSnapshot & { workspacePath: string })
    | NonNullable<Awaited<ReturnType<typeof captureDirtyPurgeTombstone>>>,
  checkLive?: CheckPurgeLiveness,
): Promise<PurgeOutcome> {
  const { taskId: sessionId, workspacePath } = root;
  const existing = await purgeQueue.requestDirectRecheck(workspacePath, sessionId);
  if (existing.kind !== "ok")
    return { kind: "degraded", reason: existing.kind, cleanupOwned: true };
  if (existing.value) return { kind: "blocked", reason: "owned_set_busy", cleanupOwned: true };
  let backend;
  try {
    backend = await server.ensureBackend();
  } catch (e) {
    return {
      kind: "degraded",
      reason: `backend unavailable: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
  const generation = server.backendGeneration;
  const backendCurrent = () =>
    server.backend === backend && generation === server.backendGeneration && !backend.isDead;
  if (!backendCurrent()) return { kind: "degraded", reason: "backend replaced before preview" };
  let preview: ReturnType<typeof readPurgePreview>;
  try {
    const resp = await backend.request(
      server.nextId(),
      "v4/storage/sessionData/deletionPreview",
      { sessionId, workspace: { workspacePath } },
      DELETION_RPC_TIMEOUT_MS,
    );
    if (resp.error) {
      return { kind: "degraded", reason: `preview failed: ${resp.error.message ?? "unknown"}` };
    }
    preview = readPurgePreview(resp.result, sessionId);
  } catch (e) {
    return {
      kind: "degraded",
      reason: `preview failed: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
  if (!backendCurrent()) return { kind: "degraded", reason: "backend replaced during preview" };
  if (!preview?.completed && preview?.blockedReason) {
    if (preview.blockedReason === "not-found") {
      // Physically gone or soft-deleted upstream — resume refuses both, so
      // the row RETIRES (never revivable) instead of holding a zombie tombstone.
      if (!("dirtyRows" in root)) await markTasksPurgeQueued([root], workspacePath);
      return { kind: "degraded", reason: "not-found" };
    }
    return { kind: "blocked", reason: preview.blockedReason };
  }
  if (!preview || (!preview.completed && !preview.revision)) {
    return { kind: "degraded", reason: "preview returned no owned set or revision" };
  }
  if (preview.incomplete && !preview.reportedIds.includes(sessionId)) {
    return { kind: "blocked", reason: "receipt does not cover root" };
  }
  // A historical receipt cannot authorize cleanup of newly observed child
  // rows. Only a fresh admitted operation captures child identities.
  const ids = preview.completed ? [sessionId] : preview.ids;
  const snapshots: PurgeTaskSnapshot[] = "dirtyRows" in root ? [] : [root];
  const indexProof: PurgeIndexProof[] = [
    "dirtyRows" in root
      ? { sessionId, dirtyRows: root.dirtyRows }
      : { sessionId, row: root, requireTombstone: "deleted" },
  ];
  for (const id of ids.filter((id) => id !== sessionId)) {
    const row = await verifyUniqueTaskWorkspace(id, workspacePath);
    const childCleanup = preview.incomplete ? { cleanupAllowed: false as const } : {};
    if (row.status === "ok") {
      if (!preview.incomplete) snapshots.push(row);
      indexProof.push({ sessionId: id, row, ...childCleanup });
    } else if (row.status === "unavailable") {
      return { kind: "degraded", reason: "tasks index unavailable" };
    } else if (row.status === "missing") {
      indexProof.push({ sessionId: id, ...childCleanup });
    } else {
      return { kind: "blocked", reason: "attribution_conflict" };
    }
  }
  if (!preview.completed) {
    if (!checkLive) return { kind: "degraded", reason: "hub liveness unavailable" };
    try {
      if (await checkLive(ids)) return { kind: "blocked", reason: "owned session is live" };
    } catch {
      return { kind: "degraded", reason: "hub liveness unavailable" };
    }
  }
  const reserved = await purgeQueue.reserveLegacy(
    workspacePath,
    sessionId,
    {
      ids,
      revision: preview.revision ?? "",
      completed: preview.completed,
      rpcProcess: preview.completed ? undefined : await capturePurgeRpcProcess(backend),
      ...(preview.incomplete && { resumesReceipt: true }),
      identities: snapshots.map((row) => ({
        sessionId: row.taskId,
        workspacePath,
        createdAt: row.createdAt,
        projectionUpdatedAt: row.updatedAt,
      })),
      indexProof,
    },
    snapshots,
    () => backendCurrent() && hardDeleteArmed(),
    (ids) => {
      const live = liveZcodeSids(server);
      return ids.some((id) => live.has(id));
    },
  );
  if (reserved.kind !== "ok") {
    return reserved.kind === "superseded"
      ? {
          kind: "blocked",
          reason: reserved.currentState ?? "purge lock unavailable",
          ...(reserved.currentState === "owned_set_busy" && { cleanupOwned: true }),
        }
      : { kind: "degraded", reason: reserved.kind };
  }
  const result = await executeAdmittedPurge(server, backend, reserved.value, generation);
  if (result.kind !== "ok") return { kind: "degraded", reason: result.kind, cleanupOwned: true };
  const reason = result.value.disposition;
  if (reason === "completed") return { kind: "purged" };
  if (reason === "incomplete" || reason === "unconfirmed") {
    const context = reason === "incomplete" ? "incomplete" : "execute failed";
    return {
      kind: "degraded",
      reason: context + ": " + (result.value.reason ?? "unknown"),
      cleanupOwned: true,
    };
  }
  return { kind: "blocked", reason };
}

/**
 * ZCode's delete hook (see the module comment for the soft-delete / purge
 * split). Answers the HTTP status and body the route sends.
 */
export async function deleteZcodeSession(
  server: ZcodeAcpServer,
  sessionId: string,
  purge: boolean,
  checkLive?: CheckPurgeLiveness,
): Promise<BridgeDeleteOutcome> {
  if (purge && !hardDeleteArmed()) {
    // Refuse the WHOLE request, tombstone included: the client asked for a
    // purge, and silently soft-deleting would read as success.
    return {
      code: 403,
      body: "purge disabled — arm it via delete.purge in the user config or ZCODE_ACP_DELETE_PURGE=1",
    };
  }
  if (liveZcodeSids(server).has(sessionId)) {
    return { code: 409, body: "session is live — stop or close it first" };
  }
  // The serve bridge is pinned to one project (ADR-0014), so projectCwd() is
  // the tombstone row's workspace — also the fallback attribution for a
  // session that never had a tasks row.
  const target = { taskId: sessionId, workspacePath: server.projectCwd() };
  // A deleted conversation takes its archive flag along (ADR-0039 B9).
  if (!purge) {
    if (!(await softDeleteTask(target))) return { code: 503, body: "tasks index unavailable" };
    await clearArchivedSessions([sessionId, server.resolveSid(sessionId)]);
    log(`remote: session ${sessionId.slice(0, 8)} soft-deleted (tombstone)`);
    return { code: 200, body: { ok: true, deleted: true } };
  }
  const root =
    (await capturePurgeTombstone(target)) ??
    (await captureDirtyPurgeTombstone(sessionId, purgeWorkspaceKey));
  if (!root) return { code: 503, body: "tasks index unavailable" };
  const outcome = await purgeSessionBytes(server, root, checkLive);
  if (outcome.kind === "purged") {
    log(`remote: session ${sessionId.slice(0, 8)} purged (v4 deletion face)`);
    return { code: 200, body: { ok: true, deleted: true, purged: true } };
  }
  // A direct request that did not finish still follows the reversible
  // soft-delete contract, but must not clear a replacement's archive flag.
  if (!("dirtyRows" in root) && !outcome.cleanupOwned) {
    await clearArchivedSessions([sessionId], "zcode", (clear) =>
      clearPurgeTombstoneArchive(root, () => clear([sessionId])),
    );
  }
  if (outcome.kind === "blocked") {
    // The tombstone stands; the purge itself was refused by the upstream
    // guards (running / in-use / changed) — the client may retry later.
    return {
      code: 409,
      body: { ok: false, deleted: true, purged: false, reason: outcome.reason },
    };
  }
  log(`remote: session ${sessionId.slice(0, 8)} soft-deleted (purge degraded: ${outcome.reason})`);
  return {
    code: 200,
    body: { ok: true, deleted: true, purged: false, reason: outcome.reason },
  };
}

/** Private Bridge route. The bearer and the durable claim are both required. */
export function createQueuedPurgeHandler(
  purge: NonNullable<RemoteBridgeTarget["purgeQueuedSession"]>,
  token: string,
): (req: IncomingMessage, res: ServerResponse, sessionId: string) => void {
  const bearer = Buffer.from("Bearer " + token);
  return (req, res, encodedSessionId) => {
    const supplied = Buffer.from(req.headers.authorization ?? "");
    if (supplied.length !== bearer.length || !timingSafeEqual(supplied, bearer)) {
      sendText(res, 401, "unauthorized");
      return;
    }
    if (req.method !== "POST") {
      sendText(res, 405, "method not allowed");
      return;
    }
    let sessionId: string;
    try {
      sessionId = decodeURIComponent(encodedSessionId);
    } catch {
      sendText(res, 400, "invalid sessionId");
      return;
    }
    void (async () => {
      const body = await readOptionalJson(req);
      const intentId = body?.["intentId"];
      const claimToken = body?.["claimToken"];
      if (
        !isPurgeSessionId(sessionId) ||
        typeof intentId !== "string" ||
        !intentId ||
        typeof claimToken !== "string" ||
        !claimToken
      ) {
        sendText(res, 400, "invalid purge claim");
        return;
      }
      const result = await purge({ sessionId, intentId, claimToken });
      const code = result.kind === "ok" ? 200 : result.kind === "superseded" ? 409 : 503;
      sendJson(res, code, { ...result });
    })().catch(() => {
      if (res.headersSent) res.destroy();
      else sendText(res, 500, "internal error");
    });
  };
}

async function handleDelete(
  target: RemoteBridgeTarget,
  req: IncomingMessage,
  res: ServerResponse,
  sessionId: string,
  checkLive?: CheckPurgeLiveness,
): Promise<void> {
  const body = await readOptionalJson(req);
  const purge = body?.["purge"] === true;

  if (!SESSION_ID_RE.test(sessionId)) {
    sendText(res, 400, "invalid sessionId");
    return;
  }
  // The route is mounted only when the hook exists; the guard keeps a
  // hand-built handler honest.
  if (!target.deleteSession) {
    sendText(res, 404, "delete not supported by this engine");
    return;
  }
  const outcome = await target.deleteSession(sessionId, { purge }, checkLive);
  if (typeof outcome.body === "string") sendText(res, outcome.code, outcome.body);
  else sendJson(res, outcome.code, outcome.body);
}

/**
 * Build the /sessions/{id}/delete request handler for the loopback endpoint.
 * Async failures degrade to a status code, never into the event loop.
 */
export function createSessionDeleteHandler(
  target: RemoteBridgeTarget,
  checkLive?: CheckPurgeLiveness,
): (req: IncomingMessage, res: ServerResponse, sessionId: string) => void {
  return (req, res, sessionId) => {
    if (req.method !== "POST") {
      sendText(res, 405, "method not allowed");
      return;
    }
    void handleDelete(target, req, res, sessionId, checkLive).catch(() => {
      if (res.headersSent) res.destroy();
      else sendText(res, 500, "internal error");
    });
  };
}
