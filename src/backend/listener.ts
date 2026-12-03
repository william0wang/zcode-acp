/**
 * Event-stream listener and turn monitor.
 *
 * `EventStreamListener` subscribes to ZCode's `session/subscribe` event push
 * (deliveryKind `desktop-continuous`) and queues `session/event` notifications
 * for the turn loop to consume. It tracks a `lastSeq` watermark and can
 * resubscribe from it to recover missed events after a stall.
 *
 * `TurnMonitor` is the legacy snapshot path: a one-shot `session/read` that
 * returns the latest projection. Used for stall reconciliation, but never as
 * proof of protocol progress because a `running` projection may be stale.
 */

import type { ZcodeBackend } from "./client.js";
import type {
  ZcodeEvent,
  ZcodeProjection,
  ZcodeResponse,
  ZcodeSnapshot,
  ZcodeSubscribeResult,
} from "./types.js";
import { log, warn } from "../utils.js";

/** ID generator function (the server's `_next_id`). */
export type NextId = () => number;

/** A pending pollEvent consumer. `done` is set once the promise has settled
 *  (event delivered or timeout fired) so a late event skips it. */
interface Waiter {
  done: boolean;
  resolve: (ev: ZcodeEvent | null) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class EventStreamListener {
  private readonly backend: ZcodeBackend;
  readonly sid: string;
  /** High-watermark of consumed event sequence numbers. */
  lastSeq = 0;
  subscribed = false;
  private readonly queue: ZcodeEvent[] = [];
  private readonly waiters: Waiter[] = [];

  constructor(backend: ZcodeBackend, zcodeSid: string) {
    this.backend = backend;
    this.sid = zcodeSid;
  }

  /**
   * Subscribe and capture the initial snapshot + eventSeq watermark.
   *
   * Returns the snapshot (with projection/messages). Throws on failure,
   * surfacing the backend's real error message (reader dead, timeout, pipe
   * broken, method not found on old CLI, or a session-level business error) so
   * the caller can distinguish root causes instead of seeing a single
   * misleading "version too old" string.
   */
  async subscribe(nextId: NextId): Promise<ZcodeSnapshot> {
    // Retry transient timeouts as a lightweight safety net for cold-start /
    // network blips. The cancel path returns from prompt() at once (the
    // backend ignores session/stop), so a prompt sent right after a cancel
    // CAN reach subscribe while the abandoned turn is still generating —
    // prompt()'s drain gate polls the backend to idle before sending, so
    // residue is gone by the time this subscribes. These retries are just a
    // last-resort cushion.
    //
    // Only `timeout` is retried — non-transient errors (reader dead, pipe
    // broken, method-not-found, session-level business error) fail fast.
    // Each attempt uses a fresh id from `nextId()` (monotonic, never reused), so
    // a late response to an earlier timed-out request is safely discarded by
    // `resolvePending` (no pending entry → dropped).
    //
    // includeSnapshot is FALSE here on purpose. The caller (prompt()) discards
    // the returned snapshot anyway (`void snapshot`) — the projection baseline
    // comes from a separate fetchMessages() call. Asking the backend for a
    // snapshot here only makes it compute a full session snapshot (which grows
    // O(messages) and can take seconds-to-tens-of-seconds on long sessions:
    // observed 3.8s at 267 messages, 38s at 3500 messages) and is the primary
    // cause of subscribe timeouts. The eventSeq watermark is all we need.
    const MAX_ATTEMPTS = 2;
    // Upstream's stdio transport serializes `v4/conversation/inputPrediction`
    // (up to 20s model call) ahead of `session/subscribe` in the same queue:
    // 5s×2 (~10.5s) timed out and killed turns whenever a user pressed Send
    // right after typing (observed 4× on 2026-12-02). 15s×2 (~30.5s) rides out
    // a queued prediction while non-timeout errors still fail fast.
    const SUBSCRIBE_TIMEOUT_MS = 15_000;
    const backoffMs = (attempt: number): number => 500 * attempt; // 0.5s
    let resp: ZcodeResponse;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      resp = await this.backend.request(
        nextId(),
        "session/subscribe",
        {
          sessionId: this.sid,
          deliveryKind: "desktop-continuous",
          includeSnapshot: false,
          // afterSeq deliberately OMITTED: a fresh subscribe wants no replay,
          // and passing an explicit afterSeq makes the backend materialize the
          // missed window into the response (`events`) — with afterSeq: 0 that
          // was the FULL event log, computed and thrown away on every turn
          // (O(session length); observed costly on multi-thousand-message
          // sessions). The eventSeq watermark below is all we need.
        },
        SUBSCRIBE_TIMEOUT_MS,
      );
      if (!resp.error) break; // success
      const isTimeout = resp.error.message === "timeout";
      if (!isTimeout || attempt === MAX_ATTEMPTS) {
        if (isTimeout) {
          warn(
            `subscribe: all ${MAX_ATTEMPTS} attempts timed out (backend unresponsive for ~${Math.round((MAX_ATTEMPTS * SUBSCRIBE_TIMEOUT_MS + 500) / 1000)}s)`,
          );
        }
        throw new Error(formatSubscribeError(resp));
      }
      log(
        `subscribe attempt ${attempt}/${MAX_ATTEMPTS} timed out, retrying in ${backoffMs(attempt)}ms`,
      );
      await new Promise((resolve) => setTimeout(resolve, backoffMs(attempt)));
    }
    const result = (resp!.result ?? {}) as ZcodeSubscribeResult;
    this.lastSeq = result.eventSeq ?? 0;
    this.subscribed = true;
    return result.snapshot ?? { projection: undefined, messages: [] };
  }

