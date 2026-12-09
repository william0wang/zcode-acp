/**
 * Bridge Queue (ADR-0040): the per-session in-memory FIFO a relay bridge
 * keeps between its clients and an upstream ACP v1 agent.
 *
 * V2 answers `session/prompt` at insertion, while an ACP v1 agent accepts one
 * prompt per session at a time (a second one is an error on most agents). The
 * queue takes every input at once and runs the upstream strictly one prompt
 * at a time, in arrival order — which a client may change: a queued prompt
 * can be dropped, moved or sent next, and the drain from one turn to the next
 * turned off. The V1 face is answered when its turn ends, so every job also
 * carries the promise the runner settles.
 *
 * Pure scheduling: the runner owns the upstream call and every state
 * emission, so the queue is testable without a process. Every change is
 * reported, for the clients that show the queue as it stands.
 */

import { randomUUID } from "node:crypto";

/** How a prompt ended: with the upstream's answer, or with the error it failed on. */
export type PromptOutcome = { ok: true; result: unknown } | { ok: false; error: unknown };

export interface PromptJob {
  readonly messageId: string;
  readonly prompt: unknown[];
  /**
   * The connection that sent the prompt: it rendered the text itself, so the
   * relay's own echo of the row must not reach it. Undefined on the V2 face,
   * where every holder gets the row.
   */
  readonly origin: unknown;
  /** When the queue took the prompt, and in what order prompts reached it. */
  readonly admittedAt: number;
  readonly admissionSeq: number;
  /**
   * The prompt left for the upstream. The runner sets it right before the
   * send — from here on only the agent can stop the turn.
   */
  sent: boolean;
  /** Stopped before it left (a cancel or a close caught it waiting): the runner must not send it. */
  cancelled: boolean;
  /**
   * The relay's own prompt (an auto-compaction), not a client's: it is not
   * echoed as the user's row, not listed in the queue, and a cancel does not
   * stop it — only a close does.
   */
  readonly system: boolean;
  /**
   * Settles once the prompt is over. The runner settles a prompt it ran; a
   * prompt the queue dropped without running settles as cancelled. The V1
   * face awaits it; the V2 face, answered at insertion, never does.
   */
  readonly completion: Promise<PromptOutcome>;
  /** The runner's verdict. The first call counts; a later one is ignored. */
  settle(outcome: PromptOutcome): void;
}

export interface BridgeQueueRunner {
  /**
   * Run one prompt on the upstream and settle the job with its outcome before
   * returning. A rejection never wedges the queue: it is handed to
   * `onRunError` and the next prompt starts.
   */
  run(sessionId: string, job: PromptJob): Promise<unknown>;
  /** The runner itself threw (an upstream failure it did not report). */
  onRunError?(sessionId: string, job: PromptJob, error: unknown): void;
}

export interface SubmitResult {
  messageId: string;
  /** `started` — sent upstream now; `queued` — waiting behind the running prompt. */
  delivery: "started" | "queued";
  /** 1-based place in the queue (`queued` only). */
  position?: number;
  /** The prompt's outcome, when it has one (see {@link PromptJob.completion}). */
  completion: Promise<PromptOutcome>;
}

export interface CancelOutcome {
  /** A prompt had left for the upstream: the agent must be told to stop it. */
  running: boolean;
  /** Queued prompts dropped before they ever ran. */
  cleared: number;
}

/** What became of a command aimed at one queued prompt. */
export type ItemOutcome = "done" | "missing" | "busy";

interface SessionQueue {
  running: PromptJob | null;
  pending: PromptJob[];
  /**
   * Off by hand: a finished turn then starts nothing, and the queued prompts
   * wait until it is back on or one of them is sent now.
   */
  autoDrain: boolean;
}

const CANCELLED: PromptOutcome = { ok: true, result: { stopReason: "cancelled" } };

/** Order in which prompts reached this queue: what a client sorts and shows them by. */
let admissionSeq = 0;

export class BridgeQueue {
  private readonly sessions = new Map<string, SessionQueue>();

  constructor(
    private readonly runner: BridgeQueueRunner,
    /**
     * Fired after every change to a session's queue or running prompt. Never
     * throws into the queue, and always synchronous: a listener sends the
     * view as it stands then.
     */
    private readonly onChange?: (sessionId: string) => void,
  ) {}

