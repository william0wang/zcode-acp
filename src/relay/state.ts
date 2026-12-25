/**
 * Minimal `state_update` synthesis for a Relay Bridge (ADR-0040 §2).
 *
 * V2 clients read turn progress from `state_update` snapshots; an ACP v1
 * agent may send none. The relay derives the lifecycle from what it knows —
 * `running` when a prompt goes upstream, `requires_action` while one of the
 * upstream's requests to the client is open, `idle` when the upstream's
 * `session/prompt` answers. Snapshots are idempotent for the client, so a
 * native agent's own `running` / `requires_action` merely repeat the relay's;
 * the end-of-turn `idle` alone is gated per turn, because a second one could
 * contradict the upstream's `stopReason`.
 */

import type { TurnClocks } from "./turn-clock.js";

export type RelayPhase = "idle" | "running" | "requires_action";

type Emit = (sessionId: string, update: Record<string, unknown>) => void;

/**
 * One turn's identity. A turn's end settles THAT turn only: a session closed
 * and reopened while its old prompt was still unwinding upstream must not
 * have the old completion overwrite the new turn's phase.
 */
export interface TurnToken {
  readonly sessionId: string;
}

interface Turn extends TurnToken {
  /** The upstream reported `idle` for this turn itself. */
  nativeIdle: boolean;
}

export class RelayState {
  private readonly turns = new Map<string, Turn>();
  private readonly openAsks = new Map<string, number>();
  private readonly phases = new Map<string, RelayPhase>();

  constructor(private readonly emit: Emit) {}

  /** A prompt left the Bridge Queue for the upstream; the token ends this turn. */
  turnStarted(sessionId: string): TurnToken {
    const turn: Turn = { sessionId, nativeIdle: false };
    this.turns.set(sessionId, turn);
    this.phases.set(sessionId, "running");
    this.emit(sessionId, { sessionUpdate: "state_update", state: "running" });
    return turn;
  }

  /** The token's turn, unless a newer one (or a forget) took the session over. */
  private current(token: TurnToken): Turn | undefined {
    const turn = this.turns.get(token.sessionId);
    return turn === token ? turn : undefined;
  }

  /** An upstream `session/update` is passing through; record what it reports. */
  observe(sessionId: string, update: Record<string, unknown>): void {
    if (update["sessionUpdate"] !== "state_update") return;
    const state = update["state"];
    if (state === "idle") {
      const turn = this.turns.get(sessionId);
      if (turn) turn.nativeIdle = true;
    }
    if (state === "running" || state === "idle" || state === "requires_action") {
      this.phases.set(sessionId, state);
    }
  }

  /**
   * The upstream's `session/prompt` answered. `clocks` ride the idle snapshot
   * as `_meta.zcode` — the tps denominator the ZCode face publishes the same
   * way (ADR-0037); the caller passes them only for a turn that reported
   * usage. `tps` is the turn rate computed off them (ADR-0037, 2026-12-11
   * amendment), present when the turn reported output tokens. A relay
   * publishes no rate while a turn runs: an engine may hand its thought over
   * once, as a summary, so its tokens cannot be estimated from the stream.
   * The turn's token counts travel on the standard `token_usage` /
   * `usage_update.cumulativeUsage` updates ahead of this snapshot, never as
   * the removed `usage` field.
   */
  turnEnded(token: TurnToken, stopReason: string, clocks?: TurnClocks, tps?: number): void {
    const turn = this.current(token);
    if (!turn) return;
    this.turns.delete(token.sessionId);
    this.openAsks.delete(token.sessionId);
    this.phases.set(token.sessionId, "idle");
    if (turn.nativeIdle) return;
    this.emit(token.sessionId, {
      sessionUpdate: "state_update",
      state: "idle",
      stopReason,
      ...(clocks ? { _meta: { zcode: { ...clocks, ...(tps !== undefined ? { tps } : {}) } } } : {}),
    });
  }

  /** The upstream's `session/prompt` failed (errored, timed out, or died). */
  turnFailed(token: TurnToken, failure: { code?: number; message: string }): void {
    const turn = this.current(token);
    if (!turn) return;
    this.turns.delete(token.sessionId);
    this.openAsks.delete(token.sessionId);
    this.phases.set(token.sessionId, "idle");
    if (turn.nativeIdle) return;
    this.emit(token.sessionId, {
      sessionUpdate: "state_update",
      state: "idle",
      stopReason: "error",
      error: {
        code: typeof failure.code === "number" ? failure.code : -32603,
        message: failure.message,
      },
    });
  }

  /** The upstream asked the client something (permission, elicitation). */
  askOpened(sessionId: string): void {
    this.openAsks.set(sessionId, (this.openAsks.get(sessionId) ?? 0) + 1);
    // Outside any turn it changes no turn state; a second dialog on a session
    // already waiting says nothing new (snapshots are idempotent, not chatty).
    if (!this.turns.has(sessionId) || this.phaseOf(sessionId) === "requires_action") return;
    this.phases.set(sessionId, "requires_action");
    this.emit(sessionId, { sessionUpdate: "state_update", state: "requires_action" });
  }

  /** One of the session's open asks settled. */
  askSettled(sessionId: string): void {
    const remaining = Math.max(0, (this.openAsks.get(sessionId) ?? 0) - 1);
    if (remaining === 0) this.openAsks.delete(sessionId);
    else this.openAsks.set(sessionId, remaining);
    if (remaining > 0 || !this.turns.has(sessionId)) return; // still blocked, or the turn is over
    this.phases.set(sessionId, "running");
    this.emit(sessionId, { sessionUpdate: "state_update", state: "running" });
  }

  phaseOf(sessionId: string): RelayPhase {
    return this.phases.get(sessionId) ?? "idle";
  }

  /**
   * The session's current state as a `state_update`. V2 clients read turn
   * progress from snapshots alone, so a resuming one is told the phase before
   * its request answers — the response alone implies none.
   */
  snapshot(sessionId: string): Record<string, unknown> {
    return { sessionUpdate: "state_update", state: this.phaseOf(sessionId) };
  }

  forget(sessionId: string): void {
    this.turns.delete(sessionId);
    this.openAsks.delete(sessionId);
    this.phases.delete(sessionId);
  }
}
