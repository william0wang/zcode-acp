import type * as acp from "@agentclientprotocol/sdk/unstable";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { turnFiguresOf, turnResult } from "../src/handlers/session.js";
import { EventTranslator } from "../src/translators/event-translator.js";
import { estimateOutputTokens, turnRate } from "../src/turn-rate.js";

describe("estimateOutputTokens", () => {
  it("counts a CJK character at 0.85 tokens and anything else at 0.25", () => {
    expect(estimateOutputTokens("中文")).toBeCloseTo(1.7, 10);
    expect(estimateOutputTokens("abcd")).toBeCloseTo(1, 10);
    expect(estimateOutputTokens("中文abcd")).toBeCloseTo(2.7, 10);
    expect(estimateOutputTokens("")).toBe(0);
  });

  it("reads the CJK ranges the fit used: Han, Hangul, compatibility ideographs, fullwidth forms", () => {
    expect(estimateOutputTokens("\u4e2d\uac00\uf900\uff21")).toBeCloseTo(3.4, 10);
    // General punctuation (the em dash, the ellipsis) is `other`, as in the fit.
    expect(estimateOutputTokens("\u2014\u2026")).toBeCloseTo(0.5, 10);
  });

  it("counts UTF-16 code units, so an emoji is two `other` units", () => {
    expect(estimateOutputTokens("😀")).toBeCloseTo(0.5, 10);
  });
});

describe("turnRate", () => {
  it("is output tokens per second of the LLM clock, to one decimal", () => {
    expect(turnRate(100, 2_000)).toBe(50);
    expect(turnRate(157, 2_000)).toBe(78.5);
    expect(turnRate(10, 3_000)).toBe(3.3);
  });

  it("falls back to the wall clock only where the LLM clock is not positive", () => {
    expect(turnRate(100, undefined, 4_000)).toBe(25);
    expect(turnRate(100, 0, 4_000)).toBe(25);
    expect(turnRate(100, 1_000, 4_000)).toBe(100);
  });

  it("is undefined without output tokens or without a positive clock", () => {
    expect(turnRate(0, 1_000)).toBeUndefined();
    expect(turnRate(10, 0)).toBeUndefined();
    expect(turnRate(10, undefined)).toBeUndefined();
    expect(turnRate(10, 0, 0)).toBeUndefined();
  });
});

describe("the turn figures", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** A turn whose LLM clock ran `ms`, as far as its events show. */
  function finishedTurn(ms: number, usage: Record<string, number>): EventTranslator {
    const t = new EventTranslator();
    vi.setSystemTime(1_000);
    t.translate({ type: "turn.started" });
    vi.setSystemTime(1_000 + ms);
    t.translate({ type: "turn.completed", payload: { resultType: "success", usage } });
    return t;
  }
  const extrasOf = (response: acp.PromptResponse): Record<string, unknown> =>
    (response._meta as { zcode?: { usage?: Record<string, unknown> } } | undefined)?.zcode?.usage ??
    {};

  it("the V1 answer carries the usage where ACP puts it and no private figures", () => {
    const result = turnResult(finishedTurn(2_000, { outputTokens: 100 }), "end_turn");
    expect(result).toMatchObject({ stopReason: "end_turn", usage: { outputTokens: 100 } });
    expect(extrasOf(result)).toEqual({});
    // The LLM clock stays internal for the V2 idle snapshot.
    expect(turnFiguresOf(result)?.llmMs).toBe(2_000);
  });

  it("an answer without output tokens still keeps the internal clock and no private figures", () => {
    const result = turnResult(finishedTurn(2_000, { inputTokens: 30 }), "end_turn");
    expect(extrasOf(result)).toEqual({});
    expect(turnFiguresOf(result)?.llmMs).toBe(2_000);
  });
});
