/**
 * Bridge Queue (ADR-0040 §5): strict per-session FIFO in front of an ACP v1
 * agent that accepts one prompt per session at a time.
 */

import { describe, expect, it } from "vitest";

import { BridgeQueue, type BridgeQueueRunner, type PromptJob } from "../src/relay/queue.js";

/**
 * A runner whose prompts finish only when the test says so. Each one "leaves
 * for the upstream" as it starts, like the relay's runner does.
 */
function harness(run?: BridgeQueueRunner["run"]) {
  const started: string[] = [];
  const finish = new Map<string, () => void>();
  const errors: unknown[] = [];
  const runner: BridgeQueueRunner = {
    run: (_sessionId, job) =>
      new Promise<void>((resolve) => {
        job.sent = true;
        started.push(job.messageId);
        finish.set(job.messageId, resolve);
      }),
    onRunError: (_sessionId, _job, error) => {
      errors.push(error);
    },
    ...(run ? { run } : {}),
  };
  return { queue: new BridgeQueue(runner), started, finish, errors };
}

/** A runner that sends nothing until the test calls the returned function. */
function heldSender() {
  const sent: string[] = [];
  const waiting = new Map<string, () => void>();
  const runner: BridgeQueueRunner = {
    run: (_sessionId, job) =>
      new Promise<void>((resolve) => {
        waiting.set(job.messageId, () => {
          // The relay's runner refuses a prompt flagged before it left.
          if (!job.cancelled) {
            job.sent = true;
            sent.push(job.messageId);
          }
          resolve();
        });
      }),
  };
  return { runner, sent, waiting };
}

/** Let the queue's async chain run out. */
async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

describe("BridgeQueue", () => {
  it("runs the first prompt at once and queues the rest in arrival order", async () => {
    const { queue, started, finish } = harness();
    const first = queue.submit("s1", [{ type: "text", text: "one" }]);
    const second = queue.submit("s1", [{ type: "text", text: "two" }]);
    const third = queue.submit("s1", [{ type: "text", text: "three" }]);

    expect(first).toMatchObject({ delivery: "started" });
    expect(second).toMatchObject({ delivery: "queued", position: 1 });
    expect(third).toMatchObject({ delivery: "queued", position: 2 });
    expect(new Set([first.messageId, second.messageId, third.messageId]).size).toBe(3);
    expect(started).toEqual([first.messageId]);
    expect(queue.isRunning("s1")).toBe(true);
    expect(queue.pendingCount("s1")).toBe(2);
    expect(queue.runningCount()).toBe(1);
    expect(queue.queuedCount()).toBe(2);

    finish.get(first.messageId)!();
    await flush();
    expect(started).toEqual([first.messageId, second.messageId]);

    finish.get(second.messageId)!();
    await flush();
    expect(started).toEqual([first.messageId, second.messageId, third.messageId]);
    expect(queue.pendingCount("s1")).toBe(0);

    finish.get(third.messageId)!();
    await flush();
    expect(queue.isRunning("s1")).toBe(false);
    expect(queue.runningCount()).toBe(0);
  });

  it("runs different sessions independently", async () => {
    const { queue, started, finish } = harness();
    const a = queue.submit("a", []);
    const b = queue.submit("b", []);
    expect(started).toEqual([a.messageId, b.messageId]);
    expect(queue.runningCount()).toBe(2);
    finish.get(a.messageId)!();
    await flush();
    expect(queue.isRunning("a")).toBe(false);
    expect(queue.isRunning("b")).toBe(true);
  });

  it("cancel drops what never ran and reports the running prompt", async () => {
    const { queue, started, finish } = harness();
    const running = queue.submit("s1", []);
    queue.submit("s1", []);
    queue.submit("s1", []);

    expect(queue.cancel("s1")).toEqual({ running: true, cleared: 2 });
    expect(queue.pendingCount("s1")).toBe(0);
    // The running one is the caller's to stop (it sends the upstream cancel).
    expect(queue.isRunning("s1")).toBe(true);

    finish.get(running.messageId)!();
    await flush();
    // Nothing dropped sneaks in behind the stopped turn.
    expect(started).toEqual([running.messageId]);
    expect(queue.isRunning("s1")).toBe(false);
  });

  it("cancel on an idle or unknown session is a no-op", () => {
    const { queue } = harness();
    expect(queue.cancel("nope")).toEqual({ running: false, cleared: 0 });
    expect(queue.isRunning("nope")).toBe(false);
    expect(queue.pendingCount("nope")).toBe(0);
  });

  it("a cancel that lands before the prompt left flags it: nothing reaches the upstream", async () => {
    const { runner, sent, waiting } = heldSender();
    const queue = new BridgeQueue(runner);
    const job = queue.submit("s1", []);
    queue.submit("s1", []);

    // The runner has not sent yet: there is nothing for the agent to stop,
    // and a cancel sent now would get there BEFORE the prompt.
    expect(queue.cancel("s1")).toEqual({ running: false, cleared: 1 });
    waiting.get(job.messageId)!();
    await flush();
    expect(sent).toEqual([]);
    expect(queue.isRunning("s1")).toBe(false);
  });

  it("forget flags a prompt that has not left either", async () => {
    const { runner, sent, waiting } = heldSender();
    const queue = new BridgeQueue(runner);
    const job = queue.submit("s1", []);
    queue.forget("s1");
    waiting.get(job.messageId)!();
    await flush();
    expect(sent).toEqual([]);
  });

  it("forget drops the queue and the running prompt chains nothing", async () => {
    const { queue, started, finish } = harness();
    const running = queue.submit("s1", []);
    queue.submit("s1", []);
    queue.forget("s1");
    expect(queue.pendingCount("s1")).toBe(0);

    finish.get(running.messageId)!();
    await flush();
    expect(started).toEqual([running.messageId]);
    expect(queue.runningCount()).toBe(0);
  });

  it("a forgotten session accepts a new prompt while the old one still runs", async () => {
    const { queue, started, finish } = harness();
    const old = queue.submit("s1", []);
    queue.forget("s1");
    const fresh = queue.submit("s1", []);
    expect(started).toEqual([old.messageId, fresh.messageId]);
    expect(queue.runningCount()).toBe(1); // the fresh queue alone is accounted

    finish.get(old.messageId)!();
    await flush();
    // The old turn's end neither clears the new one nor starts anything.
    expect(queue.isRunning("s1")).toBe(true);
    finish.get(fresh.messageId)!();
    await flush();
    expect(queue.isRunning("s1")).toBe(false);
  });

  it("a runner rejection is reported and the next prompt still starts", async () => {
    let fail = true;
    const ran: string[] = [];
    const { queue, errors } = harness(async (_sid, job) => {
      ran.push(job.messageId);
      if (fail) throw new Error("upstream transport died");
    });
    const first = queue.submit("s1", []);
    await flush();
    expect(errors).toEqual([new Error("upstream transport died")]);
    expect(queue.isRunning("s1")).toBe(false);

    fail = false;
    const second = queue.submit("s1", []);
    await flush();
    expect(ran).toEqual([first.messageId, second.messageId]);
    expect(queue.isRunning("s1")).toBe(false); // the second one completed
  });

  it("a throwing onRunError never wedges the chain", async () => {
    const started: string[] = [];
    const queue = new BridgeQueue({
      run: async (_sid, job) => {
        started.push(job.messageId);
        if (started.length === 1) throw new Error("first fails");
      },
      onRunError: () => {
        throw new Error("reporting failed too");
      },
    });
    queue.submit("s1", []);
    await flush();
    expect(started).toHaveLength(1);
    queue.submit("s1", []);
    await flush();
    expect(started).toHaveLength(2);
  });
});

