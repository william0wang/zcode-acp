/**
 * The Relay Bridge's turn clock (ADR-0037): `llmMs` is the turn's wall time
 * minus tool windows, open asks and each model request's wait for its first
 * output — unless the turn bills thought tokens the stream never showed.
 * Driven through the clock's own `now` seam, so every hop is exact.
 */

import { describe, expect, it } from "vitest";

import { TurnClock } from "../src/relay/turn-clock.js";

/** A clock on a hand-set time; `at(ms)` moves it. */
function harness() {
  let now = 0;
  const clock = new TurnClock(() => now);
  return { clock, at: (ms: number) => (now = ms) };
}

const text = (t: string) => ({
  sessionUpdate: "agent_message_chunk",
  content: { type: "text", text: t },
});
const thought = (t: string) => ({
  sessionUpdate: "agent_thought_chunk",
  content: { type: "text", text: t },
});
const tool = (status: string, id = "c1") => ({
  sessionUpdate: "tool_call_update",
  toolCallId: id,
  status,
});

describe("relay TurnClock: the wait for a request's first output", () => {
  it("subtracts each request's wait, booked by a second chunk of the same request", () => {
    const { clock, at } = harness();
    at(0);
    // Request 1: silent for 3 s, then a stream of thought and text.
    at(3_000);
    clock.observe(thought("thinking hard about it"));
    at(3_250);
    clock.observe(thought("still thinking")); // books [0,3000)
    at(4_000);
    clock.observe(text("run"));
    // The tool runs; the next request begins when it is done.
    at(4_500);
    clock.observe(tool("in_progress"));
    at(5_500);
    clock.observe(tool("completed"));
    at(7_500);
    clock.observe(text("do"));
    at(7_600);
    clock.observe(text("ne")); // books [5500,7500)
    at(8_000);
    // wall 8000 − tool 1000 − waits 3000 + 2000. A thought chunk is output
    // like any other; this usage bills no thought tokens.
    expect(clock.finish({ outputTokens: 20 })).toEqual({ turnMs: 8_000, llmMs: 2_000 });
  });

  it("books no wait behind a lone chunk: its tokens were made during the wait", () => {
    const { clock, at } = harness();
    at(0);
    at(3_200);
    clock.observe(text("OK"));
    at(3_300);
    expect(clock.finish({ outputTokens: 2 })).toEqual({ turnMs: 3_300, llmMs: 3_300 });
  });

  it("an empty chunk is no output, and a request without output keeps its wall time", () => {
    const { clock, at } = harness();
    at(0);
    at(1_000);
    clock.observe(text(""));
    at(4_000);
    clock.observe(text("a")); // first real output
    at(4_100);
    clock.observe(text("b")); // books [0,4000)
    at(4_500);
    clock.observe(tool("in_progress"));
    at(5_000);
    clock.observe(tool("completed"));
    // Request 2 emits a tool call only: nothing proves when it began to generate.
    at(6_000);
    clock.observe(tool("in_progress", "c2"));
    at(6_500);
    clock.observe(tool("completed", "c2"));
    at(7_000);
    // wall 7000 − tools 1000 − wait 4000.
    expect(clock.finish({ outputTokens: 10 })).toEqual({ turnMs: 7_000, llmMs: 2_000 });
  });

  it("a pending tool call is still the model's request (arguments streaming)", () => {
    const { clock, at } = harness();
    at(0);
    at(2_000);
    clock.observe(tool("pending"));
    at(2_500);
    clock.observe(text("a"));
    at(2_600);
    clock.observe(text("b")); // books [0,2500) across the pending
    at(3_000);
    expect(clock.finish({ outputTokens: 10 })).toEqual({ turnMs: 3_000, llmMs: 500 });
  });

  it("an ask ends the request; the next one's wait starts when it is answered", () => {
    const { clock, at } = harness();
    at(0);
    at(2_000);
    clock.observe(text("a"));
    at(2_100);
    clock.observe(text("b")); // books [0,2000)
    at(2_500);
    clock.askOpened();
    at(60_000);
    clock.askSettled();
    at(61_500);
    clock.observe(text("c"));
    at(61_600);
    clock.observe(text("d")); // books [60000,61500)
    at(62_000);
    // wall 62000 − ask [2500,60000) − waits 2000 + 1500.
    expect(clock.finish({ outputTokens: 10 })).toEqual({ turnMs: 62_000, llmMs: 1_000 });
  });

  it("a turn that bills thought tokens keeps every wait, streamed or not", () => {
    // Antigravity's shape: 25 thought tokens made before "OK", none streamed.
    const hidden = harness();
    hidden.at(0);
    hidden.at(4_000);
    hidden.clock.observe(text("OK"));
    hidden.clock.observe(text("!")); // books [0,4000)
    hidden.at(5_000);
    // The numerator holds those tokens; their time stays in the denominator.
    expect(hidden.clock.finish({ outputTokens: 27, thoughtTokens: 25 })).toEqual({
      turnMs: 5_000,
      llmMs: 5_000,
    });

    // A thought SUMMARY in one chunk is no proof the thought streamed as it
    // was made: Antigravity's whole thought landed as one 245-character chunk
    // for 227 billed tokens.
    const summary = harness();
    summary.at(0);
    summary.at(4_000);
    summary.clock.observe(thought("x".repeat(245)));
    summary.at(4_100);
    summary.clock.observe(text("done")); // books [0,4000)
    summary.at(5_000);
    expect(summary.clock.finish({ outputTokens: 300, thoughtTokens: 227 })).toEqual({
      turnMs: 5_000,
      llmMs: 5_000,
    });
  });

  it("thought tokens at zero or absent leave the waits subtracted", () => {
    const zero = harness();
    zero.at(0);
    zero.at(3_000);
    zero.clock.observe(text("a"));
    zero.at(3_100);
    zero.clock.observe(text("b")); // books [0,3000)
    zero.at(4_000);
    expect(zero.clock.finish({ outputTokens: 20, thoughtTokens: 0 })).toEqual({
      turnMs: 4_000,
      llmMs: 1_000,
    });
    expect(zero.clock.finish({ outputTokens: 20 })).toEqual({ turnMs: 4_000, llmMs: 1_000 });
  });
});
