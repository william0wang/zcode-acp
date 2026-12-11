/**
 * Regression tests for the "compaction → UI shows nothing" bug.
 *
 * Root cause (sess_b3249788 incident, 2026-08-12): after a compaction the
 * backend auto-resumes the main-branch turn. A user send made while that turn
 * is still active is steered into it and produces NO new `turn.started`. The
 * old turn-attribution gate (commit f49eb91) dropped every event until a
 * `turn.started` arrived, silently swallowing the whole turn's output in the
 * UI. The gate now only fires when this send preempted another prompt (the
 * only case leftover residue exists), and the turn-completion replay re-emits
 * assistant text that never reached the live event stream (deduped per message
 * id so live-streamed content is not duplicated).
 */

import { describe, expect, it } from "vitest";

/// Let fire-and-forget async helpers (the async stop pair) run their microtasks.
const flushAsync = () => new Promise<void>((resolve) => setImmediate(resolve));

import { preemptInFlightTurn, shouldDropEventForTurnAttribution } from "../src/handlers/session.js";
import { isContentLiveDelivered, ProjectionDiffer } from "../src/translators/projection-differ.js";
import { EventTranslator } from "../src/translators/event-translator.js";
import type { ZcodeMessage } from "../src/backend/types.js";

function ev(type: string) {
  return { type };
}

describe("turn-attribution gate: steer into a backend-owned turn must NOT be dropped", () => {
  it("keeps events when the send did not preempt anything (steer into resumed turn)", () => {
    // Compression just finished; the backend resumed its main-branch turn and
    // this send was steered into it — no new turn.started will ever arrive.
    expect(
      shouldDropEventForTurnAttribution(
        ev("model.streaming"),
        /* turnStarted */ false,
        /* preempted */ false,
      ),
    ).toBe(false);
    expect(
      shouldDropEventForTurnAttribution(
        ev("tool.updated"),
        /* turnStarted */ false,
        /* preempted */ false,
      ),
    ).toBe(false);
    // Its natural completion must also pass so the loop terminates normally.
    expect(
      shouldDropEventForTurnAttribution(
        ev("turn.completed"),
        /* turnStarted */ false,
        /* preempted */ false,
      ),
    ).toBe(false);
  });

  it("drops preempt residue only when this send cancelled another prompt", () => {
    // User interrupted an in-flight prompt: leftover events of the cancelled
    // turn land in the new listener's queue and must not contaminate it.
    expect(
      shouldDropEventForTurnAttribution(
        ev("model.streaming"),
        /* turnStarted */ false,
        /* preempted */ true,
      ),
    ).toBe(true);
    expect(
      shouldDropEventForTurnAttribution(
        ev("turn.completed"),
        /* turnStarted */ false,
        /* preempted */ true,
      ),
    ).toBe(true);
  });

  it("never drops anything once this turn's own turn.started arrived", () => {
    expect(
      shouldDropEventForTurnAttribution(
        ev("model.streaming"),
        /* turnStarted */ true,
        /* preempted */ true,
      ),
    ).toBe(false);
    expect(
      shouldDropEventForTurnAttribution(
        ev("turn.completed"),
        /* turnStarted */ true,
        /* preempted */ true,
      ),
    ).toBe(false);
  });

  it("never drops a turn.started event itself", () => {
    expect(
      shouldDropEventForTurnAttribution(
        ev("turn.started"),
        /* turnStarted */ false,
        /* preempted */ true,
      ),
    ).toBe(false);
  });
});

