/**
 * Bridge Queue (ADR-0040): the per-session in-memory FIFO a relay bridge
 * keeps between its clients and an upstream ACP v1 agent.
 *
 * V2 answers `session/prompt` at insertion, while an ACP v1 agent accepts one
 * prompt per session at a time (a second one is an error on most agents). The
 * queue takes every input at once and runs the upstream strictly one prompt
 * at a time, in arrival order. The V1 face is answered when its turn ends,
 * so every job also carries the promise the runner settles.
 *
 * Pure scheduling: the runner owns the upstream call and every state
 * emission, so the queue is testable without a process.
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
  /**
   * The prompt left for the upstream. The runner sets it right before the
   * send — from here on only the agent can stop the turn.
   */
  sent: boolean;
  /** Stopped before it left (a cancel or a close caught it waiting): the runner must not send it. */
  cancelled: boolean;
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

interface SessionQueue {
  running: PromptJob | null;
  pending: PromptJob[];
}

const CANCELLED: PromptOutcome = { ok: true, result: { stopReason: "cancelled" } };

export class BridgeQueue {
  private readonly sessions = new Map<string, SessionQueue>();

  constructor(private readonly runner: BridgeQueueRunner) {}

  /**
   * Take one prompt: run it now, or queue it behind the running one. Never
   * throws. `origin` is the connection that sent it (see {@link PromptJob}).
   */
  submit(sessionId: string, prompt: unknown[], origin?: unknown): SubmitResult {
    const job = createJob(prompt, origin);
    let queue = this.sessions.get(sessionId);
    if (!queue) {
      queue = { running: null, pending: [] };
      this.sessions.set(sessionId, queue);
    }
    if (queue.running) {
      queue.pending.push(job);
      return {
        messageId: job.messageId,
        delivery: "queued",
        position: queue.pending.length,
        completion: job.completion,
      };
    }
    queue.running = job;
    void this.execute(sessionId, queue, job);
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

  /** The job settled: start the next one — unless the session was forgotten mid-run. */
  private settle(sessionId: string, queue: SessionQueue, job: PromptJob): void {
    if (this.sessions.get(sessionId) !== queue || queue.running !== job) return;
    queue.running = null;
    const next = queue.pending.shift();
    if (next) {
      queue.running = next;
      void this.execute(sessionId, queue, next);
    } else {
      this.sessions.delete(sessionId);
    }
  }

  isRunning(sessionId: string): boolean {
    return this.sessions.get(sessionId)?.running != null;
  }

  /** A prompt of the session left for the upstream and has not settled: it is streaming. */
  isSent(sessionId: string): boolean {
    return this.sessions.get(sessionId)?.running?.sent === true;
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
    return { running: running?.sent === true, cleared: drop(queue.pending) };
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
    drop(queue.pending);
    this.sessions.delete(sessionId);
  }
}

/** Drop queued prompts: each one answers `cancelled` to whoever awaits it. */
function drop(pending: PromptJob[]): number {
  const count = pending.length;
  for (const job of pending.splice(0)) job.settle(CANCELLED);
  return count;
}

function createJob(prompt: unknown[], origin: unknown): PromptJob {
  let resolve!: (outcome: PromptOutcome) => void;
  let settled = false;
  const completion = new Promise<PromptOutcome>((res) => {
    resolve = res;
  });
  return {
    messageId: randomUUID(),
    prompt,
    origin,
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
