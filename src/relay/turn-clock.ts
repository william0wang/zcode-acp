/**
 * One turn's clocks for a Relay Bridge — ADR-0037 with the relay as the
 * bridge. The bridge divides a turn's output tokens by an LLM-only time for
 * the turn rate it publishes (tps, ADR-0037's 2026-12-11 amendment), and
 * only the process that sees the whole event stream can measure it:
 *
 *   turnMs = answer − send
 *   llmMs  = turnMs − union(tool windows, open asks, first-output waits)
 *
 * A tool window opens when the upstream reports a call `in_progress` and
 * closes on its terminal status; one still open at the answer is clamped to
 * it. The UNION is taken, not the sum — parallel calls share real time. A
 * `pending` call opens nothing: an agent that streams its tool calls is still
 * generating the arguments then (the pi adapter emits `pending` at
 * `toolcall_start`), which is the model's time, not a tool's.
 *
 * An upstream ask (a permission prompt, a question) is the user's time for
 * the same reason, and it is measured apart from the tool windows: an agent
 * may ask BEFORE it reports the call running (the pi adapter's approval is
 * the `tool_call` hook), where no tool window is open yet.
 *
 * A first-output wait (ADR-0037, 2026-12-10 amendment) is the stretch of a
 * model request before its first non-empty text or thought chunk: from the
 * turn's start, or from the moment the last tool window closed and the last
 * ask was answered — the next request begins there — to that first chunk. It
 * is booked ONLY once a SECOND chunk arrives in the same stretch: a lone chunk
 * carries output generated during the "wait" (a one-chunk reply, a thought
 * that never streamed), and subtracting that time would print an inflated
 * rate. A request that outputs nothing keeps its whole wall time.
 *
 * A turn that bills thought tokens keeps every wait (ADR-0037, 2026-12-10
 * amendment): the thought is generated BEFORE the visible answer, i.e. inside
 * the leading waits, and `outputTokens` may count it (Antigravity: a
 * 27-token turn is 25 thought tokens and "OK"). Dropping the waits would
 * then divide tokens by a denominator without their time. The relay cannot
 * tell an engine that streams its thought as it is made from one that
 * delivers a summary once — Antigravity's whole thought arrived as ONE
 * 245-character chunk for 227 billed tokens — so a `usage` with
 * `thoughtTokens` above zero publishes the clock without the waits.
 *
 * The clocks are measured from the turn's own frames, so they need nothing
 * from the engine: an agent that never reports `in_progress` keeps its whole
 * wall time as `llmMs`.
 */

export interface TurnClocks {
  turnMs: number;
  llmMs: number;
}

/** The model request under way: nothing of it booked yet. */
interface OutputStretch {
  startedAt: number;
  firstOutputAt: number | null;
  waitBooked: boolean;
}

export class TurnClock {
  private readonly startedAt: number;
  /** toolCallId → when its window opened; a closed window moves to `windows`. */
  private readonly openSince = new Map<string, number>();
  private readonly windows: Array<[number, number]> = [];
  /** Open upstream asks on this turn, and when the first of a run of them opened. */
  private openAsks = 0;
  private askSince: number | undefined;
  private readonly waits: Array<[number, number]> = [];
  /** Null while a tool runs or an ask is open: no model request is under way then. */
  private stretch: OutputStretch | null;

  /** `now` is the seam tests drive; the default is the wall clock. */
  constructor(private readonly now: () => number = Date.now) {
    this.startedAt = now();
    this.stretch = { startedAt: this.startedAt, firstOutputAt: null, waitBooked: false };
  }

  /** One upstream `session/update` of the turn, in arrival order. */
  observe(update: Record<string, unknown>): void {
    const kind = update["sessionUpdate"];
    if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
      const content = update["content"] as Record<string, unknown> | undefined;
      const text = content?.["text"];
      if (typeof text === "string" && text) this.noteOutput();
      return;
    }
    if (kind !== "tool_call" && kind !== "tool_call_update") return;
    const id = update["toolCallId"];
    if (typeof id !== "string" || !id) return;
    const status = update["status"];
    const at = this.now();
    if (status === "in_progress") {
      if (!this.openSince.has(id)) {
        this.openSince.set(id, at);
        this.stretch = null;
      }
    } else if (status === "completed" || status === "failed") {
      const since = this.openSince.get(id);
      if (since === undefined) return; // never opened: a call that streamed nothing but its end
      this.openSince.delete(id);
      this.windows.push([since, at]);
      if (this.openSince.size === 0 && this.askSince === undefined) this.beginStretch();
    }
  }

  /** The upstream asked the client something; the turn is the user's until it is answered. */
  askOpened(): void {
    if (this.openAsks === 0) {
      this.askSince = this.now();
      this.stretch = null;
    }
    this.openAsks++;
  }

  /** One of the turn's asks was answered; the user's time ends when the last one is. */
  askSettled(): void {
    this.openAsks = Math.max(0, this.openAsks - 1);
    if (this.openAsks > 0 || this.askSince === undefined) return;
    const at = this.now();
    if (at > this.askSince) this.windows.push([this.askSince, at]);
    this.askSince = undefined;
    if (this.openSince.size === 0) this.beginStretch();
  }

  /** A model request began: its wait for the first output is running. */
  private beginStretch(): void {
    this.stretch = { startedAt: this.now(), firstOutputAt: null, waitBooked: false };
  }

  /** A non-empty text or thought chunk of the request under way. */
  private noteOutput(): void {
    const stretch = this.stretch;
    if (!stretch) return;
    const at = this.now();
    if (stretch.firstOutputAt === null) {
      stretch.firstOutputAt = at;
    } else if (!stretch.waitBooked) {
      stretch.waitBooked = true;
      if (stretch.firstOutputAt > stretch.startedAt) {
        this.waits.push([stretch.startedAt, stretch.firstOutputAt]);
      }
    }
  }

  /**
   * The turn's clocks at its answer, for the turn's own `usage`. Whatever is
   * still open is clamped to it. A turn that bills thought tokens keeps every
   * booked wait in the clock (see the module doc).
   */
  finish(usage: Record<string, unknown>): TurnClocks {
    const endedAt = this.now();
    for (const [id, since] of this.openSince) {
      this.openSince.delete(id);
      this.windows.push([since, endedAt]);
    }
    if (this.askSince !== undefined) {
      this.windows.push([this.askSince, endedAt]);
      this.askSince = undefined;
    }
    const thoughtTokens = usage["thoughtTokens"];
    const billsThought = typeof thoughtTokens === "number" && thoughtTokens > 0;
    const turnMs = Math.max(0, endedAt - this.startedAt);
    return {
      turnMs,
      llmMs: Math.max(
        0,
        turnMs - unionLength(billsThought ? this.windows : [...this.windows, ...this.waits]),
      ),
    };
  }
}

/** Total length of the union of `[start, end)` spans. */
function unionLength(spans: Array<[number, number]>): number {
  if (spans.length === 0) return 0;
  const sorted = [...spans].sort((a, b) => a[0] - b[0]);
  let total = 0;
  let [from, to] = sorted[0]!;
  for (const [start, end] of sorted.slice(1)) {
    if (start > to) {
      total += to - from;
      from = start;
    } else if (end < to) {
      continue; // nested in the span being accumulated
    }
    to = end;
  }
  return total + to - from;
}
