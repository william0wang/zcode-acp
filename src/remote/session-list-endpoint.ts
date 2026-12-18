/**
 * Remote session history endpoint (ADR-0015, amended by ADR-0017), served on
 * the bridge's loopback HTTP server and wrapped by the hub at
 * GET /api/projects/sessions?workspacePath=…
 *
 * Discovery (the heartbeat payload) deliberately lists only RUNNING-scoped
 * sessions — deriving membership from the store would flood it with every
 * retired conversation. This endpoint is the deliberate counterpart: the
 * project's backend session store, closed conversations included, so a
 * remote client can pick one and resume it with `session/load` (pass-through
 * resume accepts raw backend ids). Conversations this bridge currently
 * holds — live, or with a turn in flight — are NOT listed: they are
 * discovery's subject, and offering them for resume would let a client load
 * one onto a second bridge (two backend processes, one conversation).
 * Sessions held by a DIFFERENT bridge of the same workspace are invisible
 * here — the two id spaces are unreconciled by design (ADR-0015 §5).
 *
 * Long-lived projects hold dozens of sessions, so the listing is PAGINATED:
 * newest first (updatedAt descending, sessionId descending as the tiebreak so
 * pages are stable), `limit` per page (default 20, max 200), and a composite
 * cursor for "load more": `?before=<ms>&beforeId=<sessionId>` names the last
 * row of the previous page, so one millisecond holding more rows than a page
 * never skips or repeats them. The response carries `nextCursor`
 * (`{before, beforeId}`, null on the last page). The backend `session/list`
 * accepts a limit but no offset. Each request fetches the workspace candidate
 * set, excludes live/running sessions, then applies the HTTP page window.
 *
 * Returned rows keep the `live`/`running` fields for shape compatibility —
 * they are always false now (executing conversations never reach a page).
 * The workspace is never client-chosen: `listSessions` pins serve mode to
 * the process cwd (ADR-0014), and the editor case passes the bridge's own
 * project cwd.
 */

import type { IncomingMessage, ServerResponse } from "node:http";

import { readArchiveFlags } from "../archive-store.js";
import { ZCODE_KIND } from "../engines/registry.js";
import { listSessions } from "../handlers/session.js";
import type { ZcodeAcpServer } from "../server.js";
import { workflowActivityBySession } from "../settings/workflow.js";
import type { BridgeHistoryPage, RemoteBridgeTarget, SessionListQuery } from "./bridge-target.js";
import { runningZcodeSids } from "./status-endpoint.js";

export type { SessionListQuery };

/** Rows per page when the client sends no limit. */
export const DEFAULT_SESSION_LIMIT = 20;
/** Hard cap — a bigger ask is clamped, not refused. */
export const MAX_SESSION_LIMIT = 200;

/** Opaque backend session id — the charset `beforeId` may travel as. */
const SESSION_ID_RE = /^[\w.:-]+$/;

/** Parse ?limit=&before=&beforeId=; limit clamped into [1, MAX]. */
export function parseSessionListQuery(searchParams: URLSearchParams): SessionListQuery | null {
  const limitRaw = searchParams.get("limit");
  const beforeRaw = searchParams.get("before");
  const beforeIdRaw = searchParams.get("beforeId");
  let limit = DEFAULT_SESSION_LIMIT;
  if (limitRaw !== null) {
    if (!/^\d+$/.test(limitRaw)) return null;
    const parsed = parseInt(limitRaw, 10);
    if (parsed < 1) return null;
    limit = Math.min(parsed, MAX_SESSION_LIMIT);
  }
  let before: number | undefined;
  if (beforeRaw !== null) {
    if (!/^\d+$/.test(beforeRaw)) return null;
    before = parseInt(beforeRaw, 10);
  }
  if (beforeIdRaw !== null && !SESSION_ID_RE.test(beforeIdRaw)) return null;
  return { limit, before, beforeId: beforeIdRaw ?? undefined };
}

/** ISO string → ms epoch; absent/unparsable sorts oldest (0). */
function updatedAtMs(iso: string | null | undefined): number {
  if (!iso) return 0;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? 0 : t;
}

function sendText(res: ServerResponse, code: number, message: string): void {
  if (res.writableEnded) return;
  res.writeHead(code, { "Content-Type": "text/plain" });
  res.end(message);
}

/**
 * Backend sids this bridge currently holds live — a turn in flight or a
 * hasActivity session summary. The history listing excludes these rows (they
 * are discovery's subject), and the delete endpoint refuses them (409):
 * deleting history is its job, stopping a live conversation is stop's.
 */