  /**
   * Take one prompt: run it now, or queue it behind the running one. Never
   * throws. `origin` is the connection that sent it (see {@link PromptJob});
   * `options.system` marks the relay's own (see {@link PromptJob.system}).
   */
  submit(
    sessionId: string,
    prompt: unknown[],
    origin?: unknown,
    options: { system?: boolean } = {},
  ): SubmitResult {
    const job = createJob(prompt, origin, options.system === true);
    const queue = this.queueOf(sessionId);
    if (queue.running) {
      queue.pending.push(job);
      this.changed(sessionId);
      return {
        messageId: job.messageId,
        delivery: "queued",
        position: queue.pending.length,
        completion: job.completion,
      };
    }
    queue.running = job;
    void this.execute(sessionId, queue, job);
    this.changed(sessionId);
    return { messageId: job.messageId, delivery: "started", completion: job.completion };
  }

  private async execute(sessionId: string, queue: SessionQueue, job: PromptJob): Promise<void> {
    try {
      await this.runner.run(sessionId, job);
      // A runner that returned without a verdict left its V1 caller waiting.
      job.settle({
        ok: false,
        error: new Error("prompt runner returned without an outcome"),
      });
    } catch (e) {
      job.settle({ ok: false, error: e });
      try {
        this.runner.onRunError?.(sessionId, job, e);
      } catch {
        // error reporting must never break the chain
      }
    }
    this.settle(sessionId, queue, job);
  }

  /**
   * The job settled: start the next one — unless the session was forgotten
   * mid-run, or the drain is off.
   */
  private settle(sessionId: string, queue: SessionQueue, job: PromptJob): void {
    if (this.sessions.get(sessionId) !== queue || queue.running !== job) return;
    queue.running = null;
    if (queue.autoDrain) this.drain(sessionId, queue);
    this.release(sessionId, queue);
    this.changed(sessionId);
  }

  /** Start the head of the queue, when there is one. */
  private drain(sessionId: string, queue: SessionQueue): void {
    const next = queue.pending.shift();
    if (!next) return;
    queue.running = next;
    void this.execute(sessionId, queue, next);
  }

  /** An empty queue that drains by itself is gone; a paused one keeps its setting. */
  private release(sessionId: string, queue: SessionQueue): void {
    if (queue.autoDrain && !queue.running && queue.pending.length === 0) {
      this.sessions.delete(sessionId);
    }
  }

  private queueOf(sessionId: string): SessionQueue {
    let queue = this.sessions.get(sessionId);
    if (!queue) {
      queue = { running: null, pending: [], autoDrain: true };
      this.sessions.set(sessionId, queue);
    }
    return queue;
  }

  private changed(sessionId: string): void {
    try {
      this.onChange?.(sessionId);
    } catch {
      // a listener's failure must never wedge the queue
    }
  }

  /** The prompts waiting behind the running one, head first. */
  pending(sessionId: string): PromptJob[] {
    return this.sessions.get(sessionId)?.pending.slice() ?? [];
  }

  /** Whether a finished turn starts the next prompt by itself — until it is turned off. */
  autoDrain(sessionId: string): boolean {
    return this.sessions.get(sessionId)?.autoDrain ?? true;
  }

  /** Turn the drain from one turn to the next on or off; back on, the head starts at once. */
  setAutoDrain(sessionId: string, autoDrain: boolean): void {
    const current = this.sessions.get(sessionId);
    if (current ? current.autoDrain === autoDrain : autoDrain) return;
    const queue = this.queueOf(sessionId);
    queue.autoDrain = autoDrain;
    if (autoDrain && !queue.running) this.drain(sessionId, queue);
    this.changed(sessionId);
  }

  /** Drop one queued prompt — it answers cancelled. False when none waits under the id. */
  remove(sessionId: string, messageId: string): boolean {
    const queue = this.sessions.get(sessionId);
    const job = queue && takeOut(queue.pending, messageId);
    if (!queue || !job) return false;
    job.settle(CANCELLED);
    this.release(sessionId, queue);
    this.changed(sessionId);
    return true;
  }

