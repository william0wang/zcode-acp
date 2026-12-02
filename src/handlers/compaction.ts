/**
 * Compaction lifecycle (`compaction_update`) for both faces: one compactionId
 * per compaction, sent to the V1 connections that advertised
 * `session.compaction` (the spec's gate) and to the session's V2 holders.
 *
 * The backend's outcome ends the lifecycle. The bridge ends it when the
 * request was explicitly refused or the backend disconnected.
 */

import { randomUUID } from "node:crypto";

import type { ZcodeBackend } from "../backend/client.js";
import type { ZcodeAcpServer } from "../server.js";
import type { WireUpdate } from "../v2/project.js";
import { emitV2 } from "../v2/state.js";
import { enqueueSessionSend } from "./io.js";

type TerminalStatus = "completed" | "failed" | "cancelled";

/**
 * Send to the V1 connections that advertised `session.compaction`, under
 * every alias of the session. V2 handles are excluded by `advertisesSession`.
 */
function emitV1Compaction(server: ZcodeAcpServer, acpSid: string, update: WireUpdate): void {
  const clients = server.clients;
  if (!clients?.snapshot().some((c) => clients.advertisesSession(c, "compaction"))) return;
  for (const sid of server.sessionAliases(acpSid)) {
    void enqueueSessionSend(sid, () =>
      clients.notifyEach("session/update", (_name, c) =>
        clients.advertisesSession(c, "compaction") ? { sessionId: sid, update } : null,
      ),
    ).catch(() => undefined);
  }
}

/** One update object, to both faces: the V1 advertisers and the V2 holders. */
function emitCompaction(server: ZcodeAcpServer, acpSid: string, update: WireUpdate): void {
  emitV1Compaction(server, acpSid, update);
  if (!server.v2?.held(server, acpSid)) return;
  void emitV2(server, acpSid, update).catch(() => undefined);
}

/**
 * The end of a compaction. `error` is a plain string on BOTH faces: the
 * schema types it `string | null` for V1 and V2 alike (SDK 2.12.0
 * `CompactionUpdate`), and an SDK client parses anything else to `undefined`
 * (the field is a catch schema). `WireUpdate` is an untyped record, so
 * nothing type-checks this.
 */
function emitTerminal(
  server: ZcodeAcpServer,
  acpSid: string,
  compactionId: string,
  status: TerminalStatus,
  error?: string,
): void {
  emitCompaction(server, acpSid, {
    sessionUpdate: "compaction_update",
    compactionId,
    status,
    ...(error === undefined ? {} : { error }),
  });
}

/**
 * A compaction started on the session (manual /compact or the auto one).
 * Returns the compactionId it minted.
 */
export function beginCompaction(server: ZcodeAcpServer, acpSid: string): string {
  const zcodeSid = server.resolveSid(acpSid) ?? acpSid;
  const active = server.activeCompactions.get(zcodeSid);
  if (active && active.backend === server.backend) return active.id;
  const compactionId = `compact_${randomUUID()}`;
  server.activeCompactions.set(zcodeSid, { id: compactionId, backend: server.backend });
  emitCompaction(server, acpSid, {
    sessionUpdate: "compaction_update",
    compactionId,
    status: "in_progress",
  });
  return compactionId;
}

/** The backend reported how the session's compaction ended (`state.updated` reasons). */
export function settleCompaction(server: ZcodeAcpServer, zcodeSid: string, reason: string): void {
  const status =
    reason === "session_compacted"
      ? "completed"
      : reason === "session_compact_failed"
        ? "failed"
        : reason === "session_compact_cancelled"
          ? "cancelled"
          : null;
  if (!status) return;
  // A compaction the backend ran on its own never went through beginCompaction:
  // the first update for an id creates the entity.
  const compactionId = server.activeCompactions.get(zcodeSid)?.id ?? `compact_${randomUUID()}`;
  server.activeCompactions.delete(zcodeSid);
  const acpSid = server.resolveAcpSid(zcodeSid);
  if (!acpSid) return;
  emitTerminal(
    server,
    acpSid,
    compactionId,
    status,
    status === "failed" ? "context was not compressed" : undefined,
  );
}

/**
 * Settle the indicated lifecycle if it is still active.
 */
export function failCompaction(
  server: ZcodeAcpServer,
  acpSid: string,
  compactionId: string,
  message: string,
): void {
  const zcodeSid = server.resolveSid(acpSid) ?? acpSid;
  if (server.activeCompactions.get(zcodeSid)?.id !== compactionId) return;
  server.activeCompactions.delete(zcodeSid);
  emitTerminal(server, acpSid, compactionId, "failed", message);
}

export function failBackendCompactions(server: ZcodeAcpServer, backend: ZcodeBackend): void {
  for (const [zcodeSid, active] of server.activeCompactions) {
    if (active.backend !== backend) continue;
    server.activeCompactions.delete(zcodeSid);
    const acpSid = server.resolveAcpSid(zcodeSid);
    if (acpSid)
      emitTerminal(server, acpSid, active.id, "failed", "compaction backend disconnected");
  }
}
