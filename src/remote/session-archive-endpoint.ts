/**
 * Remote session archive endpoint (ADR-0039 B9), served on the bridge's
 * loopback HTTP server and byte-proxied by the hub at
 * POST /api/instances/{id}/sessions/{sessionId}/archive|unarchive.
 *
 * The flag lives in the shared archive store keyed by the backend session id,
 * so ANY bridge can flip it: the bridge that lists a project's history is
 * seldom the one that ever loaded the conversation. Archiving closes the
 * conversation on THIS bridge when it is the one holding it (the work stops
 * once nobody else holds it — the close contract, ADR-0006); a session this
 * bridge never loaded is only flagged. The V2 face's `session/archive` is the
 * same operation for a connected client.
 */

import type { IncomingMessage, ServerResponse } from "node:http";

import { setSessionArchived } from "../archive-store.js";
import { clearClosedSessionIds } from "../closed-sessions.js";
import type { ZcodeAcpServer } from "../server.js";
import { log } from "../utils.js";
import type { RemoteBridgeTarget } from "./bridge-target.js";
import { announceSessionClosed, retireSession } from "./session-close-endpoint.js";

function sendText(res: ServerResponse, code: number, message: string): void {
  if (res.writableEnded) return;
  res.writeHead(code, { "Content-Type": "text/plain" });
  res.end(message);
}

function sendJson(res: ServerResponse, body: Record<string, unknown>): void {
  const payload = JSON.stringify(body);
  res.writeHead(200, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

/**
 * ZCode's archive hook: the flag is keyed by the backend session id, and
 * archiving also retires the conversation on THIS bridge when it holds it.
 */
export async function archiveZcodeSession(
  server: ZcodeAcpServer,
  sessionId: string,
  archive: boolean,
): Promise<{ sessionIds: string[] }> {
  const zcodeSid = server.resolveSid(sessionId) ?? sessionId;
  if (!(await setSessionArchived(zcodeSid, archive))) throw new Error("archive store unavailable");
  let spellings = [sessionId];
  if (archive) {
    // Unknown here (never loaded by this bridge) is fine: the flag is the archive.
    const outcome = await retireSession(server, sessionId, { force: true });
    if (!("error" in outcome)) {
      await announceSessionClosed(server, outcome);
      spellings = outcome.aliases;
    }
  } else {
    // Unarchiving re-opens the conversation: the archive's retirement stamp
    // would otherwise refuse its next automatic load.
    clearClosedSessionIds([...server.sessionAliases(sessionId), zcodeSid]);
  }
  return { sessionIds: spellings };
}

async function handleArchive(
  target: Pick<RemoteBridgeTarget, "archiveSession">,
  res: ServerResponse,
  sessionId: string,
  archive: boolean,
): Promise<void> {
  const { sessionIds } = await target.archiveSession(sessionId, archive);
  log(`remote: session ${sessionId.slice(0, 8)} ${archive ? "archived" : "unarchived"}`);
  sendJson(res, { ok: true, archived: archive, sessionIds });
}

/** The `/sessions/{id}/archive` (or `/unarchive`) request handler. */
export function createSessionArchiveHandler(
  target: Pick<RemoteBridgeTarget, "archiveSession">,
  archive: boolean,
): (req: IncomingMessage, res: ServerResponse, sessionId: string) => void {
  return (req, res, sessionId) => {
    if (req.method !== "POST") {
      sendText(res, 405, "method not allowed");
      return;
    }
    req.resume();
    void handleArchive(target, res, sessionId, archive).catch(() => {
      if (res.headersSent) res.destroy();
      else sendText(res, 500, "internal error");
    });
  };
}