  /** Move one queued prompt before another (`beforeMessageId` null: to the end). */
  move(sessionId: string, messageId: string, beforeMessageId: string | null): boolean {
    const queue = this.sessions.get(sessionId);
    if (!queue) return false;
    const { pending } = queue;
    const from = pending.findIndex((p) => p.messageId === messageId);
    if (from < 0) return false;
    if (beforeMessageId === null) {
      if (from === pending.length - 1) return true;
      const [job] = pending.splice(from, 1);
      pending.push(job);
    } else {
      const to = pending.findIndex((p) => p.messageId === beforeMessageId);
      // Already right before it: the place the command asked for.
      if (to === from) return false;
      if (to === from + 1) return true;
      if (to < 0) return false;
      const [job] = pending.splice(from, 1);
      pending.splice(from < to ? to - 1 : to, 0, job);
    }
    this.changed(sessionId);
    return true;
  }

  /** Start one queued prompt at once, out of turn — only while no prompt runs. */
  sendNow(sessionId: string, messageId: string): ItemOutcome {
    const queue = this.sessions.get(sessionId);
    if (!queue) return "missing";
    if (queue.running) return "busy";
    const job = takeOut(queue.pending, messageId);
    if (!job) return "missing";
    queue.running = job;
    void this.execute(sessionId, queue, job);
    this.changed(sessionId);
    return "done";
  }

  isRunning(sessionId: string): boolean {
    return this.sessions.get(sessionId)?.running != null;
  }

  /** A prompt of the session left for the upstream and has not settled: it is streaming. */
  isSent(sessionId: string): boolean {
    return this.sessions.get(sessionId)?.running?.sent === true;
  }

  /** The prompt running on the session is the relay's own (see {@link PromptJob.system}). */
  isSystemRunning(sessionId: string): boolean {
    return this.sessions.get(sessionId)?.running?.system === true;
  }

  /** Queued (not yet started) prompts on the session. */
  pendingCount(sessionId: string): number {
    return this.sessions.get(sessionId)?.pending.length ?? 0;
  }

  /** Sessions with a prompt running upstream. */
  runningCount(): number {
    let count = 0;
    for (const queue of this.sessions.values()) if (queue.running) count++;
    return count;
  }

  /** Queued prompts across every session. */
  queuedCount(): number {
    let count = 0;
    for (const queue of this.sessions.values()) count += queue.pending.length;
    return count;
  }

  /**
   * Stop the session: queued prompts are dropped, the running one is left to
   * the runner (the caller sends the upstream its `session/cancel`). A
   * running prompt the runner has not sent yet is flagged instead — a cancel
   * reaching the agent first would stop nothing and the prompt would run.
   */
  cancel(sessionId: string): CancelOutcome {
    const queue = this.sessions.get(sessionId);
    if (!queue) return { running: false, cleared: 0 };
    const { running } = queue;
    if (running && !running.sent) running.cancelled = true;
    const cleared = drop(queue.pending);
    if (cleared > 0) this.changed(sessionId);
    return { running: running?.sent === true, cleared };
  }

  /**
   * Forget the session: queued prompts are dropped and a running one chains
   * nothing — nor leaves, if it has not yet.
   */
  forget(sessionId: string): void {
    const queue = this.sessions.get(sessionId);
    if (!queue) return;
    const running = queue.running;
    if (running && !running.sent) running.cancelled = true;
    const cleared = drop(queue.pending);
    this.sessions.delete(sessionId);
    if (cleared > 0) this.changed(sessionId);
  }
}

/** Take the prompt waiting under `messageId` out of the list; undefined when it is not there. */
function takeOut(pending: PromptJob[], messageId: string): PromptJob | undefined {
  const at = pending.findIndex((p) => p.messageId === messageId);
  return at < 0 ? undefined : pending.splice(at, 1)[0];
}

/** Drop queued prompts: each one answers `cancelled` to whoever awaits it. */
function drop(pending: PromptJob[]): number {
  const count = pending.length;
  for (const job of pending.splice(0)) job.settle(CANCELLED);
  return count;
}

function createJob(prompt: unknown[], origin: unknown, system: boolean): PromptJob {
  let resolve!: (outcome: PromptOutcome) => void;
  let settled = false;
  const completion = new Promise<PromptOutcome>((res) => {
    resolve = res;
  });
  return {
    messageId: randomUUID(),
    prompt,
    origin,
    system,
    admittedAt: Date.now(),
    admissionSeq: ++admissionSeq,
    sent: false,
    cancelled: false,
    completion,
    settle(outcome) {
      if (settled) return;
      settled = true;
      resolve(outcome);
    },
  };
}
