/**
 * EventTranslator unit tests — ported from the Python test_event_translator.
 * Drives translate() with synthetic zcode events and asserts the internal
 * event dicts. No backend or ACP client required.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { EventTranslator } from "../src/translators/event-translator.js";
import type { InternalEvent } from "../src/translators/types.js";

function ev(
  type: string,
  payload: Record<string, unknown> = {},
  /**
   * turnId rides the event ENVELOPE in production (zcodeEventEnvelopeSchema,
   * zcode-protocol index.ts:1029-1041) — the turn.* payloads are strict and
   * carry no turnId. Pass it here, not inside the payload.
   */
  turnId?: string,
): {
  type: string;
  turnId?: string;
  payload: Record<string, unknown>;
} {
  return turnId === undefined ? { type, payload } : { type, turnId, payload };
}

describe("EventTranslator", () => {
  it("emits a TextDelta on model.streaming text_delta", () => {
    const t = new EventTranslator();
    const out = t.translate(ev("model.streaming", { kind: "text_delta", delta: "hello" }));
    expect(out).toEqual([{ kind: "TextDelta", text: "hello" }]);
  });

  it("carries assistantMessageId onto the emitted TextDelta", () => {
    const t = new EventTranslator();
    const out = t.translate(
      ev("model.streaming", { kind: "text_delta", delta: "hello", assistantMessageId: "m1" }),
    );
    expect(out).toEqual([{ kind: "TextDelta", text: "hello", messageId: "m1" }]);
  });

  it("caches tool input from tool_call and reuses it on scheduled (inputOmitted)", () => {
    const t = new EventTranslator();
    // model.streaming tool_call carries the full input.
    t.translate(
      ev("model.streaming", {
        kind: "tool_call",
        toolCallId: "c1",
        toolName: "Bash",
        input: { command: "ls -la", description: "list files" },
      }),
    );
    // tool.updated scheduled arrives with input omitted → falls back to cached.
    const out = t.translate(
      ev("tool.updated", { kind: "scheduled", toolCallId: "c1", inputOmitted: true }),
    );
    expect(out).toHaveLength(1);
    const newEv = out[0] as Extract<InternalEvent, { kind: "ToolCallNew" }>;
    expect(newEv.callId).toBe("c1");
    expect(newEv.tool).toBe("Bash");
    expect(newEv.acpKind).toBe("execute");
    expect(newEv.title).toContain("ls -la"); // Bash command NOT truncated
    expect(newEv.input).toEqual({ command: "ls -la", description: "list files" });
  });

  it("dedupes ToolCallNew by call_id across scheduled events", () => {
    const t = new EventTranslator();
    t.translate(ev("tool.updated", { kind: "scheduled", toolCallId: "c2", toolName: "Read" }));
    const out2 = t.translate(
      ev("tool.updated", { kind: "scheduled", toolCallId: "c2", toolName: "Read" }),
    );
    expect(out2).toHaveLength(0);
  });

  it("creates a tool call before completing a result received without prior lifecycle events", () => {
    const t = new EventTranslator();
    t.translate(
      ev("model.streaming", {
        kind: "tool_call",
        toolCallId: "c3_missing_lifecycle",
        toolName: "Read",
        input: { file_path: "README.md" },
      }),
    );

    const out = t.translate(
      ev("tool.updated", {
        kind: "result",
        toolCallId: "c3_missing_lifecycle",
        result: { success: true, content: "file body" },
      }),
    );

    expect(out.map((event) => [event.kind, event.status])).toEqual([
      ["ToolCallNew", "in_progress"],
      ["ToolCallUpdate", "completed"],
    ]);
    expect(out[0]).toMatchObject({
      callId: "c3_missing_lifecycle",
      tool: "Read",
      input: { file_path: "README.md" },
    });
  });

  it("batch backfills only unseen/non-final ids (no content-less overwrite)", () => {
    const t = new EventTranslator();
    t.translate(ev("tool.updated", { kind: "scheduled", toolCallId: "c5", toolName: "Bash" }));
    // c5 already resulted → final.
    t.translate(ev("tool.updated", { kind: "result", toolCallId: "c5", result: { content: "x" } }));
    // batch includes c5 (final, skip) and c6 (unseen, skip — ghost prevention).
    const out = t.translate(
      ev("tool.updated", {
        kind: "batch",
        toolCallIds: ["c5", "c6"],
        successCount: 2,
        errorCount: 0,
      }),
    );
    expect(out).toHaveLength(0);
  });

  it("preserves the base mode and Plan flag from a SessionModeChanged event", () => {
    // EnterPlanMode flips only the runtime plan flag — the payload's `mode`
    // stays the underlying session mode; the advertised mode must be "plan".
    const t = new EventTranslator();
    const out = t.translate(
      ev("session.updated", {
        mode: "yolo",
        planEnabled: true,
        previousMode: "yolo",
        previousPlanEnabled: false,
        source: "tool",
      }),
    );
    expect(out).toEqual([{ kind: "ConfigChanged", mode: "yolo", planEnabled: true }]);
  });

  it("captures turn.failed error and does not treat it as resultType", () => {
    const t = new EventTranslator();
    t.translate(
      ev("turn.failed", { error: { type: "rate_limit", message: "quota exceeded", code: "1308" } }),
    );
    expect(t.turnFailed).toBe(true);
    expect(t.turnDone).toBe(true);
    expect(t.turnResultType).toBe("error");
    expect(t.turnError?.["code"]).toBe("1308");
  });

  it("treats turn.completed resultType=cancelled (not turn.failed)", () => {
    const t = new EventTranslator();
    t.translate(ev("turn.completed", { resultType: "cancelled" }));
    expect(t.turnFailed).toBe(false);
    expect(t.turnResultType).toBe("cancelled");
  });

  it("captures turn.completed usage verbatim and emits NO UsageDelta (#228)", () => {
    const t = new EventTranslator();
    const usage = {
      source: "provider",
      modelRequestCount: 2,
      inputTokens: 100,
      outputTokens: 40,
      totalTokens: 140,
      cacheReadTokens: 60,
      cacheWriteTokens: 5,
      reasoningTokens: 12,
      webFetchRequests: 0,
      webSearchRequests: 1,
    };
    const out = t.translate(
      ev("turn.completed", { resultType: "success", tokenCount: 140, usage }),
    );
    // The usage block is CUMULATIVE turn consumption (multi-request turns can
    // exceed the window) — it must never reach the context meter. Occupancy
    // comes from the reconciliation diff; consumption from PromptResponse.
    expect(t.turnUsage).toEqual(usage);
    expect(out).toEqual([{ kind: "TurnInfo", resultType: "success" }]);
  });
});

