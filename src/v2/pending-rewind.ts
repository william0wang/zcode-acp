/**
 * Standard rewinds (`session/rewind`) waiting for the prompt that carries
 * them, by backend session. Upstream has no command that cuts the history
 * without new input (`editUserQuery` needs the replacement text and starts
 * the turn at once), so `session/rewind` records the cut here and the
 * session's next V2 prompt sends it as the edit (`sendFusedRewind` in
 * handlers/rewind.ts). Until then every history read is cut at the rewound
 * message — the view `session_rewound` gave the clients. In memory alone: a
 * bridge restart drops it, and a re-attaching client reads the store as it
 * is, which is the truth (nothing was asked of upstream yet).
 *
 * The queue's drain nudge reads the same registry (v2/queue.ts): the prompt
 * that carries the edit starts the replacement turn, and a queued item waits
 * for THAT turn's end.
 */

import type { ZcodeAcpServer } from "../server.js";

/** A standard `session/rewind` waiting for the prompt that carries it. */
export interface PendingRewind {
  /** The user message the cut removes, with everything after it. */
  messageId: string;
  cursorId: string;
  /** That message's text as the store holds it: a prompt carrying it is the regenerate. */
  text: string | null;
  /** The reply a regenerate re-runs (its row's entityId); null when the turn gave none. */
  retry: string | null;
}

const pendingRewinds = new WeakMap<ZcodeAcpServer, Map<string, PendingRewind>>();

/** The rewind a session's next prompt carries, if any. */
export function pendingRewindOf(
  server: ZcodeAcpServer,
  zcodeSid: string,
): PendingRewind | undefined {
  return pendingRewinds.get(server)?.get(zcodeSid);
}

export function setPendingRewind(
  server: ZcodeAcpServer,
  zcodeSid: string,
  pending: PendingRewind | null,
): void {
  let bySid = pendingRewinds.get(server);
  if (!bySid) pendingRewinds.set(server, (bySid = new Map()));
  if (pending) bySid.set(zcodeSid, pending);
  else bySid.delete(zcodeSid);
}

/** Drop a session's pending rewind: its cut is void. */
export function forgetPendingRewind(server: ZcodeAcpServer, zcodeSid: string): void {
  setPendingRewind(server, zcodeSid, null);
}