describe("turn-completion replay: re-emit text never streamed live, dedup by message id", () => {
  function assistantMsg(id: string, text: string, reasoning?: string): ZcodeMessage {
    const parts: Array<Record<string, unknown>> = [{ type: "text", text }];
    if (reasoning) parts.push({ type: "reasoning", text: reasoning });
    return { info: { id, role: "assistant" }, parts };
  }

  it("tags replayed TextDelta/ReasoningDelta with the backend message id", () => {
    const differ = new ProjectionDiffer();
    const events = differ.diff({
      projection: { status: "idle" },
      messages: [assistantMsg("msg_missing_1", "output produced while no listener was attached")],
    });
    const text = events.find((e) => e.kind === "TextDelta");
    expect(text).toEqual({
      kind: "TextDelta",
      text: "output produced while no listener was attached",
      messageId: "msg_missing_1",
    });
  });

  it("translator records assistantMessageId from the live stream", () => {
    const t = new EventTranslator();
    t.translate({
      type: "model.streaming",
      payload: { kind: "text_delta", delta: "live text", assistantMessageId: "msg_live_1" },
    });
    expect(t.deliveredMessageIds.has("msg_live_1")).toBe(true);
  });

  it("translator records live reasoning per-kind, not into the text set", () => {
    const t = new EventTranslator();
    t.translate({
      type: "model.streaming",
      payload: {
        kind: "reasoning_delta",
        delta: "live reasoning",
        assistantMessageId: "msg_live_1",
      },
    });
    expect(t.deliveredReasoningMessageIds.has("msg_live_1")).toBe(true);
    expect(t.deliveredMessageIds.has("msg_live_1")).toBe(false);
  });

  it("streamed-then-replayed messages are skipped, missing ones are kept", () => {
    // Baseline: a message the differ has seen is never re-emitted.
    const differ = new ProjectionDiffer();
    differ.markSeen([assistantMsg("msg_old", "previous turn")]);

    const events = differ.diff({
      projection: { status: "idle" },
      messages: [
        assistantMsg("msg_live_1", "streamed live"),
        assistantMsg("msg_missing_2", "produced while no listener attached"),
      ],
    });

    // Turn-loop side of the dedup (mirrors runEventTurn): skip deltas whose
    // message id was already delivered via the event stream, per content kind.
    const translator = new EventTranslator();
    translator.deliveredMessageIds.add("msg_live_1");
    const replayed = events.filter((e) => {
      if (e.kind !== "TextDelta" && e.kind !== "ReasoningDelta") return true;
      const delivered =
        e.kind === "TextDelta"
          ? translator.deliveredMessageIds
          : translator.deliveredReasoningMessageIds;
      return !(e.messageId && delivered.has(e.messageId));
    });
    const texts = replayed.filter((e) => e.kind === "TextDelta");
    expect(texts).toHaveLength(1);
    expect(texts[0]).toMatchObject({ kind: "TextDelta", messageId: "msg_missing_2" });
  });

  it("live-streamed text must not suppress the reasoning replay of the same message (GLM CoT)", () => {
    // GLM-style backends stream the answer's text_delta live (assistantMessageId
    // X) but deliver the CoT only via the completion snapshot as a reasoning
    // part of the SAME message X. The old shared deliveredMessageIds dedup
    // dropped that reasoning replay — thinking never reached the client.
    const differ = new ProjectionDiffer();
    const events = differ.diff({
      projection: { status: "idle" },
      messages: [assistantMsg("msg_x", "the answer", "the chain of thought")],
    });

    const translator = new EventTranslator();
    translator.translate({
      type: "model.streaming",
      payload: { kind: "text_delta", delta: "the an", assistantMessageId: "msg_x" },
    });

    const replayed = events.filter((e) => {
      if (e.kind !== "TextDelta" && e.kind !== "ReasoningDelta") return true;
      const delivered =
        e.kind === "TextDelta"
          ? translator.deliveredMessageIds
          : translator.deliveredReasoningMessageIds;
      return !(e.messageId && delivered.has(e.messageId));
    });

    const reasoning = replayed.find((e) => e.kind === "ReasoningDelta");
    expect(reasoning).toMatchObject({
      kind: "ReasoningDelta",
      text: "the chain of thought",
      messageId: "msg_x",
    });
    // And the already-streamed text must still be deduped.
    expect(replayed.find((e) => e.kind === "TextDelta")).toBeUndefined();
  });
});