/**
 * The LLM-only turn clock (ADR-0037): wall time from OUR turn.started arrival
 * to turn.completed arrival minus the UNION of tool-execution windows and of
 * the model requests' waits for their first output.
 * Driven under vitest fake timers so every Date.now() hop is deterministic.
 */
describe("EventTranslator llm clock (llmMs)", () => {
  beforeAll(() => {
    vi.useFakeTimers();
  });
  afterAll(() => {
    vi.useRealTimers();
  });

  const scheduled = (id: string) =>
    ev("tool.updated", { kind: "scheduled", toolCallId: id, toolName: "Bash" });
  const result = (id: string) =>
    ev("tool.updated", { kind: "result", toolCallId: id, result: { content: "x" } });

  it("publishes wall − tool-window union; overlapping (parallel) tools are merged, not summed", () => {
    const t = new EventTranslator();
    vi.setSystemTime(1_000);
    t.translate(ev("turn.started", {}, "turn1"));
    vi.setSystemTime(2_000);
    t.translate(scheduled("a"));
    // b starts while a still runs: shared wall time, must not double-subtract.
    vi.setSystemTime(2_500);
    t.translate(scheduled("b"));
    vi.setSystemTime(3_500);
    t.translate(result("a"));
    t.translate(result("b"));
    vi.setSystemTime(5_000);
    t.translate(ev("turn.completed", { resultType: "success", usage: { outputTokens: 100 } }));
    // wall 4000; a=[2000,3500] b=[2500,3500] → union 1500 (a naive sum is 2500).
    expect(t.turnUsage?.["llmMs"]).toBe(2_500);
    // ACP-facing token fields stay untouched by the clock.
    expect(t.turnUsage?.["outputTokens"]).toBe(100);
  });

  it("clamps windows never closed by a terminal tool update at turn.completed", () => {
    const t = new EventTranslator();
    vi.setSystemTime(1_000);
    t.translate(ev("turn.started", {}, "turn1"));
    vi.setSystemTime(2_000);
    t.translate(scheduled("stuck"));
    vi.setSystemTime(6_000);
    t.translate(ev("turn.completed", { resultType: "success", usage: { outputTokens: 10 } }));
    // wall 5000; stuck clamped to [2000,6000] → llm 1000.
    expect(t.turnUsage?.["llmMs"]).toBe(1_000);
  });

  it("does not synthesize usage (or llmMs) when turn.completed carries none", () => {
    const t = new EventTranslator();
    vi.setSystemTime(1_000);
    t.translate(ev("turn.started", {}, "turn1"));
    vi.setSystemTime(3_000);
    t.translate(ev("turn.completed", { resultType: "success" }));
    expect(t.turnUsage).toBeNull();
  });

  it("publishes nothing on turn.failed and stops the clock", () => {
    const t = new EventTranslator();
    vi.setSystemTime(1_000);
    t.translate(ev("turn.started", {}, "turn1"));
    vi.setSystemTime(1_500);
    t.translate(scheduled("a"));
    vi.setSystemTime(2_000);
    t.translate(ev("turn.failed", { error: { code: "1308" } }));
    expect(t.turnUsage).toBeNull();
  });

  it("sums llmMs across a held-prompt chain; a late bg-card result does not pollute the next turn", () => {
    const t = new EventTranslator();
    // Chain turn 1: launches a background card that will outlive the turn.
    vi.setSystemTime(1_000);
    t.translate(ev("turn.started", {}, "turn1"));
    vi.setSystemTime(2_000);
    t.translate(ev("tool.updated", { kind: "scheduled", toolCallId: "bg1", toolName: "Agent" }));
    vi.setSystemTime(4_000);
    t.translate(ev("turn.completed", { resultType: "success", usage: { outputTokens: 10 } }));
    // bg1 window clamped to the turn end: llm = 3000 − 2000 = 1000.
    expect(t.turnUsage?.["llmMs"]).toBe(1_000);

    t.beginChainedTurn();
    // Chain turn 2: no new tools; the bg1 result lands mid-turn.
    vi.setSystemTime(5_000);
    t.translate(ev("turn.started", {}, "turn2"));
    vi.setSystemTime(5_500);
    t.translate(result("bg1"));
    vi.setSystemTime(7_000);
    t.translate(ev("turn.completed", { resultType: "success", usage: { outputTokens: 20 } }));
    // llm 2000 (bg1 is not a window of this turn) + chain 1000 = 3000.
    expect(t.turnUsage?.["llmMs"]).toBe(3_000);
    expect(t.turnUsage?.["outputTokens"]).toBe(30); // token fields still sum
  });

  it("skips tools of a foreign internal turn and clock events outside our turn", () => {
    const t = new EventTranslator();
    vi.setSystemTime(1_000);
    t.translate(ev("turn.started", {}, "turn1"));
    // A backend-internal (goal/compact) turn starts mid-turn: its tool events
    // belong to THAT turn and are dropped until it completes.
    vi.setSystemTime(2_000);
    t.translate(ev("turn.started", {}, "internal"));
    vi.setSystemTime(2_500);
    t.translate(scheduled("foreign-tool"));
    vi.setSystemTime(3_000);
    t.translate(ev("turn.completed", { resultType: "success" }, "internal"));
    vi.setSystemTime(4_000);
    t.translate(
      ev("turn.completed", { resultType: "success", usage: { outputTokens: 5 } }, "turn1"),
    );
    // wall 3000; foreign tool never opened a window → llm = 3000.
    expect(t.turnUsage?.["llmMs"]).toBe(3_000);
  });

  it("tool events of ANOTHER turn open no clock window (mirrored subagent tools)", () => {
    const t = new EventTranslator();
    // Chain turn 1 launches background subagents (4.0: always in the
    // background) and ends.
    vi.setSystemTime(1_000);
    t.translate(ev("turn.started", {}, "turn1"));
    vi.setSystemTime(2_000);
    t.translate(
      ev("turn.completed", { resultType: "success", usage: { outputTokens: 10 } }, "turn1"),
    );
    // Chain turn 2 (the adopted follow-up). The siblings' tool calls are
    // mirrored onto the parent stream under the LAUNCHING turn's id — they
    // still render as tool cards, but they are not this turn's work.
    t.beginChainedTurn();
    vi.setSystemTime(3_000);
    t.translate(ev("turn.started", {}, "turn2"));
    vi.setSystemTime(3_500);
    const mirrored = t.translate(
      ev(
        "tool.updated",
        { kind: "scheduled", toolCallId: "tool_subagent_a_1", toolName: "Bash" },
        "turn1",
      ),
    );
    expect(mirrored.some((r) => r.kind === "ToolCallNew")).toBe(true);
    vi.setSystemTime(6_000);
    t.translate(
      ev(
        "tool.updated",
        { kind: "result", toolCallId: "tool_subagent_a_1", result: { content: "x" } },
        "turn1",
      ),
    );
    // This turn's OWN tool still counts.
    vi.setSystemTime(6_500);
    t.translate(
      ev("tool.updated", { kind: "scheduled", toolCallId: "own", toolName: "Bash" }, "turn2"),
    );
    vi.setSystemTime(7_000);
    t.translate(
      ev("tool.updated", { kind: "result", toolCallId: "own", result: { content: "x" } }, "turn2"),
    );
    vi.setSystemTime(8_000);
    t.translate(
      ev("turn.completed", { resultType: "success", usage: { outputTokens: 20 } }, "turn2"),
    );
    // turn2: wall 5000, own window [6500,7000] → 4500; the mirrored
    // [3500,6000] is ignored (without the gate it would leave 2000). Chain:
    // 1000 + 4500.
    expect(t.turnUsage?.["llmMs"]).toBe(5_500);
  });

  // ---- wait for the first output (ADR-0037, 2026-12-10 amendment) ----

  const stream = (kind: string, delta: string, turnId?: string) =>
    ev("model.streaming", { kind, delta, assistantMessageId: "m1" }, turnId);

  it("subtracts each model request's wait for its first output, booked by a second frame", () => {
    const t = new EventTranslator();
    vi.setSystemTime(1_000);
    t.translate(ev("turn.started", {}, "turn1"));
    // Request 1: nothing for 3 s, then a stream of reasoning.
    vi.setSystemTime(4_000);
    t.translate(stream("reasoning_delta", "th"));
    vi.setSystemTime(4_250);
    t.translate(stream("reasoning_delta", "ink")); // books [1000,4000)
    vi.setSystemTime(6_000);
    t.translate(scheduled("a"));
    vi.setSystemTime(7_000);
    t.translate(result("a"));
    // Request 2 starts when the tool is done; its own wait is its own.
    vi.setSystemTime(9_000);
    t.translate(stream("text_delta", "he"));
    vi.setSystemTime(9_100);
    t.translate(stream("text_delta", "llo")); // books [7000,9000)
    vi.setSystemTime(10_000);
    t.translate(ev("turn.completed", { resultType: "success", usage: { outputTokens: 30 } }));
    // wall 9000 − tools 1000 − waits 5000.
    expect(t.turnUsage?.["llmMs"]).toBe(3_000);
  });

  it("books no wait behind a lone output frame", () => {
    const t = new EventTranslator();
    vi.setSystemTime(1_000);
    t.translate(ev("turn.started", {}, "turn1"));
    // A one-chunk reply: its tokens were generated during the "wait".
    vi.setSystemTime(5_000);
    t.translate(stream("text_delta", "OK"));
    vi.setSystemTime(6_000);
    t.translate(ev("turn.completed", { resultType: "success", usage: { outputTokens: 3 } }));
    expect(t.turnUsage?.["llmMs"]).toBe(5_000);
  });

  it("keeps an output-less request's whole wall time (a tool call that lands whole)", () => {
    const t = new EventTranslator();
    vi.setSystemTime(1_000);
    t.translate(ev("turn.started", {}, "turn1"));
    vi.setSystemTime(4_000);
    t.translate(
      ev("model.streaming", { kind: "tool_call", toolCallId: "a", toolName: "Bash", input: {} }),
    );
    vi.setSystemTime(4_500);
    t.translate(scheduled("a"));
    vi.setSystemTime(5_000);
    t.translate(result("a"));
    vi.setSystemTime(8_000);
    t.translate(stream("text_delta", "OK"));
    vi.setSystemTime(9_000);
    t.translate(ev("turn.completed", { resultType: "success", usage: { outputTokens: 34 } }));
    // wall 8000 − tool 500; neither request proved a stream.
    expect(t.turnUsage?.["llmMs"]).toBe(7_500);
  });

  it("times the first output at the first NON-EMPTY delta; tool input deltas count", () => {
    const t = new EventTranslator();
    vi.setSystemTime(1_000);
    t.translate(ev("turn.started", {}, "turn1"));
    vi.setSystemTime(2_000);
    t.translate(stream("text_delta", ""));
    vi.setSystemTime(3_000);
    t.translate(stream("tool_input_delta", "{"));
    vi.setSystemTime(3_200);
    t.translate(stream("tool_input_delta", '"cmd"')); // books [1000,3000)
    vi.setSystemTime(3_500);
    t.translate(scheduled("a"));
    vi.setSystemTime(4_500);
    t.translate(result("a"));
    vi.setSystemTime(5_000);
    t.translate(ev("turn.completed", { resultType: "success", usage: { outputTokens: 12 } }));
    // wall 4000 − tool 1000 − wait 2000.
    expect(t.turnUsage?.["llmMs"]).toBe(1_000);
  });

  it("restarts the wait when the LAST of parallel tools closes", () => {
    const t = new EventTranslator();
    vi.setSystemTime(1_000);
    t.translate(ev("turn.started", {}, "turn1"));
    vi.setSystemTime(2_000);
    t.translate(stream("text_delta", "a"));
    vi.setSystemTime(2_200);
    t.translate(stream("text_delta", "b")); // books [1000,2000)
    vi.setSystemTime(3_000);
    t.translate(scheduled("a"));
    vi.setSystemTime(3_500);
    t.translate(scheduled("b"));
    vi.setSystemTime(4_000);
    t.translate(result("a"));
    vi.setSystemTime(4_800);
    t.translate(result("b"));
    vi.setSystemTime(7_000);
    t.translate(stream("text_delta", "c"));
    vi.setSystemTime(7_100);
    t.translate(stream("text_delta", "d")); // books [4800,7000)
    vi.setSystemTime(8_000);
    t.translate(ev("turn.completed", { resultType: "success", usage: { outputTokens: 20 } }));
    // wall 7000 − tools [3000,4800) − waits 1000 + 2200.
    expect(t.turnUsage?.["llmMs"]).toBe(2_000);
  });

  it("books no wait on a mirrored subagent stream, and resets the waits per chain turn", () => {
    const t = new EventTranslator();
    vi.setSystemTime(1_000);
    t.translate(ev("turn.started", {}, "turn1"));
    vi.setSystemTime(4_000);
    t.translate(stream("text_delta", "a"));
    vi.setSystemTime(4_200);
    t.translate(stream("text_delta", "b")); // books [1000,4000)
    vi.setSystemTime(5_000);
    t.translate(ev("turn.completed", { resultType: "success", usage: { outputTokens: 10 } }));
    expect(t.turnUsage?.["llmMs"]).toBe(1_000);

    t.beginChainedTurn();
    vi.setSystemTime(6_000);
    t.translate(ev("turn.started", {}, "turn2"));
    // A sibling subagent's stream rides the parent wire under the launching
    // turn's id: not this request's output.
    vi.setSystemTime(6_500);
    t.translate(stream("text_delta", "x", "turn1"));
    vi.setSystemTime(6_600);
    t.translate(stream("text_delta", "y", "turn1"));
    vi.setSystemTime(9_000);
    t.translate(stream("text_delta", "c"));
    vi.setSystemTime(10_000);
    t.translate(
      ev("turn.completed", { resultType: "success", usage: { outputTokens: 20 } }, "turn2"),
    );
    // turn2 books nothing (wall 4000, one own frame); turn1's wait is not
    // subtracted a second time: 1000 + 4000.
    expect(t.turnUsage?.["llmMs"]).toBe(5_000);
  });
});