  /** Called by the backend reader when a `session/event` arrives. */
  handleEvent(event: ZcodeEvent): void {
    if (event.seq > this.lastSeq) this.lastSeq = event.seq;
    // Drop waiters that already timed out (their promise settled with null) so
    // a late event never lands on a dead promise — that would silently drop it.
    let waiter = this.waiters.shift();
    while (waiter && waiter.done) waiter = this.waiters.shift();
    if (waiter) {
      waiter.done = true;
      clearTimeout(waiter.timer);
      waiter.resolve(event);
    } else {
      this.queue.push(event);
    }
  }

  /**
   * True if events are queued waiting for a poll (non-destructive). Lets the
   * turn loop check liveness without consuming an event — used by the stall
   * reconciliation to confirm a turn is still alive before ending it.
   */
  hasQueuedEvents(): boolean {
    return this.queue.length > 0;
  }

  /**
   * True if a `turn.started` already sits in the queue: the backend began
   * another turn while the loop was finishing the previous one (a queue
   * draining item after item). Non-destructive — the next loop run consumes it.
   */
  hasQueuedTurnStarted(): boolean {
    return this.queue.some((ev) => ev.type === "turn.started");
  }

  /**
   * Extract the first queued `turn.started` together with every event queued
   * after it (used when a finishing prompt loop hands an already-started
   * chained backend turn to `runOrphanTurn` before unregistering).
   */
  takeQueuedTurnStarted(): { started: ZcodeEvent; rest: ZcodeEvent[] } | null {
    const idx = this.queue.findIndex((ev) => ev.type === "turn.started");
    if (idx < 0) return null;
    const [started, ...rest] = this.queue.splice(idx);
    return { started, rest };
  }

  /**
   * Replay the event log from `seq` on (inclusive) into this listener's
   * queue — for a turn that began BEFORE this listener subscribed, whose
   * `turn.started` was delivered only to listeners registered at the time.
   * Same mechanism as the stall-recovery resubscribe; the live push continues
   * where the replay ends (the seq watermark guards against double delivery).
   */
  async replayFrom(seq: number, nextId: NextId): Promise<boolean> {
    this.lastSeq = Math.max(0, seq - 1);
    return this.resubscribe(nextId);
  }

  /**
   * Wait for the next event, resolving once one arrives or `timeoutMs` elapses
   * (resolves null on timeout). Events arriving with no active waiter are
   * queued. A timed-out waiter is marked `done` so a later event skips it
   * instead of being silently dropped on a settled promise.
   */
  pollEvent(timeoutMs = 500): Promise<ZcodeEvent | null> {
    const queued = this.queue.shift();
    if (queued) return Promise.resolve(queued);
    return new Promise((resolve) => {
      const waiter: Waiter = {
        done: false,
        resolve,
        timer: undefined as unknown as ReturnType<typeof setTimeout>,
      };
      waiter.timer = setTimeout(() => {
        if (waiter.done) return;
        waiter.done = true;
        const idx = this.waiters.indexOf(waiter);
        if (idx >= 0) this.waiters.splice(idx, 1);
        resolve(null);
      }, timeoutMs);
      this.waiters.push(waiter);
    });
  }