describe("turn-completion replay: content-level belt under the id bridge (2026-11-12 duplicate bug)", () => {
  /**
   * Mirrors runEventTurn's completion-loop filter: id check against the
   * translator's delivered sets ∪ the differ's live-delivery ids, then the
   * content-level belt against the differ's live-delivered text.
   */
  function filterReplayed(
    events: ReturnType<ProjectionDiffer["diff"]>,
    translator: EventTranslator,
    differ: ProjectionDiffer,
  ) {
    return events.filter((e) => {
      if (e.kind !== "TextDelta" && e.kind !== "ReasoningDelta") return true;
      const delivered =
        e.kind === "TextDelta"
          ? translator.deliveredMessageIds
          : translator.deliveredReasoningMessageIds;
      if (e.messageId && delivered.has(e.messageId)) return false;
      const liveDelivered =
        e.kind === "TextDelta" && e.messageId ? differ.liveTextMessageIds.has(e.messageId) : false;
      if (liveDelivered) return false;
      const liveContent =
        e.kind === "TextDelta" ? differ.liveTextDelivered : differ.liveReasoningDelivered;
      return !isContentLiveDelivered(liveContent, e.text);
    });
  }

  function assistantMsg(id: string, text: string): ZcodeMessage {
    return { info: { id, role: "assistant" }, parts: [{ type: "text", text }] };
  }

  it("isContentLiveDelivered: containment, trimmed equality, empty never suppresses", () => {
    expect(isContentLiveDelivered("hello world", "hello world")).toBe(true);
    // Multi-message turns concatenate live text — each message is a substring.
    expect(isContentLiveDelivered("part one. part two.", "part two.")).toBe(true);
    // Journal may store edge whitespace the stream didn't.
    expect(isContentLiveDelivered("reply", "reply\n")).toBe(true);
    expect(isContentLiveDelivered("", "reply")).toBe(false);
    expect(isContentLiveDelivered("reply", "")).toBe(false);
    expect(isContentLiveDelivered("a different reply", "the reply")).toBe(false);
  });

  it("live stream without assistantMessageId must not be replayed as a second message", () => {
    // 3.18.0-era failure shape: the live deltas carried no id (or ids the
    // journal disagrees with), so the client rendered the full text once under
    // chunkMsgId (live) and once under the journal id (completion replay).
    const differ = new ProjectionDiffer();
    const translator = new EventTranslator();
    translator.translate({
      type: "model.streaming",
      payload: { kind: "text_delta", delta: "the whole reply" },
    });
    // Turn-loop side: note every dispatched live delta (mirrors runEventTurn).
    differ.noteLiveTextDelta("text", "the whole reply");

    const events = differ.diff({
      projection: { status: "idle" },
      messages: [assistantMsg("msg_journal_1", "the whole reply")],
    });
    const texts = filterReplayed(events, translator, differ).filter((e) => e.kind === "TextDelta");
    expect(texts).toHaveLength(0);
  });

  it("live assistantMessageId that differs from the journal id is content-suppressed", () => {
    const differ = new ProjectionDiffer();
    const translator = new EventTranslator();
    translator.translate({
      type: "model.streaming",
      payload: { kind: "text_delta", delta: "the whole reply", assistantMessageId: "msg_live_x" },
    });
    differ.noteLiveTextDelta("text", "the whole reply", "msg_live_x");

    const events = differ.diff({
      projection: { status: "idle" },
      messages: [assistantMsg("msg_journal_y", "the whole reply")],
    });
    const texts = filterReplayed(events, translator, differ).filter((e) => e.kind === "TextDelta");
    expect(texts).toHaveLength(0);
  });

  it("a message that never streamed live still replays (no listener was attached)", () => {
    const differ = new ProjectionDiffer();
    const translator = new EventTranslator();

    const events = differ.diff({
      projection: { status: "idle" },
      messages: [assistantMsg("msg_missing", "produced while no listener was attached")],
    });
    const texts = filterReplayed(events, translator, differ).filter((e) => e.kind === "TextDelta");
    expect(texts).toHaveLength(1);
    expect(texts[0]).toMatchObject({ messageId: "msg_missing" });
  });

  it("live-delivered text does not suppress a DIFFERENT message's replay", () => {
    const differ = new ProjectionDiffer();
    const translator = new EventTranslator();
    differ.noteLiveTextDelta("text", "first message streamed live");

    const events = differ.diff({
      projection: { status: "idle" },
      messages: [assistantMsg("msg_other", "an entirely different reply")],
    });
    const texts = filterReplayed(events, translator, differ).filter((e) => e.kind === "TextDelta");
    expect(texts).toHaveLength(1);
    expect(texts[0]).toMatchObject({ messageId: "msg_other" });
  });

  it("background-notification text registered on the differ is id-suppressed at completion", () => {
    // forwardText notes the backend id so the user turn's completion replay
    // (the notification turn's rows land after the turn's anchor, invisible to
    // the user translator's delivered sets) cannot re-forward them.
    const differ = new ProjectionDiffer();
    const translator = new EventTranslator();
    differ.noteLiveTextDelta("text", "task finished ok", "msg_bg_1");

    const events = differ.diff({
      projection: { status: "idle" },
      messages: [assistantMsg("msg_bg_1", "task finished ok")],
    });
    const texts = filterReplayed(events, translator, differ).filter((e) => e.kind === "TextDelta");
    expect(texts).toHaveLength(0);
  });

  it("resetTurn keeps the live-delivery window; resetLiveDelivery clears it", () => {
    const differ = new ProjectionDiffer();
    differ.noteLiveTextDelta("text", "old turn text", "msg_old");
    // resetTurn runs at every turn entry (getOrCreateDiffer / runEventTurn).
    // It must NOT clear the record: a cancelled predecessor's store row lands
    // only after its loop settled, so the next turn's completion diff can meet
    // that row unseen, and this record is the only dedup that identifies it.
    differ.resetTurn();
    expect(differ.liveTextDelivered).toBe("old turn text");
    expect(differ.liveTextMessageIds.has("msg_old")).toBe(true);

    differ.resetLiveDelivery();
    expect(differ.liveTextDelivered).toBe("");
    expect(differ.liveTextMessageIds.size).toBe(0);

    const events = differ.diff({
      projection: { status: "idle" },
      messages: [assistantMsg("msg_next", "old turn text")],
    });
    const texts = filterReplayed(events, new EventTranslator(), differ).filter(
      (e) => e.kind === "TextDelta",
    );
    expect(texts).toHaveLength(1);
  });

  it("a cancelled turn's late-persisted row is not replayed by the NEXT turn's diff", () => {
    // The queued-after-cancel shape (live 2026-12-11): the stopped turn
    // streamed its reply, the queued one ran behind it, and the stopped
    // turn's row reached the store only after its loop had settled — so no
    // completion diff ever marked it seen. The next window's entry clears the
    // per-turn flags (resetTurn), its diff finds the row unseen, and without
    // the surviving live record it would re-send the interrupted reply whole.
    const differ = new ProjectionDiffer();
    const translator = new EventTranslator();
    translator.translate({
      type: "model.streaming",
      payload: {
        kind: "text_delta",
        delta: "the interrupted reply",
        assistantMessageId: "msg_stopped",
      },
    });
    differ.noteLiveTextDelta("text", "the interrupted reply", "msg_stopped");

    // The queued turn is adopted: a new turn window starts (resetTurn), its
    // own reply streams live, and no baseline ever covered the stopped row.
    differ.resetTurn();
    translator.translate({
      type: "model.streaming",
      payload: { kind: "text_delta", delta: "the queued reply", assistantMessageId: "msg_queued" },
    });
    differ.noteLiveTextDelta("text", "the queued reply", "msg_queued");

    const events = differ.diff({
      projection: { status: "idle" },
      messages: [
        assistantMsg("msg_stopped", "the interrupted reply"),
        assistantMsg("msg_queued", "the queued reply"),
      ],
    });
    const texts = filterReplayed(events, translator, differ).filter((e) => e.kind === "TextDelta");
    expect(texts).toHaveLength(0);

    // The completion diff's markSeen + resetLiveDelivery then retires the
    // record — the rows are seen ids from here on.
    differ.markSeen([
      assistantMsg("msg_stopped", "the interrupted reply"),
      assistantMsg("msg_queued", "the queued reply"),
    ]);
    differ.resetLiveDelivery();
    expect(differ.liveTextDelivered).toBe("");
    expect(differ.liveTextMessageIds.size).toBe(0);
    expect(
      differ
        .diff({
          projection: { status: "idle" },
          messages: [assistantMsg("msg_stopped", "the interrupted reply")],
        })
        .filter((e) => e.kind === "TextDelta"),
    ).toHaveLength(0);
  });
});