/**
 * The live turn rate (ADR-0037, 2026-12-11 amendment): what the turn's rate
 * will be, estimated while it runs — output so far over LLM time so far. The
 * same fake-timer drive as the clock above.
 */
describe("EventTranslator live turn rate", () => {
  beforeAll(() => {
    vi.useFakeTimers();
  });
  afterAll(() => {
    vi.useRealTimers();
  });

  const scheduled = (id: string) =>
    ev("tool.updated", { kind: "scheduled", toolCallId: id, toolName: "Bash" });
  const result = (id: string) =>
    ev("tool.updated", { kind: "result", toolCallId: id, result: { content: "x" } });
  const stream = (kind: string, delta: string, turnId?: string) =>
    ev("model.streaming", { kind, delta, assistantMessageId: "m1" }, turnId);

  it("is output so far over LLM time so far, and nothing before the clock has run a second", () => {
    const t = new EventTranslator();
    vi.setSystemTime(1_000);
    t.translate(ev("turn.started", {}, "turn1"));
    // The model is silent for 3 s, then streams.
    vi.setSystemTime(4_000);
    t.translate(stream("text_delta", "ab"));
    vi.setSystemTime(4_200);
    t.translate(stream("text_delta", "cd")); // books [1000,4000)
    // 200 ms of clock: too short a sample to divide by.
    expect(t.liveTurnRate()).toBeNull();
    vi.setSystemTime(5_000);
    t.translate(stream("text_delta", "ef"));
    // 6 chars at 0.25 = 1.5 tokens over 1000 ms.
    expect(t.liveTurnRate()).toBe(1.5);
  });

  it("neither falls while the model is silent nor starts from a lone frame", () => {
    const t = new EventTranslator();
    vi.setSystemTime(1_000);
    t.translate(ev("turn.started", {}, "turn1"));
    expect(t.liveTurnRate()).toBeNull();
    vi.setSystemTime(4_000);
    t.translate(stream("text_delta", "ab"));
    vi.setSystemTime(5_000);
    // One frame in 4 s: the request is still a wait — a rate of 2 chars over
    // 4 s would read as a model at a standstill.
    expect(t.liveTurnRate()).toBeNull();
    vi.setSystemTime(5_200);
    t.translate(stream("text_delta", "cd")); // books [1000,4000)
    vi.setSystemTime(6_000);
    // The clock runs from the FIRST frame: 4000→6000; 4 chars = 1 token.
    expect(t.liveTurnRate()).toBe(0.5);
  });

  it("estimates reasoning and tool-argument deltas like text", () => {
    const t = new EventTranslator();
    vi.setSystemTime(1_000);
    t.translate(ev("turn.started", {}, "turn1"));
    vi.setSystemTime(2_000);
    t.translate(stream("reasoning_delta", "ab"));
    vi.setSystemTime(2_200);
    t.translate(stream("tool_input_delta", "cd")); // books [1000,2000)
    vi.setSystemTime(3_000);
    t.translate(stream("text_delta", "ef"));
    // 6 chars = 1.5 tokens over 1000 ms.
    expect(t.liveTurnRate()).toBe(1.5);
  });

  it("clamps a tool still running to now, and leaves the clock untouched", () => {
    const t = new EventTranslator();
    vi.setSystemTime(1_000);
    t.translate(ev("turn.started", {}, "turn1"));
    vi.setSystemTime(2_000);
    t.translate(stream("text_delta", "ab"));
    vi.setSystemTime(2_200);
    t.translate(stream("text_delta", "cd")); // books [1000,2000)
    vi.setSystemTime(3_000);
    t.translate(scheduled("a"));
    // 5 s into the tool the rate is what it was when the tool took over.
    vi.setSystemTime(8_000);
    expect(t.liveTurnRate()).toBe(1);
    vi.setSystemTime(9_000);
    t.translate(result("a"));
    vi.setSystemTime(10_000);
    t.translate(ev("turn.completed", { resultType: "success", usage: { outputTokens: 40 } }));
    // Had the read closed the window at 8000, the clock would read 3000.
    expect(t.turnUsage?.["llmMs"]).toBe(2_000);
  });

  it("counts the chain's finished turns by their reported counts, and only this turn's stream", () => {
    const t = new EventTranslator();
    vi.setSystemTime(1_000);
    t.translate(ev("turn.started", {}, "turn1"));
    vi.setSystemTime(2_000);
    t.translate(stream("text_delta", "ab"));
    vi.setSystemTime(2_200);
    t.translate(stream("text_delta", "cd"));
    vi.setSystemTime(3_000);
    t.translate(ev("turn.completed", { resultType: "success", usage: { outputTokens: 90 } }));
    expect(t.turnUsage?.["llmMs"]).toBe(1_000);
    // The turn is over: nothing is live.
    expect(t.liveTurnRate()).toBeNull();

    t.beginChainedTurn();
    vi.setSystemTime(4_000);
    t.translate(ev("turn.started", {}, "turn2"));
    // turn2 is silent: the chain's rate so far is turn1's reported figure.
    expect(t.liveTurnRate()).toBe(90);
    // A sibling subagent's stream rides the parent wire under the LAUNCHING
    // turn's id: not this turn's output.
    vi.setSystemTime(4_500);
    t.translate(stream("text_delta", "x".repeat(400), "turn1"));
    vi.setSystemTime(5_000);
    t.translate(stream("text_delta", "ef"));
    vi.setSystemTime(5_200);
    t.translate(stream("text_delta", "gh")); // books [4000,5000)
    vi.setSystemTime(6_000);
    // turn1's 90 reported tokens + this turn's 4 chars (its own stream only,
    // and turn1's streamed estimate is not counted a second time), over
    // 1000 + 1000 ms.
    expect(t.liveTurnRate()).toBe(45.5);
  });
});

