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
function harness(run?: BridgeQueueRunner["run"], onChange?: (sessionId: string) => void) {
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
  return { queue: new BridgeQueue(runner, onChange), started, finish, errors };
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
    expect(queue.isSystemRunning("nope")).toBe(false);
  });

  it("the relay's own prompt runs like any other and is told apart while it runs", async () => {
    const { queue, started, finish } = harness();
    const own = queue.submit("s1", [], undefined, { system: true });
    expect(own).toMatchObject({ delivery: "started" });
    expect(queue.isSystemRunning("s1")).toBe(true);

    const client = queue.submit("s1", []);
    expect(queue.pending("s1").map((job) => job.system)).toEqual([false]);
    expect(queue.isSystemRunning("s1")).toBe(true); // still the relay's own
    finish.get(own.messageId)!();
    await flush();
    expect(queue.isSystemRunning("s1")).toBe(false); // a client's prompt runs now
    finish.get(client.messageId)!();
    await flush();
    expect(started).toEqual([own.messageId, client.messageId]);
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

describe("BridgeQueue as the clients edit it", () => {
  it("remove drops one waiting prompt, which answers cancelled; the rest keep their order", async () => {
    const { queue, started, finish } = harness();
    const running = queue.submit("s1", []);
    const a = queue.submit("s1", []);
    const b = queue.submit("s1", []);
    const c = queue.submit("s1", []);

    expect(queue.remove("s1", "nope")).toBe(false);
    expect(queue.remove("s1", running.messageId)).toBe(false); // the turn itself is not an item
    expect(queue.remove("s1", b.messageId)).toBe(true);
    await expect(b.completion).resolves.toEqual({
      ok: true,
      result: { stopReason: "cancelled" },
    });
    expect(queue.pending("s1").map((j) => j.messageId)).toEqual([a.messageId, c.messageId]);
    expect(queue.pendingCount("s1")).toBe(2);

    finish.get(running.messageId)!();
    await flush();
    expect(started).toEqual([running.messageId, a.messageId]);
    finish.get(a.messageId)!();
    await flush();
    expect(started).toEqual([running.messageId, a.messageId, c.messageId]);
    finish.get(c.messageId)!();
    await flush();
  });

  it("move puts a waiting prompt before another, or at the end", () => {
    const { queue } = harness();
    queue.submit("s1", []);
    const a = queue.submit("s1", []);
    const b = queue.submit("s1", []);
    const c = queue.submit("s1", []);
    const order = (): string[] => queue.pending("s1").map((j) => j.messageId);

    expect(queue.move("s1", c.messageId, a.messageId)).toBe(true);
    expect(order()).toEqual([c.messageId, a.messageId, b.messageId]);
    expect(queue.move("s1", c.messageId, null)).toBe(true);
    expect(order()).toEqual([a.messageId, b.messageId, c.messageId]);
    // Already where it was asked to go.
    expect(queue.move("s1", a.messageId, b.messageId)).toBe(true);
    expect(order()).toEqual([a.messageId, b.messageId, c.messageId]);
    expect(queue.move("s1", a.messageId, "nope")).toBe(false);
    expect(queue.move("s1", "nope", b.messageId)).toBe(false);
    expect(order()).toEqual([a.messageId, b.messageId, c.messageId]);
  });

  it("with the drain off a finished turn starts nothing; back on, or sent now, a waiting prompt runs", async () => {
    const { queue, started, finish } = harness();
    const running = queue.submit("s1", []);
    const a = queue.submit("s1", []);
    const b = queue.submit("s1", []);

    expect(queue.autoDrain("s1")).toBe(true);
    queue.setAutoDrain("s1", false);
    expect(queue.autoDrain("s1")).toBe(false);
    // Nothing runs ahead of the running turn, drain or no drain.
    expect(queue.sendNow("s1", a.messageId)).toBe("busy");

    finish.get(running.messageId)!();
    await flush();
    expect(started).toEqual([running.messageId]);
    expect(queue.isRunning("s1")).toBe(false);
    expect(queue.queuedCount()).toBe(2); // held, and so never lost to an idle exit

    // Out of turn, at once.
    expect(queue.sendNow("s1", b.messageId)).toBe("done");
    expect(started).toEqual([running.messageId, b.messageId]);
    finish.get(b.messageId)!();
    await flush();
    expect(started).toEqual([running.messageId, b.messageId]); // still held

    queue.setAutoDrain("s1", true);
    expect(started).toEqual([running.messageId, b.messageId, a.messageId]);
    finish.get(a.messageId)!();
    await flush();
    expect(queue.isRunning("s1")).toBe(false);
    expect(queue.queuedCount()).toBe(0);
  });

  it("a session left with the drain off keeps that until it is forgotten", async () => {
    const { queue, started, finish } = harness();
    queue.setAutoDrain("s1", false);
    expect(queue.autoDrain("s1")).toBe(false);
    // A prompt sent while nothing runs is the user's own: its turn starts at once.
    const direct = queue.submit("s1", []);
    expect(started).toEqual([direct.messageId]);
    finish.get(direct.messageId)!();
    await flush();
    expect(queue.autoDrain("s1")).toBe(false);

    queue.forget("s1");
    expect(queue.autoDrain("s1")).toBe(true);
    expect(queue.sendNow("s1", "x")).toBe("missing");
  });

  it("reports every change, and a listener that throws wedges nothing", async () => {
    const changed: string[] = [];
    const { queue, started, finish } = harness(undefined, (sessionId) => {
      changed.push(sessionId);
      throw new Error("the listener died");
    });
    const running = queue.submit("s1", []);
    const waiting = queue.submit("s1", []);
    expect(changed).toEqual(["s1", "s1"]);

    expect(queue.remove("s1", waiting.messageId)).toBe(true);
    expect(queue.move("s1", waiting.messageId, null)).toBe(false); // gone: no change to report
    finish.get(running.messageId)!();
    await flush();
    expect(changed).toEqual(["s1", "s1", "s1", "s1"]);
    expect(started).toEqual([running.messageId]); // the chain ran on through the throws
  });

  it("every waiting prompt carries when it was taken and in what order", () => {
    const { queue } = harness();
    queue.submit("s1", []);
    queue.submit("s1", []);
    queue.submit("s1", []);
    const [a, b] = queue.pending("s1");
    expect(a!.admittedAt).toBeGreaterThan(0);
    expect(b!.admissionSeq).toBeGreaterThan(a!.admissionSeq);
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
