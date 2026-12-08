/**
 * An engine's own conversation store, for the history its upstream cannot
 * replay: a client attaching while a turn runs, or after the agent refused a
 * load (ADR-0040). An engine without one keeps the relay's notice.
 *
 * An implementation reads the store as it is — the bridge keeps no copy of a
 * conversation of its own — and answers what a replay would have sent:
 * V1-shaped `session/update` values in conversation order.
 */
export interface EngineHistory {
  read(sessionId: string): HistoryRead;
  /** The conversation was deleted: drop whatever was kept of it. */
  forget(sessionId: string): void;
}

export type HistoryRead =
  | {
      ok: true;
      updates: Record<string, unknown>[];
      /** Store rows decoded for this answer; the rest came from the decoded view of the last read. */
      read: number;
    }
  | {
      ok: false;
      /**
       * `missing`: the store holds no such conversation. `unreadable`: it holds
       * one that cannot be read — a changed layout above all.
       */
      reason: "missing" | "unreadable";
      detail?: string;
    };