describe("EventTranslator background-task turn deferral", () => {
  it("skips every event of a background_task turn (defers to BackgroundTaskListener)", () => {
    const t = new EventTranslator();
    // A background notification turn starts.
    t.translate(ev("turn.started", { inputSource: "background_task" }, "turn_bg"));
    // Its text deltas MUST NOT be emitted (else double-forwarded alongside the
    // bg listener) and MUST NOT set turnStarted.
    const out1 = t.translate(ev("model.streaming", { kind: "text_delta", delta: "bg result" }));
    expect(out1).toEqual([]);
    expect(t.turnStarted).toBe(false);
    // Its turn.completed MUST NOT set turnDone (else it'd exit the user's
    // still-running real turn).
    const out2 = t.translate(ev("turn.completed", { resultType: "success" }));
    expect(out2).toEqual([]);
    expect(t.turnDone).toBe(false);
  });
});

describe("EventTranslator foreign internal-turn attribution", () => {
  it("ignores a goal/compact internal turn started mid-turn (ghost-completed bug)", () => {
    const t = new EventTranslator();
    t.translate(ev("turn.started", {}, "turn_user"));
    // session/goal(set) starts a backend-internal turn on the same session.
    expect(t.translate(ev("turn.started", {}, "turn_goal"))).toEqual([]);
    // Its output and terminal event MUST NOT touch this translator's state.
    expect(t.translate(ev("model.streaming", { kind: "text_delta", delta: "goal ack" }))).toEqual(
      [],
    );
    expect(t.translate(ev("turn.completed", { resultType: "success" }, "turn_goal"))).toEqual([]);
    expect(t.turnDone).toBe(false);
    // The user's own turn completes normally afterwards.
    t.translate(ev("turn.completed", { resultType: "success" }, "turn_user"));
    expect(t.turnDone).toBe(true);
  });

  it("reads turnId from the ENVELOPE, where 0.16.9 puts it", () => {
    // The attribution guard was dead code while it read the payload: the
    // turn.* payloads are strict and carry no turnId (source: zcode-protocol
    // index.ts:1166+, 1229+), so a payload-only read never armed it.
    const t = new EventTranslator();
    t.translate(ev("turn.started", {}, "turn_user"));
    // A control-only turn (session/goal set) lands mid-user-turn.
    expect(t.translate(ev("turn.started", {}, "turn_ctl"))).toEqual([]);
    expect(t.translate(ev("model.streaming", { kind: "text_delta", delta: "ctl" }))).toEqual([]);
    // Its terminal event names ITS turn on the envelope — dropped, and our
    // turn keeps running.
    expect(t.translate(ev("turn.completed", { resultType: "success" }, "turn_ctl"))).toEqual([]);
    expect(t.turnDone).toBe(false);
    t.translate(ev("turn.completed", { resultType: "success" }, "turn_user"));
    expect(t.turnDone).toBe(true);
  });

  it("accepts a turn.completed matching the active turnId", () => {
    const t = new EventTranslator();
    t.translate(ev("turn.started", {}, "turn_user"));
    const out = t.translate(ev("turn.completed", { resultType: "success" }, "turn_user"));
    expect(t.turnDone).toBe(true);
    expect(out).toEqual([{ kind: "TurnInfo", resultType: "success" }]);
  });

  it("processes OUR turn.completed even while a foreign turn is still in flight", () => {
    const t = new EventTranslator();
    t.translate(ev("turn.started", {}, "turn_user"));
    t.translate(ev("turn.started", {}, "turn_goal")); // foreign, skipping
    // The user turn completes FIRST (goal turn still running) — its terminal
    // event must NOT be swallowed as foreign, else the turn loop hangs until
    // the STALE_FREEZE_MS backstop.
    t.translate(ev("turn.completed", { resultType: "success" }, "turn_user"));
    expect(t.turnDone).toBe(true);
  });
});