describe("gate placement: residue must be dropped BEFORE translate", () => {
  it("prior turn's turn.completed must not flip sticky turnDone on this turn's translator", () => {
    // Regression: the gate used to run AFTER translate(), so a preempted
    // turn's residue turn.completed flipped the fresh translator's sticky
    // turnDone flag. This turn's own turn.started then passed the gate and
    // the very next turnDone check exited the loop immediately — the new
    // prompt returned "cancelled"/zero output at its own start event.
    const translator = new EventTranslator();
    const preempted = true;
    const events = [
      { type: "turn.completed", payload: { resultType: "cancelled" } }, // prior turn's residue
      { type: "turn.started" }, // this turn's own start
      { type: "model.streaming", payload: { kind: "text_delta", delta: "hi" } },
      { type: "turn.completed", payload: { resultType: "success" } }, // this turn's real end
    ];
    let exitResultType: string | null = null;
    let delivered = 0;
    for (const ev of events) {
      // Mirrors runEventTurn ordering: gate BEFORE translate, turnDone check
      // after dispatch.
      if (shouldDropEventForTurnAttribution(ev, translator.turnStarted, preempted)) continue;
      translator.translate(ev as never);
      delivered++;
      if (translator.turnDone) {
        exitResultType = translator.turnResultType;
        break;
      }
    }
    // Must terminate on ITS OWN success event (3 events translated), not on
    // the residue (which with the old ordering exited after 2 with
    // resultType="cancelled").
    expect(delivered).toBe(3);
    expect(exitResultType).toBe("success");
  });
});

