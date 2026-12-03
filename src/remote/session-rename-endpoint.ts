/**
 * Remote session rename endpoint, served on the bridge's loopback HTTP server
 * and byte-proxied by the hub at
 * POST /api/instances/{id}/sessions/{sessionId}/rename (JSON body: {title}).
 *
 * A rename is the ONLY way a session title changes after its one-shot
 * auto-title (set once at the first prompt, finalized by the first backend
 * `generated` push). The shared `renameSessionCore` applies it everywhere:
 * in-memory pins + discovery summary for the full alias group, the backend's
 * v4 `renameSession` command (titleSource=custom, sticky), the App's
 * tasks-index with title_overridden=1, and a `session_info_update` broadcast
 * so attached editors and phones update live.
 */

import type { IncomingMessage, ServerResponse } from "node:http";

import { renameSessionCore } from "../handlers/session-titles.js";
import type { ZcodeAcpServer } from "../server.js";
import { log } from "../utils.js";
import type { BridgeRenameOutcome, RemoteBridgeTarget } from "./bridge-target.js";

const MAX_BODY_BYTES = 4096;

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

/**
 * Read the request body as JSON without trusting Content-Type — the hub's
 * forward-and-relay proxy pipes bytes through without forwarding headers.
 */
async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new Error("body too large");
    chunks.push(chunk as Buffer);
  }
  if (chunks.length === 0) return undefined;
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

/**
 * ZCode's rename hook: all surfaces (alias group, backend v4 renameSession,
 * tasks-index pin, session_info_update broadcast) are applied by the shared
 * core — see renameSessionCore for why the backend MUST be told too.
 */
export async function renameZcodeSession(
  server: ZcodeAcpServer,
  sessionId: string,
  rawTitle: string,
): Promise<BridgeRenameOutcome> {
  if (!server.sessionSummaries.has(sessionId)) {
    return { ok: false, code: 404, message: "unknown session" };
  }
  const { title } = await renameSessionCore(server, sessionId, rawTitle);
  return { ok: true, title };
}

async function handleRename(
  target: RemoteBridgeTarget,
  req: IncomingMessage,
  res: ServerResponse,
  sessionId: string,
): Promise<void> {
  let body: unknown;
  try {
    body = await readJsonBody(req);
  } catch {
    sendText(res, 400, "invalid body");
    return;
  }
  const rawTitle = (body as { title?: unknown } | undefined)?.title;
  if (typeof rawTitle !== "string" || rawTitle.trim().length === 0) {
    sendText(res, 400, "title required");
    return;
  }
  // The route is mounted only when the hook exists; the guard keeps a
  // hand-built handler honest.
  if (!target.renameSession) {
    sendText(res, 404, "rename not supported by this engine");
    return;
  }
  const outcome = await target.renameSession(sessionId, rawTitle);
  if (!outcome.ok) {
    sendText(res, outcome.code, outcome.message);
    return;
  }
  log(`remote: session ${sessionId.slice(0, 8)} renamed to "${outcome.title}"`);
  sendJson(res, 200, { ok: true, title: outcome.title });
}

/**
 * Build the /sessions/{id}/rename request handler for the loopback endpoint.
 * Async failures degrade to a status code, never into the event loop.
 */
export function createSessionRenameHandler(
  target: RemoteBridgeTarget,
): (req: IncomingMessage, res: ServerResponse, sessionId: string) => void {
  return (req, res, sessionId) => {
    if (req.method !== "POST") {
      sendText(res, 405, "method not allowed");
      return;
    }
    void handleRename(target, req, res, sessionId).catch(() => {
      if (res.headersSent) res.destroy();
      else sendText(res, 500, "internal error");
    });
  };
}