describe("EventTranslator protocol-layer terminal broadcast (state.updated)", () => {
  // 0.16.9's protocol layer emits state.updated {reason:"prompt_completed"} in
  // runPromptTurnInBackground's finally (server-operations.ts:2469) and
  // "prompt_failed" when the turn threw (:2445). Unlike turn.completed it is
  // emitted by the protocol layer, so it survives a deaf event stream; the
  // turn loop's stall branch consults these flags to end a lost-terminal turn
  // in seconds instead of waiting out STALE_FREEZE_MS.
  it("ignores a terminal broadcast that arrives before our turn.started (previous turn's)", () => {
    const t = new EventTranslator();
    t.translate(ev("state.updated", { reason: "prompt_completed" }));
    expect(t.sawPromptCompleted).toBe(false);
  });
});

describe("EventTranslator tool name lifecycle", () => {
  it("reconciles only unconfirmed, settled calls from stored history", () => {
    const t = new EventTranslator();
    t.translate(ev("tool.updated", { kind: "scheduled", toolCallId: "c_done", toolName: "Alias" }));
    t.translate(ev("tool.updated", { kind: "scheduled", toolCallId: "c_run", toolName: "Alias" }));
    t.translate(ev("tool.updated", { kind: "scheduled", toolCallId: "c_blank", toolName: " " }));
    t.translate(ev("tool.updated", { kind: "scheduled", toolCallId: "c_perm", toolName: "Alias" }));
    t.confirmToolName("c_perm", "Write");
    const tool = (part: Record<string, unknown>) => ({ type: "tool", ...part });

    const updates = t.reconcileToolNames([
      {
        info: { id: "m_a", role: "assistant" },
        parts: [
          tool({ callId: "c_done", tool: "Stored", state: { status: "completed" } }),
          tool({ callId: "c_run", tool: "Stored", state: { status: "running" } }),
          tool({ callID: "c_blank", tool: "Read", state: { status: "error" } }),
          tool({ callId: "c_perm", tool: "Stored", state: { status: "completed" } }),
          tool({ callId: "c_unseen", tool: "Stored", state: { status: "completed" } }),
        ],
      },
    ] as never);

    expect(updates).toEqual([
      { kind: "ToolCallName", callId: "c_done", name: "Stored" },
      { kind: "ToolCallName", callId: "c_blank", name: "Read" },
    ]);
    expect(t.hasUnconfirmedToolNames()).toBe(true); // c_run is still open
  });

  it("omits tool on an unnamed started call without caching 'unknown' for follow-up events", () => {
    const t = new EventTranslator();
    const started = t.translate(ev("tool.updated", { kind: "started", toolCallId: "c_noname" }));
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({ kind: "ToolCallNew", callId: "c_noname", title: "unknown" });
    expect("tool" in started[0]!).toBe(false);

    // Subsequent unnamed result must still have empty tool (proving "unknown" was never cached).
    const res = t.translate(
      ev("tool.updated", { kind: "result", toolCallId: "c_noname", result: "ok" }),
    );
    expect(res).toEqual([
      expect.objectContaining({
        kind: "ToolCallUpdate",
        callId: "c_noname",
        tool: "",
        status: "completed",
      }),
    ]);
  });

  it.each(["permission.requested", "permission.resolved"])(
    "confirms a name from %s on the event's own tool ID",
    (type) => {
      const t = new EventTranslator();
      const callId = "tool_subagent_agent_child";
      const permission = ev(type, { toolCallId: callId, toolName: "TaskStop" });
      t.translate(
        ev("tool.updated", { kind: "scheduled", toolCallId: callId, toolName: "KillShell" }),
      );
      t.translate(
        ev("tool.updated", { kind: "scheduled", toolCallId: "child", toolName: "KillShell" }),
      );

      expect(t.translate(permission)).toEqual([{ kind: "ToolCallName", callId, name: "TaskStop" }]);
      expect(t.translate(permission)).toEqual([]);
      expect(t.toolNames.get("child")).toBe("KillShell");
      expect(
        t.translate(ev("permission.resolved", { toolCallId: callId, decision: "deny" })),
      ).toEqual([]);
    },
  );

  it("promotes an aliased tool name to its canonical name once on started", () => {
    const t = new EventTranslator();
    const sched = t.translate(
      ev("tool.updated", {
        kind: "scheduled",
        toolCallId: "c_alias",
        toolName: "LocalToolSearch",
        input: { query: "grep" },
      }),
    );
    expect(sched).toEqual([
      expect.objectContaining({
        kind: "ToolCallNew",
        callId: "c_alias",
        tool: "LocalToolSearch",
        status: "pending",
      }),
    ]);

    const started = t.translate(
      ev("tool.updated", {
        kind: "started",
        toolCallId: "c_alias",
        toolName: "ToolSearch",
      }),
    );
    expect(started).toEqual([
      { kind: "ToolCallName", callId: "c_alias", name: "ToolSearch" },
      { kind: "ToolCallUpdate", callId: "c_alias", status: "in_progress" },
    ]);

    const res = t.translate(
      ev("tool.updated", { kind: "result", toolCallId: "c_alias", result: { tools: [] } }),
    );
    expect(res).toEqual([
      expect.objectContaining({
        kind: "ToolCallUpdate",
        callId: "c_alias",
        tool: "ToolSearch",
        status: "completed",
      }),
    ]);
  });

  it("keeps permission-confirmed canonical name across inverted scheduled and denied error", () => {
    const t = new EventTranslator();
    // Queue inversion: permission arrives before queued scheduled(alias), then user denies (no started).
    t.confirmToolName("c_inv", "ToolSearch");

    const sched = t.translate(
      ev("tool.updated", {
        kind: "scheduled",
        toolCallId: "c_inv",
        toolName: "LocalToolSearch",
        input: { query: "foo" },
      }),
    );
    expect(sched).toEqual([
      expect.objectContaining({
        kind: "ToolCallNew",
        callId: "c_inv",
        tool: "ToolSearch",
        status: "pending",
      }),
    ]);

    const err = t.translate(
      ev("tool.updated", {
        kind: "error",
        toolCallId: "c_inv",
        error: { message: "Permission denied" },
      }),
    );
    expect(err).toEqual([
      expect.objectContaining({
        kind: "ToolCallUpdate",
        callId: "c_inv",
        tool: "ToolSearch",
        status: "failed",
      }),
    ]);
  });

  it("does not emit a duplicate ToolCallName on started when permission already confirmed it", () => {
    const t = new EventTranslator();
    t.translate(
      ev("tool.updated", {
        kind: "scheduled",
        toolCallId: "c_perm",
        toolName: "LocalToolSearch",
      }),
    );
    t.confirmToolName("c_perm", "ToolSearch");

    const started = t.translate(
      ev("tool.updated", {
        kind: "started",
        toolCallId: "c_perm",
        toolName: "ToolSearch",
      }),
    );
    expect(started).toEqual([{ kind: "ToolCallUpdate", callId: "c_perm", status: "in_progress" }]);

    const res = t.translate(
      ev("tool.updated", { kind: "result", toolCallId: "c_perm", result: "ok" }),
    );
    expect(res).toEqual([
      expect.objectContaining({
        kind: "ToolCallUpdate",
        callId: "c_perm",
        tool: "ToolSearch",
        status: "completed",
      }),
    ]);
  });

  it("preserves cached tool name against differing progress names and whitespace-only follow-ups", () => {
    const t = new EventTranslator();
    t.translate(ev("tool.updated", { kind: "scheduled", toolCallId: "c_bash", toolName: "bash" }));
    const prog = t.translate(
      ev("tool.updated", {
        kind: "progress",
        toolCallId: "c_bash",
        toolName: "Bash",
        stdoutTail: "hi",
      }),
    );
    expect(prog).toEqual([
      expect.objectContaining({
        kind: "ToolCallUpdate",
        callId: "c_bash",
        tool: "bash",
        status: "in_progress",
      }),
    ]);

    const blankRes = t.translate(
      ev("tool.updated", {
        kind: "result",
        toolCallId: "c_bash",
        toolName: " \t ",
        result: { exitCode: 0 },
      }),
    );
    expect(blankRes).toEqual([
      expect.objectContaining({
        kind: "ToolCallUpdate",
        callId: "c_bash",
        tool: "bash",
        status: "completed",
      }),
    ]);
  });
});
