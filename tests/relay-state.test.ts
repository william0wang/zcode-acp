/**
 * state_update synthesis of a Relay Bridge (ADR-0040 §2): a v1 agent may send
 * no state of its own, so the relay derives the lifecycle from what it knows
 * — and stops guessing once the upstream reports state.
 */

import { describe, expect, it } from "vitest";

import { RelayState } from "../src/relay/state.js";

function harness(): { state: RelayState; emitted: Array<[string, Record<string, unknown>]> } {
  const emitted: Array<[string, Record<string, unknown>]> = [];
  const state = new RelayState((sessionId, update) => emitted.push([sessionId, update]));
  return { state, emitted };
}

const RUNNING = { sessionUpdate: "state_update", state: "running" };
const IDLE = { sessionUpdate: "state_update", state: "idle" };
const NEEDS_INPUT = { sessionUpdate: "state_update", state: "requires_action" };

describe("RelayState (synthesized: the upstream sends no state)", () => {
  it("a turn runs from start to end_turn", () => {
    const { state, emitted } = harness();
    const turn = state.turnStarted("s1");
    expect(state.phaseOf("s1")).toBe("running");
    state.turnEnded(turn, "end_turn", { inputTokens: 3 });
    expect(state.phaseOf("s1")).toBe("idle");
    expect(emitted).toEqual([
      ["s1", RUNNING],
      ["s1", { ...IDLE, stopReason: "end_turn", usage: { inputTokens: 3 } }],
    ]);
  });

  it("an upstream ask moves the turn to requires_action and back", () => {
    const { state, emitted } = harness();
    const turn = state.turnStarted("s1");
    state.askOpened("s1");
    expect(state.phaseOf("s1")).toBe("requires_action");
    state.askOpened("s1"); // two dialogs at once: the last answer returns to running
    state.askSettled("s1");
    expect(state.phaseOf("s1")).toBe("requires_action");
    state.askSettled("s1");
    expect(state.phaseOf("s1")).toBe("running");
    state.turnEnded(turn, "end_turn");
    expect(emitted.map(([, u]) => u["state"])).toEqual([
      "running",
      "requires_action",
      "running",
      "idle",
    ]);
  });

  it("an ask outside any turn changes no turn state", () => {
    const { state, emitted } = harness();
    state.askOpened("s1");
    state.askSettled("s1");
    expect(state.phaseOf("s1")).toBe("idle");
    expect(emitted).toEqual([]);
  });

  it("a failed turn ends idle with stopReason error and the upstream's error", () => {
    const { state, emitted } = harness();
    const turn = state.turnStarted("s1");
    state.turnFailed(turn, { code: 1301, message: "content blocked" });
    expect(state.phaseOf("s1")).toBe("idle");
    expect(emitted[1]?.[1]).toEqual({
      ...IDLE,
      stopReason: "error",
      error: { code: 1301, message: "content blocked" },
    });
    // No code at all reads as a generic internal error.
    const next = state.turnStarted("s1");
    state.turnFailed(next, { message: "gone" });
    expect(emitted[3]?.[1]).toMatchObject({ error: { code: -32603, message: "gone" } });
  });

  it("an ask still open when the turn ends is forgotten with it", () => {
    const { state, emitted } = harness();
    const turn = state.turnStarted("s1");
    state.askOpened("s1");
    state.turnEnded(turn, "cancelled");
    // Its late settlement must not revive a "running" for a finished turn.
    state.askSettled("s1");
    expect(state.phaseOf("s1")).toBe("idle");
    expect(emitted.map(([, u]) => u["state"])).toEqual(["running", "requires_action", "idle"]);
  });

  it("a turn's end settles that turn only — never a newer one on the same session", () => {
    const { state, emitted } = harness();
    const old = state.turnStarted("s1");
    state.forget("s1"); // the session was closed while the old prompt unwound upstream
    const fresh = state.turnStarted("s1");
    state.turnEnded(old, "cancelled");
    expect(state.phaseOf("s1")).toBe("running");
    state.turnEnded(fresh, "end_turn");
    expect(state.phaseOf("s1")).toBe("idle");
    expect(emitted.map(([, u]) => u["state"])).toEqual(["running", "running", "idle"]);
  });

  it("a turn ended after forget emits nothing", () => {
    const { state, emitted } = harness();
    const turn = state.turnStarted("s1");
    state.forget("s1");
    state.turnEnded(turn, "end_turn");
    expect(emitted).toEqual([["s1", RUNNING]]);
    expect(state.phaseOf("s1")).toBe("idle");
  });

  it("tracks sessions apart", () => {
    const { state } = harness();
    const a = state.turnStarted("a");
    state.turnStarted("b");
    state.turnEnded(a, "end_turn");
    expect(state.phaseOf("a")).toBe("idle");
    expect(state.phaseOf("b")).toBe("running");
  });
});

