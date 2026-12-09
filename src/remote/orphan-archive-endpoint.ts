/**
 * Read-only session liveness probe for the maintenance sweep (hub
 * POST /api/maintenance/orphan-archives), served on the bridge's loopback
 * HTTP server as POST /sessions/orphan-archives.
 *
 * Why this exists: the desktop App's archive management can only permanently
 * delete a session the CLI store still holds — its preview answers
 * `not-found` otherwise (`permanent-deletion.ts` → `listOwnedSessionTrees`),
 * and there is no "data already gone, drop the index row" path upstream. A
 * CLI store rebuilt or migrated leaves task-index rows behind with no bytes
 * behind them, and those rows can never be removed from the App.
 *
 * The sweep asks THIS bridge whether each candidate is still real, because
 * the bridge's backend is the same store the App's deletion face talks to.
 * The verdict comes from the upstream v4 deletion preview itself — the one
 * authority on "is there session data here?", so no CLI schema knowledge
 * lives in this repo:
 *
 *   blockedReason "not-found"  → dead  (the store does not have the session)
 *   completed                  → dead  (a deletion already finished; row left)
 *   anything else              → alive (running / in-use / identity mismatch /
 *                                preview failed — never destroy on a guess)
 *
 * Two steps, because the preview is NOT cheap for a session that still
 * exists: for a root with artifact files it runs upstream's artifact
 * reference scan (13 synchronous full-table scans — 27 s for the heaviest one
 * on a 7.4 GB store, blocking the asked backend's event loop for each), and
 * the first cut asked it once per root, so every live session burned its
 * whole RPC timeout there and answered nothing.
 *
 *   1. `probeGoneBackendSessions` — the #376 oracle, an indexed
 *      `session/list {sessionIds}` per 64 ids — tells which candidates the
 *      store no longer lists. A LISTED one is alive by construction: its tree
 *      is non-empty and it holds no purge receipt, so the preview can answer
 *      neither `not-found` nor `completed`. It is never previewed.
 *   2. Only the no-longer-listed ids go to `deletionPreviewBatch` (≤ 100 per
 *      call — upstream runs the reference scan once per BATCH, which is why
 *      the batch face exists at all). Their verdict is the preview's, and
 *      only a `dead` one ever removes a row.
 *
 * The probe writes nothing. Deleting the index row is the hub's step, and
 * it only ever runs on a `dead` verdict.
 */

import type { IncomingMessage, ServerResponse } from "node:http";

import type {
  BridgeOrphanInspectionOutcome,
  OrphanInspectionTarget,
  OrphanInspectionVerdict,
} from "./bridge-target.js";

/**
 * A proven-gone batch may still run upstream's reference scan (one of its
 * roots holding artifact files), so it gets room far past an ordinary RPC. A
 * timeout answers alive, never dead.
 */
const PREVIEW_BATCH_TIMEOUT_MS = 240_000;

/** Upstream's per-call root cap (`V4_SESSION_DELETION_PREVIEW_BATCH_MAX`). */
const PREVIEW_BATCH_SIZE = 100;

/** `v4SessionDeletionParamsSchema`'s id charset — strict zod rejects a whole batch holding anything else. */
const SAFE_SESSION_ID = /^[A-Za-z0-9_-]+$/;

/** A whole group's candidate list is one small JSON body. */
const MAX_BODY_BYTES = 1 << 20;
const MAX_ITEMS = 500;

interface BackendLike {
  request(
    id: number,
    method: string,
    params: unknown,
    timeoutMs?: number,
  ): Promise<{ result?: unknown; error?: { message?: string } }>;
}

/** The only preview fields the verdict reads (strict-zod upstream; read leniently). */
interface DeletionPreview {
  blockedReason?: string;
  completed?: boolean;
}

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

function alive(sessionId: string, reason?: string): OrphanInspectionVerdict {
  return { sessionId, verdict: "alive", ...(reason ? { reason } : {}) };
}

/**
 * One candidate's verdict from its batch entry — `{ preview }` or
 * `{ error: { code } }` in upstream's shape. Anything that is not a plain
 * `not-found` / `completed` answers alive.
 */
function verdictOf(sessionId: string, item: unknown): OrphanInspectionVerdict {
  const entry = (item ?? null) as { preview?: DeletionPreview; error?: { code?: string } } | null;
  if (!entry || typeof entry !== "object") return alive(sessionId, "preview failed: no answer");
  if (entry.error) return alive(sessionId, `preview failed: ${entry.error.code ?? "unknown"}`);
  const preview = entry.preview ?? {};
  if (preview.completed === true) return { sessionId, verdict: "dead", reason: "completed" };
  if (preview.blockedReason === "not-found")
    return { sessionId, verdict: "dead", reason: "not-found" };
  return alive(sessionId, preview.blockedReason || undefined);
}