describe("preemptInFlightTurn cancels ALL matching turns", () => {
  it("skips the stale entry and stops the live one too (not just the first match)", async () => {
    // Regression: breaking on the first pendingTurns match could hit an
    // already-cancelled-but-still-finalising turn and leave the LIVE turn
    // running — the new prompt then retried against a busy backend for 30s.
    const mkTurn = (cancelled: boolean, stopSent: boolean) => ({
      zcodeSid: "zs_1",
      cancelled,
      stopSent,
    });
    const pendingTurns = new Map<number, ReturnType<typeof mkTurn>>([
      [101, mkTurn(true, true)], // stale: cancelled by an earlier preempt, finalising
      [102, mkTurn(false, false)], // live: the one that MUST be stopped
    ]);
    const sends: Array<{ method: string; sid: string }> = [];
    const server = {
      pendingTurns,
      lastCancelledAt: new Map<string, number>(),
      // stopBackendTurn consults this (compaction kill guard) — mirror the shape.
      autoCompactInFlight: new Set<string>(),
      ensureBackend: () => ({
        send: (method: string, params: { sessionId: string }) =>
          sends.push({ method, sid: params.sessionId }),
      }),
    };
    const preempted = preemptInFlightTurn(server as never, "zs_1", 103);
    await flushAsync();
    expect(preempted).toBe(true);
    expect(pendingTurns.get(101)?.cancelled).toBe(true);
    expect(pendingTurns.get(102)?.cancelled).toBe(true);
    expect(pendingTurns.get(102)?.stopSent).toBe(true);
    // stopBackendTurn fires once (stopSent guard dedupes across both turns):
    // the session/stop formality plus the v4/command stop that actually kills
    // the generation (the backend ignores session/stop — verified 0.16.5).
    expect(sends.map((s) => s.method)).toEqual(["session/stop", "v4/command"]);
  });

  it("returns false when no other turn exists for the session", () => {
    const pendingTurns = new Map<
      number,
      { zcodeSid: string; cancelled: boolean; stopSent: boolean }
    >([[201, { zcodeSid: "zs_other", cancelled: false, stopSent: false }]]);
    const server = {
      pendingTurns,
      lastCancelledAt: new Map<string, number>(),
      autoCompactInFlight: new Set<string>(),
      ensureBackend: () => ({ send: () => {} }),
    };
    expect(preemptInFlightTurn(server as never, "zs_1", 202)).toBe(false);
    expect(pendingTurns.get(201)?.cancelled).toBe(false);
  });
});

describe("late-subscriber foreign stream (issue #393)", () => {
  it("drops model.streaming of a turn that predates this translator's subscription", () => {
    const t = new EventTranslator();
    // Our own turn starts (send accepted, turn.started observed).
    t.translate({ type: "turn.started", turnId: "t_user", payload: {} });
    // A background notification turn that was ALREADY in flight (its
    // turn.started predates this subscription, so skippingBackgroundTurn
    // never armed) keeps streaming — its text belongs to the session-scoped
    // background listener, not this turn. Forwarding it duplicated every
    // chunk interleaved (#393).
    const foreign = t.translate({
      type: "model.streaming",
      turnId: "t_notify",
      payload: { kind: "text_delta", delta: "duplicated text" },
    });
    expect(foreign.filter((e) => e.kind === "TextDelta")).toHaveLength(0);

    // Our own turn's stream still flows (same envelope turnId).
    const mine = t.translate({
      type: "model.streaming",
      turnId: "t_user",
      payload: { kind: "text_delta", delta: "real reply" },
    });
    expect(mine.filter((e) => e.kind === "TextDelta")).toHaveLength(1);

    // Legacy backends without an envelope turnId keep flowing.
    const legacy = t.translate({
      type: "model.streaming",
      payload: { kind: "text_delta", delta: "legacy" },
    });
    expect(legacy.filter((e) => e.kind === "TextDelta")).toHaveLength(1);
  });
});