describe("RelayState (turn clocks — ADR-0037's tps denominator)", () => {
  it("the idle snapshot carries the turn's clocks beside its usage", () => {
    const { state, emitted } = harness();
    const turn = state.turnStarted("s1");
    state.turnEnded(turn, "end_turn", { outputTokens: 20 }, { turnMs: 4_000, llmMs: 1_000 });
    expect(emitted[1]?.[1]).toEqual({
      ...IDLE,
      stopReason: "end_turn",
      usage: { outputTokens: 20 },
      _meta: { zcode: { turnMs: 4_000, llmMs: 1_000 } },
    });
  });

  it("the idle snapshot carries the turn rate the relay computed beside them", () => {
    const { state, emitted } = harness();
    const turn = state.turnStarted("s1");
    state.turnEnded(turn, "end_turn", { outputTokens: 20 }, { turnMs: 4_000, llmMs: 1_000 }, 20);
    expect(emitted[1]?.[1]).toEqual({
      ...IDLE,
      stopReason: "end_turn",
      usage: { outputTokens: 20 },
      _meta: { zcode: { turnMs: 4_000, llmMs: 1_000, tps: 20 } },
    });
  });

  it("a failed turn publishes no clocks", () => {
    const { state, emitted } = harness();
    state.turnEnded(state.turnStarted("s1"), "end_turn", {}, { turnMs: 4_000, llmMs: 1_000 });
    state.turnFailed(state.turnStarted("s1"), { message: "boom" });
    expect(emitted.at(-1)?.[1]).not.toHaveProperty("_meta");
  });

  it("a native idle is not repeated for the clocks' sake", () => {
    const { state, emitted } = harness();
    const turn = state.turnStarted("s1");
    state.observe("s1", { sessionUpdate: "state_update", state: "idle" });
    state.turnEnded(turn, "end_turn", {}, { turnMs: 4_000, llmMs: 1_000 });
    expect(emitted).toEqual([["s1", RUNNING]]);
  });
});

describe("RelayState (native: the upstream sends its own state_update)", () => {
  it("a native idle ends the synthesis: no second idle with a different stopReason", () => {
    const { state, emitted } = harness();
    const first = state.turnStarted("s1");
    // Snapshots are idempotent, so the relay's `running` stays even for a
    // native agent — only the contradicting second `idle` is withheld.
    expect(emitted).toEqual([["s1", RUNNING]]);
    state.observe("s1", { sessionUpdate: "state_update", state: "running" });
    state.observe("s1", { sessionUpdate: "state_update", state: "idle", stopReason: "cancelled" });
    state.turnEnded(first, "cancelled");
    expect(emitted).toEqual([["s1", RUNNING]]);
    expect(state.phaseOf("s1")).toBe("idle");

    // The next turn the upstream ends without an idle is ended by the relay.
    const second = state.turnStarted("s1");
    state.turnEnded(second, "end_turn");
    expect(emitted.slice(1)).toEqual([
      ["s1", RUNNING],
      ["s1", { ...IDLE, stopReason: "end_turn" }],
    ]);
  });

  it("a native idle is per turn: a replayed old one does not swallow the next end", () => {
    const { state, emitted } = harness();
    state.turnStarted("s1");
    state.observe("s1", { sessionUpdate: "state_update", state: "idle" });
    const turn = state.turnStarted("s1");
    state.turnFailed(turn, { code: 1, message: "boom" });
    expect(emitted[emitted.length - 1]?.[1]).toMatchObject({ stopReason: "error" });
  });

  it("still reports an ask the upstream's own state does not cover", () => {
    const { state, emitted } = harness();
    const turn = state.turnStarted("s1");
    state.observe("s1", { sessionUpdate: "state_update", state: "running" });
    state.askOpened("s1");
    state.askSettled("s1");
    state.observe("s1", { sessionUpdate: "state_update", state: "idle" });
    state.turnEnded(turn, "end_turn");
    expect(emitted).toEqual([
      ["s1", RUNNING],
      ["s1", NEEDS_INPUT],
      ["s1", RUNNING],
    ]);
  });

  it("ends a turn the upstream left without an idle", () => {
    const { state, emitted } = harness();
    const turn = state.turnStarted("s1");
    state.observe("s1", { sessionUpdate: "state_update", state: "running" });
    state.turnEnded(turn, "max_tokens", { outputTokens: 99 });
    expect(emitted[1]?.[1]).toEqual({
      ...IDLE,
      stopReason: "max_tokens",
      usage: { outputTokens: 99 },
    });
  });

  it("ignores every other update kind and unknown states", () => {
    const { state, emitted } = harness();
    state.observe("s1", { sessionUpdate: "agent_message_chunk", content: {} });
    state.observe("s1", { sessionUpdate: "state_update", state: "teleported" });
    state.turnEnded(state.turnStarted("s1"), "end_turn");
    expect(state.phaseOf("s1")).toBe("idle");
    expect(emitted.map(([, u]) => u["state"])).toEqual(["running", "idle"]);
  });

  it("a native idle arriving after the prompt answered marks no live turn", () => {
    const { state, emitted } = harness();
    const turn = state.turnStarted("s1");
    state.turnEnded(turn, "end_turn");
    // (The transport delivers updates before the response; this only pins
    // that a stray late frame cannot resurrect or re-end anything.)
    state.observe("s1", { sessionUpdate: "state_update", state: "idle" });
    expect(emitted.map(([, u]) => u["state"])).toEqual(["running", "idle"]);
    expect(state.phaseOf("s1")).toBe("idle");
  });
});