  /**
   * Cut the backlog a backend-owned follow-up turn left in the queue: such a
   * turn (a finished background task's `inputSource:"background_task"` turn)
   * announces itself BEFORE we subscribe, so only its tail — deltas plus its
   * `turn.completed`/`turn.failed` — lands here while the send busy-retries,
   * and with the attribution gate unarmed a fresh translator would play it as
   * THIS prompt's output. Remove everything up to and including the LAST
   * terminal whose turn has NO `turn.started` inside the queue (that turn
   * started pre-subscribe and is already over); a terminal whose turn DID
   * announce itself here is never cut — it may be our own turn (already
   * started, or even finished if the loop resumed late) or a follow-up turn
   * the translator defers by its `inputSource`. A terminal with no resolvable
   * turn id is left alone: legacy backends accept a mid-generation send as
   * steer input and emit no new `turn.started`, so that running turn's
   * terminal IS the prompt's terminal (see
   * shouldDropEventForTurnAttribution). `turn.steerDrained` /
   * `turn.steerQueued` inside the cut range SURVIVE (head of the queue,
   * original relative order): the turn loop handles both AHEAD of the
   * attribution gate — a drained steer injected a real user message into the
   * session history (its echo must go out even when the surrounding turn is
   * residue), and steerQueued reports a swallowed steer at once. Returns the
   * number of events actually removed (0 = nothing cut).
   * Non-destructive apart from the cut; `lastSeq` is not touched — the
   * watermark still covers everything the backend pushed.
   */
  dropBacklogBeforeOwnTurn(): number {
    const turnIdOf = (ev: ZcodeEvent): string | null =>
      ev.turnId ??
      ((ev.payload as { turnId?: unknown } | undefined)?.turnId as string | undefined) ??
      null;
    const announced = new Set<string>();
    for (const ev of this.queue) {
      if (ev.type !== "turn.started") continue;
      const id = turnIdOf(ev);
      if (id) announced.add(id);
    }
    let cutAt = -1;
    for (let i = 0; i < this.queue.length; i++) {
      const ev = this.queue[i];
      if (ev.type !== "turn.completed" && ev.type !== "turn.failed") continue;
      const id = turnIdOf(ev);
      if (!id || announced.has(id)) continue;
      cutAt = i; // keep scanning: the LAST such terminal wins
    }
    if (cutAt < 0) return 0;
    const kept: ZcodeEvent[] = [];
    let removed = 0;
    for (let i = 0; i <= cutAt; i++) {
      const ev = this.queue[i];
      if (ev.type === "turn.steerDrained" || ev.type === "turn.steerQueued") kept.push(ev);
      else removed++;
    }
    this.queue.splice(0, cutAt + 1, ...kept);
    return removed;
  }

  /**
   * Stall recovery: resubscribe from `lastSeq` so the server replays missed
   * events — the missed window arrives IN the response (`events`, source:
   * subscribeSession returns every event with seq > afterSeq) and is queued
   * into the stream in seq order, so the turn loop sees the gap instead of a
   * silently advanced watermark (the attribution gate still decides which
   * events belong to the current turn). Failure is logged but non-fatal —
   * the caller degrades to polling. The snapshot (if returned despite
   * `includeSnapshot:false`) is intentionally not consumed.
   */
  async resubscribe(nextId: NextId): Promise<boolean> {
    const resp = await this.backend.request(
      nextId(),
      "session/subscribe",
      {
        sessionId: this.sid,
        deliveryKind: "desktop-continuous",
        includeSnapshot: false,
        afterSeq: this.lastSeq,
      },
      10000,
    );
    if (resp.error) {
      log(
        `resubscribe failed (non-fatal, stall recovery degrades to polling): ${formatSubscribeError(resp)}`,
      );
      return false;
    }
    const result = (resp.result ?? {}) as ZcodeSubscribeResult;
    const missed = (result.events ?? []).slice().sort((a, b) => a.seq - b.seq);
    for (const event of missed) {
      // The live push may have delivered some of the window already; the
      // watermark check skips those instead of double-dispatching.
      if (event.seq > this.lastSeq) this.handleEvent(event);
    }
    if ((result.eventSeq ?? this.lastSeq) > this.lastSeq) {
      this.lastSeq = result.eventSeq ?? this.lastSeq;
    }
    return true;
  }
}

/**
 * Legacy snapshot path: a single `session/read` returning the latest
 * projection. Used in stall reconciliation; prompt-lock state is probed
 * separately because a `running` projection may be stale.
 */
export class TurnMonitor {
  private readonly backend: ZcodeBackend;
  private readonly zcodeSid: string;
  private readonly nextId: NextId;

  constructor(backend: ZcodeBackend, zcodeSid: string, nextId: NextId) {
    this.backend = backend;
    this.zcodeSid = zcodeSid;
    this.nextId = nextId;
  }

  /** Returns the projection snapshot, or null on error. */
  async pollOnce(): Promise<ZcodeProjection | null> {
    const resp = await this.backend.request(
      this.nextId(),
      "session/read",
      // messageLimit: only `projection` is read here, and the backend
      // serializes the snapshot's whole message array without the cap — this
      // poll runs every second for the length of a turn.
      { sessionId: this.zcodeSid, messageLimit: 1 },
      5000,
    );
    if (resp.error) return null;
    const result = (resp.result ?? {}) as { projection?: ZcodeProjection };
    return result.projection ?? null;
  }
}

/**
 * Format a `session/subscribe` failure into a readable message that carries
 * the backend's real error so the caller can distinguish root causes (reader
 * dead, timeout, pipe broken, method-not-found on old CLI, session-level
 * business error) instead of a single generic string.
 */
function formatSubscribeError(resp: ZcodeResponse): string {
  const err = resp.error ?? { message: "unknown error" };
  const code = err.code !== undefined && err.code !== null ? ` (code ${err.code})` : "";
  return `session/subscribe failed: ${err.message ?? "unknown error"}${code}`;
}
