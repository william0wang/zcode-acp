/**
 * A relay turn's clocks (`src/relay/turn-clock.ts`): ADR-0037's `llmMs` with
 * the relay as the bridge — wall time minus the union of tool windows.
 */

import { describe, expect, it } from "vitest";

import { TurnClock } from "../src/relay/turn-clock.js";

/** A clock on a hand-driven time: `at(ms)` moves time to `started + ms`. */
function harness() {
  let now = 10_000;
  const clock = new TurnClock(() => now);
  return { clock, at: (ms: number) => (now = 10_000 + ms) };
}

/** One tool status frame as the upstream sends it. */
const call = (status: string, toolCallId = "t1", sessionUpdate = "tool_call_update") => ({
  sessionUpdate,
  toolCallId,
  status,
});

describe("TurnClock", () => {
  it("a turn without tools is all LLM time", () => {
    const { clock, at } = harness();
    at(4_000);
    expect(clock.finish()).toEqual({ turnMs: 4_000, llmMs: 4_000 });
  });

  it("subtracts a tool's execution window, and nothing of its pending span", () => {
    const { clock, at } = harness();
    // The agent streams the call (the model is still generating its arguments).
    clock.observe(call("pending", "t1", "tool_call"));
    at(1_000);
    clock.observe(call("in_progress"));
    at(3_500);
    clock.observe(call("completed"));
    at(5_000);
    expect(clock.finish()).toEqual({ turnMs: 5_000, llmMs: 2_500 });
  });

  it("takes the union of overlapping windows, never their sum", () => {
    const { clock, at } = harness();
    clock.observe(call("in_progress", "a"));
    at(1_000);
    clock.observe(call("in_progress", "b"));
    at(3_000);
    clock.observe(call("failed", "a"));
    // `a` again later: a second run of the same call id.
    at(5_000);
    clock.observe(call("in_progress", "a"));
    at(5_500);
    clock.observe(call("failed", "b")); // nested in the second `a` window
    at(6_000);
    clock.observe(call("completed", "a"));
    at(10_000);
    // [0, 3000) ∪ [1000, 5500) ∪ [5000, 6000) = [0, 6000)
    expect(clock.finish()).toEqual({ turnMs: 10_000, llmMs: 4_000 });
  });

  it("clamps a window still open at the answer", () => {
    const { clock, at } = harness();
    at(2_000);
    clock.observe(call("in_progress"));
    at(9_000);
    expect(clock.finish()).toEqual({ turnMs: 9_000, llmMs: 2_000 });
  });

  it("ignores other updates and a terminal status that never opened", () => {
    const { clock, at } = harness();
    clock.observe({ sessionUpdate: "agent_message_chunk", content: {} });
    clock.observe({ sessionUpdate: "tool_call_update", status: "in_progress" }); // no call id
    // An agent that reports no `in_progress`: the whole wall time stays LLM time.
    clock.observe(call("completed"));
    at(3_000);
    expect(clock.finish()).toEqual({ turnMs: 3_000, llmMs: 3_000 });
  });

  it("repeats an `in_progress` without reopening a closed window", () => {
    const { clock, at } = harness();
    clock.observe(call("in_progress"));
    at(1_000);
    clock.observe(call("in_progress"));
    at(2_000);
    clock.observe(call("completed"));
    at(3_000);
    clock.observe(call("completed"));
    at(4_000);
    expect(clock.finish()).toEqual({ turnMs: 4_000, llmMs: 2_000 });
  });

  it("an open ask is the user's time, measured apart from tool windows", () => {
    const { clock, at } = harness();
    at(1_000);
    clock.askOpened();
    at(6_000);
    clock.askOpened(); // a second ask inside the first: still one span
    clock.askSettled();
    at(7_000);
    clock.askSettled();
    // The approved tool runs only now — an agent may ask before it reports that.
    clock.observe(call("in_progress"));
    at(8_000);
    clock.observe(call("completed"));
    at(10_000);
    // [1000, 7000) ∪ [7000, 8000)
    expect(clock.finish()).toEqual({ turnMs: 10_000, llmMs: 3_000 });
  });

  it("an ask still open at the answer is clamped like a tool window", () => {
    const { clock, at } = harness();
    at(2_000);
    clock.askOpened();
    at(5_000);
    expect(clock.finish()).toEqual({ turnMs: 5_000, llmMs: 2_000 });
  });
});
