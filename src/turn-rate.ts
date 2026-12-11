/**
 * The turn rate — the tok/s a client shows for a turn: its output tokens per
 * second of LLM-only time (ADR-0037's `llmMs`). The bridge computes it and
 * the clients only display it (ADR-0037, 2026-12-11 amendment): the final
 * rate of a turn that ended from the usage the engine reported, a live rate
 * while a turn runs from what its stream showed so far.
 */

/** How often a running turn's live rate is published. */
export const TURN_RATE_INTERVAL_MS = 5_000;

/**
 * A live rate is published only once the LLM clock has run this long: the
 * first frames of a request are a sample too short to divide by.
 */
export const TURN_RATE_MIN_CLOCK_MS = 1_000;

/**
 * Output tokens of a piece of streamed output, estimated from its
 * characters: 0.85 per CJK character, 0.25 per anything else. Fitted on five
 * days of completed text-only requests in the session store (365 requests):
 * 1.2% aggregate error on GLM-5.4, 1.7% on GLM-5.3-Flash — where the usual
 * "four characters per token" reads about four times low on Chinese. Counted
 * in UTF-16 code units, so an emoji is two "other" units, nearer its token
 * count than one.
 */
export function estimateOutputTokens(text: string): number {
  let cjk = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (
      (c >= 0x2e80 && c <= 0x9fff) ||
      (c >= 0xac00 && c <= 0xd7af) ||
      (c >= 0xf900 && c <= 0xfaff) ||
      (c >= 0xff00 && c <= 0xffef)
    ) {
      cjk++;
    }
  }
  return cjk * 0.85 + (text.length - cjk) * 0.25;
}

/**
 * The final rate of a turn, to one decimal: `outputTokens` per second of
 * `llmMs`, of `turnMs` where the LLM clock is not positive (the rule the
 * clients applied themselves before the bridge published the figure).
 * Undefined without output tokens or without a positive clock — a turn
 * publishes no rate then, as it publishes no `llmMs`.
 */
export function turnRate(
  outputTokens: number,
  llmMs: number | undefined,
  turnMs?: number,
): number | undefined {
  const ms = llmMs !== undefined && llmMs > 0 ? llmMs : turnMs;
  if (!(outputTokens > 0) || ms === undefined || !(ms > 0)) return undefined;
  return Math.round((outputTokens * 10_000) / ms) / 10;
}
