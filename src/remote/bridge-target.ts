/**
 * Minimal contract shared by the ZCode Bridge (`ZcodeAcpServer`, through
 * `zcodeBridgeTarget`) and the Relay Bridge (`AcpRelayServer`) so the loopback
 * HTTP/WebSocket endpoint and the hub heartbeat (`src/remote/*`) serve every
 * backend kind uniformly without reaching into ZCode-specific internals
 * (ADR-0040).
 *
 * Leaf module: the shared record types live here and are re-exported by the
 * endpoint modules, so the import graph stays acyclic.
 */

import type { ClientRegistry } from "./broadcast.js";
import type { CheckPurgeLiveness } from "./purge-executor.js";
import type { QueuedPurgeRequest, QueuedPurgeResponse } from "./purge-queue.js";

export type SessionRunStatus = "running" | "idle";

export interface SessionStatusEntry {
  sessionId: string;
  title?: string;
  status: SessionRunStatus;
  updatedAt: number;
}

/** One heartbeat/discovery session entry (ADR-0005 adds `status`). */
export interface AdvertisedSession {
  sessionId: string;
  title?: string;
  updatedAt: number;
  status: SessionRunStatus;
}

/** Parsed pagination query; null = a malformed value the caller must 400. */
export interface SessionListQuery {
  limit: number;
  /** updatedAt (ms) of the cursor row: only older rows — or tied, see beforeId. */
  before?: number;
  /** sessionId of the cursor row: excludes it and already-shown tied rows. */
  beforeId?: string;
}

export interface ServeTerminateDecision {
  /** Terminate this bridge once the close response has flushed. */
  terminate: boolean;
  /** Foreground process-group id of the incubated TUI tree; absent = headless. */
  tuiPgid?: number;
}

export interface RetireOutcome {
  /** Every spelling this bridge knows for the conversation. */
  aliases: string[];
  /** Serve-origin only: the bridge should terminate once the response flushed. */
  terminate: ServeTerminateDecision | null;
}

/** One history row returned by the loopback `/sessions` endpoint. */
export interface BridgeHistorySession {
  sessionId: string;
  cwd: string;
  title?: string | null;
  updatedAt?: string | null;
  archived: boolean;
  live: false;
  running: false;
  workflowActivity?: unknown;
}

/** One page returned by the loopback `/sessions` endpoint. */
export interface BridgeHistoryPage {
  sessions: BridgeHistorySession[];
  nextCursor: { before: number; beforeId: string } | null;
}

/** One user or assistant message in a normalized handoff transcript (ADR-0040). */
export interface HandoffTranscriptEntry {
  role: "user" | "assistant";
  text: string;
  timestamp?: number;
}

/**
 * Engine-agnostic transcript extract for cross-engine Session Handoff
 * (ADR-0040, Phase 3.5).
 */
export interface HandoffTranscript {
  backendKind: string;
  sessionId: string;
  title?: string;
  workspacePath: string;
  compactionSummary?: string;
  entries: HandoffTranscriptEntry[];
  touchedFiles: string[];
}

export type BridgeRenameOutcome =
  { ok: true; title: string } | { ok: false; code: number; message: string };

export interface BridgeDeleteOutcome {
  code: number;
  body: Record<string, unknown> | string;
}

/** One candidate row the maintenance sweep asks about. */
export interface OrphanInspectionTarget {
  sessionId: string;
  workspacePath: string;
}

/**
 * Read-only verdict about whether a session still exists in the backend
 * store. `dead` means the backend itself says the session data is gone (the
 * v4 deletion face answers `not-found`, or a deletion already completed) —
 * the task-index row is a leftover nobody can act on. `alive` means the row
 * may have a conversation behind it, so it is preserved.
 */
export interface OrphanInspectionVerdict {
  sessionId: string;
  verdict: "dead" | "alive";
  /** Upstream's own reason ('not-found', 'completed', 'running', a failure…). */
  reason?: string;
}

export interface BridgeOrphanInspectionOutcome {
  results: OrphanInspectionVerdict[];
}

/**
 * Consumed by `src/remote/endpoint.ts` and the sibling HTTP handlers. The
 * core members plus the five required hooks back the routes every bridge
 * serves; the optional ones are capability-gated and their routes are mounted
 * only when the hook exists.
 */
export interface RemoteBridgeTarget {
  readonly backendKind: string;
  readonly clients: ClientRegistry;
  /** Session root per session id — the `/fs` endpoint's scope (ADR-0004). */
  readonly sessionCwds: ReadonlyMap<string, string>;

  workspaceLabel(): string;

  /** Live advertised sessions for the hub heartbeat. */
  collectAdvertisedSessions(): Promise<AdvertisedSession[]>;
  /** Live session statuses for GET /status. */
  collectSessionStatuses(): SessionStatusEntry[];
  /** Close/retire a session for POST /sessions/{id}/close. */
  closeSession(
    sessionId: string,
    opts: { force: boolean },
  ): Promise<RetireOutcome | { error: "unknown" | "running" }>;
  /** Flip archive state for POST /sessions/{id}/archive|unarchive. */
  archiveSession(sessionId: string, archive: boolean): Promise<{ sessionIds: string[] }>;
  /** Paginated resumable history for GET /sessions. */
  listHistorySessions(query: SessionListQuery): Promise<BridgeHistoryPage>;
  /** Rename a session; only when the engine advertises it. */
  renameSession?(sessionId: string, title: string): Promise<BridgeRenameOutcome>;
  /** Delete a session; only when the engine advertises it. */
  deleteSession?(
    sessionId: string,
    opts: { purge: boolean },
    checkLive?: CheckPurgeLiveness,
  ): Promise<BridgeDeleteOutcome>;
  purgeQueuedSession?(
    request: QueuedPurgeRequest,
    checkLive?: CheckPurgeLiveness,
  ): Promise<QueuedPurgeResponse>;
  queuedPurgeGeneration?(): number;
  collectPurgeLiveSessionIds?(): string[];
  /**
   * Read-only liveness check for maintenance: does the backend still hold
   * this session's data? Only when the engine's backend speaks the v4
   * deletion face.
   */
  inspectSessions?(items: OrphanInspectionTarget[]): Promise<BridgeOrphanInspectionOutcome>;
  /** Export a normalized transcript for Session Handoff (Phase 3.5). */
  exportTranscript?(sessionId: string): Promise<HandoffTranscript | null>;
}