export function liveZcodeSids(server: ZcodeAcpServer): Set<string> {
  const live = runningZcodeSids(server);
  for (const [acpSid, summary] of server.sessionSummaries) {
    if (!summary.hasActivity) continue;
    const zcodeSid = server.resolveSid(acpSid);
    if (zcodeSid) live.add(zcodeSid);
  }
  return live;
}

/**
 * ZCode's history hook: the project's backend session store, windowed to one
 * page (see the module comment for the membership and cursor rules).
 */
export async function listZcodeHistory(
  server: ZcodeAcpServer,
  query: SessionListQuery,
): Promise<BridgeHistoryPage> {
  const { sessions } = await listSessions(
    server,
    { cwd: server.projectCwd() },
    Number.MAX_SAFE_INTEGER,
  );
  // Executing conversations are not resumable history: this bridge's live
  // sessions (discovery membership, hasActivity-gated) and its in-flight
  // turns are excluded BEFORE sorting and windowing, so pages stay dense and
  // every cursor keeps naming the exact next row. Pre-parse `updatedAtMs` once
  // per candidate (Schwartzian transform) and apply the cursor predicate before
  // sorting so `Date.parse` runs O(N) instead of O(N log N).
  const live = liveZcodeSids(server);
  const before = query.before;
  const beforeId = query.beforeId;
  const candidates: Array<{ session: (typeof sessions)[number]; updatedAtMs: number }> = [];
  for (const s of sessions) {
    if (live.has(s.sessionId)) continue;
    const ms = updatedAtMs(s.updatedAt);
    if (before !== undefined) {
      if (ms !== before) {
        if (!(ms < before)) continue;
      } else if (beforeId === undefined || !(s.sessionId < beforeId)) {
        // Tied with the cursor row: keep only ids strictly after it in the
        // (descending) id order. Without beforeId (hand-rolled query) tied
        // rows are conservatively dropped — our own cursor always names it.
        continue;
      }
    }
    candidates.push({ session: s, updatedAtMs: ms });
  }
  // Newest first; the id tiebreak makes the order total, and the composite
  // cursor names the exact last row, so pages never repeat or skip rows —
  // even when a single millisecond holds more rows than a page.
  candidates.sort(
    (a, b) =>
      b.updatedAtMs - a.updatedAtMs ||
      (a.session.sessionId > b.session.sessionId
        ? -1
        : a.session.sessionId < b.session.sessionId
          ? 1
          : 0),
  );
  const page = candidates.slice(0, query.limit);
  const lastRow = page.length > 0 ? page[page.length - 1]! : undefined;
  const nextCursor =
    candidates.length > query.limit && lastRow
      ? { before: lastRow.updatedAtMs, beforeId: lastRow.session.sessionId }
      : null;

  // Desktop task-row parity: a history row carries its workflow activity
  // (running count + newest run) when the journal knows any — silently absent
  // when the gate is off or the journal read degrades.
  const activity = await workflowActivityBySession(server);

  const isArchived = page.length > 0 ? readArchiveFlags(ZCODE_KIND) : undefined;

  // The flags stay in the row shape but are constant false: a conversation
  // that was live or running was filtered out above and never reaches a page.
  return {
    sessions: page.map(({ session: s }) => {
      const act = activity.get(s.sessionId);
      return {
        ...s,
        live: false as const,
        running: false as const,
        // Archived conversations stay listed here, flagged (ADR-0039 B9).
        archived:
          typeof s.sessionId === "string" && s.sessionId.length > 0 && isArchived!(s.sessionId),
        ...(act ? { workflowActivity: act } : {}),
      };
    }),
    nextCursor,
  };
}

async function handleList(
  target: Pick<RemoteBridgeTarget, "listHistorySessions">,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  // Consume any request body so the client's connection drains cleanly.
  req.resume();

  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const query = parseSessionListQuery(url.searchParams);
  if (!query) {
    sendText(res, 400, "invalid limit/before — positive integers expected");
    return;
  }

  const body = JSON.stringify(await target.listHistorySessions(query));
  res.writeHead(200, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body),
    // Listing pages poll on refresh; a stale copy would resurrect closed rows.
    "Cache-Control": "no-store",
  });
  res.end(body);
}

/**
 * Build the /sessions history request handler for the loopback endpoint.
 * Failures (backend down, spawn refused) degrade to a status code, never
 * into the event loop.
 */
export function createSessionListHandler(
  target: Pick<RemoteBridgeTarget, "listHistorySessions">,
): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      sendText(res, 405, "method not allowed");
      return;
    }
    void handleList(target, req, res).catch((e) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      sendText(res, 502, `session list failed: ${e instanceof Error ? e.message : String(e)}`);
    });
  };
}