/**
 * Inspect a batch; results keep the input order so the hub can align them
 * with its own candidate list. Never throws: a transport or schema failure
 * is an `alive` verdict with the reason, so one unreachable session cannot
 * hide the dead ones in its batch and no row is ever dropped on an
 * unanswered question.
 */
export async function inspectSessionLiveness(
  server: {
    ensureBackend(): Promise<BackendLike>;
    nextId(): number;
    /** The #376 oracle: the ids `session/list {sessionIds}` no longer answers. */
    probeGoneBackendSessions(ids: string[]): Promise<Set<string>>;
  },
  items: OrphanInspectionTarget[],
): Promise<BridgeOrphanInspectionOutcome> {
  const backend = await server.ensureBackend();
  const verdicts = new Map<string, OrphanInspectionVerdict>();
  // An id upstream's strict schema would reject must not fail its whole
  // batch: it is answered here and never sent.
  const askable = items.filter((item) => SAFE_SESSION_ID.test(item.sessionId));
  const gone = await server.probeGoneBackendSessions(askable.map((item) => item.sessionId));
  const pending = new Map<string, OrphanInspectionTarget>();
  for (const item of askable)
    if (gone.has(item.sessionId) && !pending.has(item.sessionId)) pending.set(item.sessionId, item);
  const queue = [...pending.values()];
  for (let at = 0; at < queue.length; at += PREVIEW_BATCH_SIZE) {
    const chunk = queue.slice(at, at + PREVIEW_BATCH_SIZE);
    let answer: { results?: unknown } | undefined;
    let failure: string | undefined;
    try {
      const resp = await backend.request(
        server.nextId(),
        "v4/storage/sessionData/deletionPreviewBatch",
        {
          items: chunk.map((item) => ({
            sessionId: item.sessionId,
            workspace: { workspacePath: item.workspacePath },
          })),
        },
        PREVIEW_BATCH_TIMEOUT_MS,
      );
      if (resp.error) failure = resp.error.message ?? "unknown";
      else answer = (resp.result ?? {}) as { results?: unknown };
    } catch (e) {
      failure = e instanceof Error ? e.message : String(e);
    }
    // Results follow the items' order; a short answer leaves the rest
    // unjudged, and `verdictOf` answers those alive.
    const results = Array.isArray(answer?.results) ? answer.results : [];
    chunk.forEach((item, index) =>
      verdicts.set(
        item.sessionId,
        failure
          ? alive(item.sessionId, `preview failed: ${failure}`)
          : verdictOf(item.sessionId, results[index]),
      ),
    );
  }
  return {
    results: items.map((item) =>
      !SAFE_SESSION_ID.test(item.sessionId)
        ? alive(item.sessionId, "unsupported session id")
        : (verdicts.get(item.sessionId) ?? alive(item.sessionId)),
    ),
  };
}

/** Parse the request body into a validated candidate list; null = rejected. */
async function readItems(req: IncomingMessage): Promise<OrphanInspectionTarget[] | null> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    total += (chunk as Buffer).length;
    if (total > MAX_BODY_BYTES) return null;
    chunks.push(chunk as Buffer);
  }
  if (!chunks.length) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return null;
  }
  const raw = (parsed as { items?: unknown } | null)?.items;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_ITEMS) return null;
  const items: OrphanInspectionTarget[] = [];
  for (const entry of raw) {
    const sessionId = (entry as { sessionId?: unknown } | null)?.sessionId;
    const workspacePath = (entry as { workspacePath?: unknown } | null)?.workspacePath;
    if (typeof sessionId !== "string" || !sessionId) return null;
    if (typeof workspacePath !== "string" || !workspacePath) return null;
    items.push({ sessionId, workspacePath });
  }
  return items;
}

/**
 * Build the POST /sessions/orphan-archives handler. Mounted only for a
 * target that carries `inspectSessions` (capability gate, ADR-0040).
 */
export function createOrphanArchiveHandler(target: {
  inspectSessions?: (items: OrphanInspectionTarget[]) => Promise<BridgeOrphanInspectionOutcome>;
}): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    if (req.method !== "POST") {
      sendText(res, 405, "method not allowed");
      return;
    }
    const inspect = target.inspectSessions;
    if (!inspect) {
      sendText(res, 404, "not supported by this engine");
      return;
    }
    void (async () => {
      const items = await readItems(req);
      if (!items) {
        sendText(res, 400, "invalid items");
        return;
      }
      const outcome = await inspect(items);
      sendJson(res, 200, {
        results: outcome.results.map((r) => ({
          sessionId: r.sessionId,
          verdict: r.verdict,
          ...(r.reason ? { reason: r.reason } : {}),
        })),
      });
    })().catch(() => {
      if (res.headersSent) res.destroy();
      else sendText(res, 500, "internal error");
    });
  };
}
