/**
 * One turn's clocks for a Relay Bridge — ADR-0037 with the relay as the
 * bridge. Clients divide a turn's output tokens by an LLM-only time for a
 * generation rate (tps), and only the process that sees the whole event
 * stream can measure it:
 *
 *   turnMs = answer − send
 *   llmMs  = turnMs − union(tool windows, open asks)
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
 * The clocks are measured from the turn's own frames, so they need nothing
 * from the engine: an agent that never reports `in_progress` keeps its whole
 * wall time as `llmMs`.
 */

export interface TurnClocks {
  turnMs: number;
  llmMs: number;
}

export class TurnClock {
  private readonly startedAt: number;
  /** toolCallId → when its window opened; a closed window moves to `windows`. */
  private readonly openSince = new Map<string, number>();
  private readonly windows: Array<[number, number]> = [];
  /** Open upstream asks on this turn, and when the first of a run of them opened. */
  private openAsks = 0;
  private askSince: number | undefined;

  /** `now` is the seam tests drive; the default is the wall clock. */
  constructor(private readonly now: () => number = Date.now) {
    this.startedAt = now();
  }

  /** One upstream `session/update` of the turn, in arrival order. */
  observe(update: Record<string, unknown>): void {
    const kind = update["sessionUpdate"];
    if (kind !== "tool_call" && kind !== "tool_call_update") return;
    const id = update["toolCallId"];
    if (typeof id !== "string" || !id) return;
    const status = update["status"];
    const at = this.now();
    if (status === "in_progress") {
      if (!this.openSince.has(id)) this.openSince.set(id, at);
    } else if (status === "completed" || status === "failed") {
      const since = this.openSince.get(id);
      if (since === undefined) return; // never opened: a call that streamed nothing but its end
      this.openSince.delete(id);
      this.windows.push([since, at]);
    }
  }

  /** The upstream asked the client something; the turn is the user's until it is answered. */
  askOpened(): void {
    if (this.openAsks === 0) this.askSince = this.now();
    this.openAsks++;
  }

  /** One of the turn's asks was answered; the user's time ends when the last one is. */
  askSettled(): void {
    this.openAsks = Math.max(0, this.openAsks - 1);
    if (this.openAsks > 0 || this.askSince === undefined) return;
    const at = this.now();
    if (at > this.askSince) this.windows.push([this.askSince, at]);
    this.askSince = undefined;
  }

  /** The turn's clocks at its answer. Whatever is still open is clamped to it. */
  finish(): TurnClocks {
    const endedAt = this.now();
    for (const [id, since] of this.openSince) {
      this.openSince.delete(id);
      this.windows.push([since, endedAt]);
    }
    if (this.askSince !== undefined) {
      this.windows.push([this.askSince, endedAt]);
      this.askSince = undefined;
    }
    const turnMs = Math.max(0, endedAt - this.startedAt);
    return { turnMs, llmMs: Math.max(0, turnMs - unionLength(this.windows)) };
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