describe("BridgeQueue prompt outcome", () => {
  /** A runner that hands the test each job's `settle`. */
  function settlingHarness() {
    const settles = new Map<string, PromptJob["settle"]>();
    const origins: unknown[] = [];
    const queue = new BridgeQueue({
      run: (_sid, job) => {
        job.sent = true;
        settles.set(job.messageId, job.settle);
        origins.push(job.origin);
        return new Promise<void>(() => undefined); // never returns: the settle is all there is
      },
    });
    return { queue, settles, origins };
  }

  it("hands the runner's verdict to whoever awaits the prompt, and carries the origin", async () => {
    const { queue, settles, origins } = settlingHarness();
    const done = queue.submit("s1", [], "editor-1");
    await flush();
    expect(origins).toEqual(["editor-1"]);

    settles.get(done.messageId)!({ ok: true, result: { stopReason: "end_turn" } });
    await expect(done.completion).resolves.toEqual({
      ok: true,
      result: { stopReason: "end_turn" },
    });
  });

  it("a queued prompt the cancel dropped answers cancelled, and never runs", async () => {
    const { queue, settles } = settlingHarness();
    const running = queue.submit("s1", []);
    const dropped = queue.submit("s1", []);
    expect(queue.cancel("s1")).toEqual({ running: true, cleared: 1 });
    await expect(dropped.completion).resolves.toEqual({
      ok: true,
      result: { stopReason: "cancelled" },
    });
    expect(settles.has(dropped.messageId)).toBe(false);

    settles.get(running.messageId)!({ ok: true, result: { stopReason: "cancelled" } });
    await expect(running.completion).resolves.toMatchObject({ ok: true });
  });

  it("a forgotten session's queued prompts answer cancelled too", async () => {
    const { queue, settles } = settlingHarness();
    queue.submit("s1", []);
    const dropped = queue.submit("s1", []);
    queue.forget("s1");
    await expect(dropped.completion).resolves.toMatchObject({ ok: true });
    expect(settles.size).toBe(1);
  });

  it("a runner that returned without a verdict answers an error, never a hang", async () => {
    const queue = new BridgeQueue({ run: async () => undefined });
    const done = queue.submit("s1", []);
    await expect(done.completion).resolves.toMatchObject({
      ok: false,
      error: new Error("prompt runner returned without an outcome"),
    });
  });

  it("a runner that threw hands the throw over, and the first verdict is the only one", async () => {
    let settle!: PromptJob["settle"];
    const queue = new BridgeQueue({
      run: (_sid, job) => {
        settle = job.settle;
        return Promise.reject(new Error("transport died"));
      },
    });
    const done = queue.submit("s1", []);
    await expect(done.completion).resolves.toMatchObject({
      ok: false,
      error: new Error("transport died"),
    });
    settle({ ok: true, result: { stopReason: "end_turn" } }); // a late verdict changes nothing
    await expect(done.completion).resolves.toMatchObject({ ok: false });
  });
});
