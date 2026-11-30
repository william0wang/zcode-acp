/**
 * Goal-loop driver (ADR-0022): the bridge-driven autonomous turn chain.
 *
 * Round shape: one ticket per `session/send` turn via the shared
 * {@link runOneTurn} machinery, a worker self-report VERDICT, and — only on a
 * claimed `met` — one verification turn that re-runs the acceptance criteria
 * (never trust the worker's report). Compaction runs at round boundaries
 * (handoff turn → session/compact → the next dispatch reads the handoff doc).
 *
 * User interaction: rounds register in `pendingTurns` with `goalLoop: true`
 * INSIDE withPreemptLock — `preemptInFlightTurn` skips them and the prompt
 * path parks the incoming prompt on the driver instead (merge at the next
 * boundary). ESC/cancel still cancels the in-flight round (pause follows).
 * While prompts are parked, a 60s keepalive keeps clients from hitting their
 * idle deadlines during the quiet judge/compaction windows.
 */

import type * as acp from "@agentclientprotocol/sdk/unstable";
import { readFileSync, unlinkSync } from "node:fs";

import { compact } from "../handlers/extensions.js";
import {
  isBackendLostRequestError,
  preemptInFlightTurn,
  reloadBackendSession,
  runOneTurn,
  withPreemptLock,
} from "../handlers/session.js";
import { emitSessionTurnState, sendTextChunk } from "../handlers/io.js";
import { messages } from "../i18n.js";
import { pushSettled, pushSourceLabel } from "../push/push.js";
import { queryQuota } from "../quota/index.js";
import {
  classifyQuotaExhaustion,
  type QuotaExhaustionInfo,
  quotaBackoffMs,
  quotaResetAtFromResult,
} from "../quota/resume.js";
import type { QuotaResult } from "../quota/types.js";
import type { PendingTurn, ZcodeAcpServer } from "../server.js";
import { log, warn } from "../utils.js";
import {
  autoCompactSuppressed,
  type CompactOutcome,
  compactVerdictText,
  judgeCompaction,
  waitForAutoCompactIdle,
} from "../config/auto-compact.js";
import {
  autoCompactThreshold,
  goalMaxTurns as settingsGoalMaxTurns,
  quotaAutoResumeEnabled,
} from "../config/settings.js";
import {
  clearGoalState,
  type GoalLoopState,
  handoffPath,
  readGoalState,
  verifyPath,
  writeGoalState,
} from "./state.js";
import {
  decomposePrompt,
  dispatchPrompt,
  handoffPrompt,
  parseTickets,
  parseVerifyFile,
  parseVerifyReply,
  parseVerdict,
  strictVerifyPrompt,
  verifyPrompt,
} from "./templates.js";

/** ENV: ZCODE_ACP_GOAL_MAX_TURNS — hard round budget before a pause. */
export function goalMaxTurns(): number {
  return settingsGoalMaxTurns();
}

/** Goal-loop compaction threshold: the shared threshold, else 80% of window. */
export function goalCompactThreshold(contextWindow: number): number {
  const raw = autoCompactThreshold();
  if (raw > 0) return raw;
  return Math.floor(contextWindow * 0.8);
}

/** Consecutive dispatch rounds with no tool activity before a stall pause. */
const STALL_ROUND_LIMIT = 3;
/** Keepalive cadence while a user prompt is parked (client deadlines ~300s). */
const KEEPALIVE_INTERVAL_MS = 60_000;
/** How long a start waits for in-flight editor turns before pre-empting them. */
const EDITOR_TURN_WAIT_MS = 10_000;

/** Clock slack added after a window reset before re-entering the rounds. */
const QUOTA_RESET_MARGIN_MS = 60_000;
/** First fallback delay when no reset moment is known (doubles per attempt, capped). */
const QUOTA_WAIT_BASE_MS = 5 * 60_000;
/** Max single sleep between pause/stop flag checks during a quota wait. */
const QUOTA_WAIT_CHUNK_MS = 30_000;

/** Internal test knobs (env-only, undocumented): shrink the quota wait in CI. */
function quotaResetMarginMs(): number {
  const n = Number(process.env.ZCODE_ACP_QUOTA_RESET_MARGIN_MS ?? "");
  return Number.isFinite(n) && n > 0 ? n : QUOTA_RESET_MARGIN_MS;
}
function quotaWaitChunkMs(): number {
  const n = Number(process.env.ZCODE_ACP_QUOTA_WAIT_CHUNK_MS ?? "");
  return Number.isFinite(n) && n > 0 ? n : QUOTA_WAIT_CHUNK_MS;
}

interface ParkedPrompt {
  id: number;
  text: string;
  resolve: (r: acp.PromptResponse) => void;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export class GoalLoopDriver {
  readonly zcodeSid: string;
  private readonly server: ZcodeAcpServer;
  private readonly acpSid: string;
  private state: GoalLoopState;
  private pauseFlag = false;
  private stopFlag = false;
  private parked: ParkedPrompt[] = [];
  private parkSeq = 0;
  /** Resolvers for prompt requests held open across the whole loop. */
  private holds: Array<(msg: string) => void> = [];
  private keepalive: ReturnType<typeof setInterval> | null = null;
  private runId = 0;
  /** Set when the last goal turn was cancelled by the sandbox allow-restart. */
  private lastSandboxRestart = false;
  /**
   * Consecutive backend-lost recoveries by run()'s catch (the per-turn
   * recovery inside runOneTurn already respawns twice before giving up —
   * this counter only bounds the loop-level last resort). Reset on any
   * round that completes without losing the backend.
   */
  private backendRecoveries = 0;
  private static readonly MAX_BACKEND_RECOVERIES = 3;
  /**
   * Quota wait-and-continue cycles (the usage cap exhausted — wait for its
   * reset, then re-enter the round machinery). A real reset is served each
   * time, so a handful of cycles covers a multi-window burn; past the cap the
   * loop pauses for a human instead of waiting forever.
   */
  private quotaRecoveries = 0;
  private static readonly MAX_QUOTA_RECOVERIES = 6;

  private constructor(
    server: ZcodeAcpServer,
    acpSid: string,
    zcodeSid: string,
    state: GoalLoopState,
  ) {
    this.server = server;
    this.acpSid = acpSid;
    this.zcodeSid = zcodeSid;
    this.state = state;
  }

  /** Live driver for a session, when a loop is running. */
  static live(server: ZcodeAcpServer, zcodeSid: string): GoalLoopDriver | undefined {
    // Optional chaining: unit-test servers predate the registry field.
    return server.goalLoops?.get(zcodeSid);
  }

  /**
   * Start (or resume) the loop for a session. Resuming adopts the persisted
   * state (round count, tickets, parked text); a fresh start decomposes the
   * objective into tickets first.
   */
  static start(
    server: ZcodeAcpServer,
    acpSid: string,
    zcodeSid: string,
    objective: string,
    opts: { resume?: boolean } = {},
  ): GoalLoopDriver {
    const existing = server.goalLoops.get(zcodeSid);
    if (existing && existing.state.status === "running") return existing;
    const prior = opts.resume ? readGoalState(server.projectCwd(), zcodeSid) : null;
    const state: GoalLoopState = prior ?? {
      objective,
      status: "running",
      rounds: 0,
      tickets: [],
      handoffFresh: false,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    state.status = "running";
    if (!opts.resume) state.objective = objective;
    const driver = new GoalLoopDriver(server, acpSid, zcodeSid, state);
    server.goalLoops.set(zcodeSid, driver);
    const myRun = ++driver.runId;
    void driver
      .run(myRun)
      .catch((e) =>
        warn(`goal-loop: driver crashed (${e instanceof Error ? e.message : String(e)})`),
      )
      .finally(() => {
        // A crashed run() may bypass endLoop — never leave a held prompt
        // request dangling.
        driver.settleHolds(messages().goalPaused("loop crashed"));
        // Identity check: a NEWER driver for this sid (pause → fresh start in
        // the endLoop announce window) must not be unregistered by this one.
        if (server.goalLoops.get(zcodeSid) === driver) server.goalLoops.delete(zcodeSid);
      });
    return driver;
  }

  /**
   * Hold an ACP prompt request open until the loop settles (completed,
   * paused, or stopped), resolving with a final status line. Unlike
   * parkPrompt, no text merges into rounds. Clients like Paseo only render
   * live session/update events while a prompt turn is active — a
   * fire-and-forget start made every round invisible to them.
   */
  holdRequest(): Promise<string> {
    return new Promise<string>((resolve) => {
      this.holds.push(resolve);
      this.armKeepalive();
    });
  }

  private settleHolds(msg: string): void {
    const resolvers = this.holds;
    this.holds = [];
    for (const resolve of resolvers) resolve(msg);
    if (this.parked.length === 0) this.disarmKeepalive();
  }

  /** Pause at the next round boundary (the in-flight round keeps running). */
  pause(): void {
    this.pauseFlag = true;
  }

  /**
   * External pause request — session/cancel during a quiet window with no
   * registered turn (e.g. compact()'s internal wait): same flag as pause(),
   * consumed at the next boundary.
   */
  requestPause(): void {
    this.pauseFlag = true;
  }

  /** Clear a pending pause/stop (/auto resume before the boundary takes it). */
  resume(): void {
    this.pauseFlag = false;
    this.stopFlag = false;
  }

  /** Stop at the next boundary and clear persisted state. */
  stop(): void {
    this.stopFlag = true;
  }

  /** One-line status for /auto status. */
  statusText(): string {
    const s = this.state;
    const current = s.tickets.find((t) => t.status === "in_progress" || t.status === "pending");
    const done = s.tickets.filter((t) => t.status === "done").length;
    return messages().goalStatus(
      s.status,
      s.rounds,
      goalMaxTurns(),
      done,
      s.tickets.length,
      current?.title,
    );
  }

  /**
   * Park an incoming user prompt (called by the prompt path when a goalLoop
   * turn is in flight). Resolves when the merged round completes — or
   * `cancelled` if the loop pauses/stops first (text preserved in state).
   */
  parkPrompt(text: string): Promise<acp.PromptResponse> {
    return new Promise<acp.PromptResponse>((resolve) => {
      this.parked.push({ id: ++this.parkSeq, text, resolve });
      this.armKeepalive();
    });
  }

  private armKeepalive(): void {
    if (this.keepalive) return;
    this.keepalive = setInterval(() => {
      if (this.parked.length === 0 && this.holds.length === 0) {
        this.disarmKeepalive();
        return;
      }
      void emitSessionTurnState(this.server, this.acpSid, true);
    }, KEEPALIVE_INTERVAL_MS);
  }

  private disarmKeepalive(): void {
    if (this.keepalive) clearInterval(this.keepalive);
    this.keepalive = null;
  }

  /**
   * Resolve parked prompts. Without a `snapshot`, everything currently parked
   * settles (pause/stop/end-of-loop paths). With one, ONLY the snapshot's
   * entries resolve — prompts parked DURING a round (the common steering
   * window) stay parked and their text merges into the NEXT round instead of
   * being silently resolved-and-dropped (ADR-0022 §3).
   */
  private settleParked(r: acp.PromptResponse, keepText: boolean, snapshot?: ParkedPrompt[]): void {
    const resolving = snapshot ?? [...this.parked];
    if (resolving.length === 0) {
      if (this.parked.length === 0 && this.holds.length === 0) this.disarmKeepalive();
      return;
    }
    const ids = new Set(resolving.map((p) => p.id));
    this.parked = this.parked.filter((p) => !ids.has(p.id));
    for (const p of resolving) p.resolve(r);
    if (keepText) {
      // Merge (not overwrite): text preserved across a resume may already be
      // on record when the loop pauses before this round's snapshot.
      this.state.parkedText =
        [this.state.parkedText, ...resolving.map((p) => p.text)].filter(Boolean).join("\n\n") ||
        undefined;
    }
    if (this.parked.length === 0) this.disarmKeepalive();
  }

  // ---------- round machinery ----------

  /** One goal-loop turn through the shared runOneTurn (goalLoop-marked). */
  private async runGoalTurn(prompt: string): Promise<acp.PromptResponse> {
    const server = this.server;
    const backend = await server.ensureBackend();
    const turn: PendingTurn = { zcodeSid: this.zcodeSid, cancelled: false, goalLoop: true };
    const requestId = `goal-${this.zcodeSid}-${this.state.rounds}-${Date.now()}`;
    // Rounds have no user to resend them: a detached compaction (armed by an
    // earlier editor turn, or a manual /compact) busy-REJECTS the send —
    // runOneTurn never queues behind a compaction. Wait it out BEFORE
    // registering/subscribing (a wait before the subscribe is residue-free),
    // and retry once the same way if a compaction still slipped in between
    // the wait and the send.
    for (let attempt = 0; ; attempt++) {
      await waitForAutoCompactIdle(server, this.zcodeSid);
      // The turn object is reused across attempts — clear the sticky reject
      // mark so each attempt is judged by its OWN send result.
      turn.compactRejected = false;
      await withPreemptLock(server, this.zcodeSid, async () => {
        server.pendingTurns.set(requestId, turn);
      });
      // Mirror runPrompt's round-start indicator: remote clients would flip
      // idle between rounds (runOneTurn's finally emits running:false per round).
      void emitSessionTurnState(server, this.acpSid, true);
      try {
        const result = await runOneTurn(server, {
          backend,
          cx: server.clients.broadcast(),
          acpSid: this.acpSid,
          zcodeSid: this.zcodeSid,
          requestId,
          turn,
          preempted: false,
          sendText: prompt,
          autoCompact: false,
        });
        if (!turn.compactRejected || turn.cancelled) return result;
        if (attempt >= 1) {
          // Both attempts compact-rejected — the round never ran. Returning
          // the reject response would let runRounds treat it as a COMPLETED
          // round (budget burn, stale-verdict parse, parked text settled as
          // end_turn) — the same hazard runOneTurn throws for at its own
          // retries-exhausted exit. Throw so run()'s crash path pauses the
          // loop cleanly with the parked text preserved.
          throw new Error("goal round rejected: auto-compact still running after retry");
        }
      } finally {
        // flushSandboxGrants marks goalLoop turns it cancels so the round
        // boundary can tell a backend restart apart from a user ESC.
        this.lastSandboxRestart = turn.sandboxRestart === true;
      }
      await this.announce(messages().autoCompactGoalWait);
      warn("goal-loop: round busy-rejected by a running compaction — retrying after it settles");
    }
  }

  /** Consume the sandbox-restart mark set by the last runGoalTurn. */
  private consumeSandboxRestart(): boolean {
    const r = this.lastSandboxRestart;
    this.lastSandboxRestart = false;
    return r;
  }

  /**
   * Wait out in-flight NON-goal turns for this session before the first
   * round: a send landing mid-generation is accepted as steer input and its
   * text silently dropped when the old turn finishes (see AGENTS.md) — the
   * decompose prompt would be injected into the foreign conversation and the
   * tickets parsed from its reply. Real agent turns run minutes, so on timeout
   * the wait PRE-EMPTS the editor turn with the same semantics a normal
   * prompt uses (cancel flag + stop pair via preemptInFlightTurn) — proceeding
   * would land the decompose send as steer input into the live conversation.
   * runOneTurn's drain gate, armed by the pre-empt's lastCancelledAt mark,
   * settles the backend before the decompose send.
   */
  private async waitForEditorTurnsIdle(myRun: number): Promise<void> {
    const deadline = Date.now() + EDITOR_TURN_WAIT_MS;
    while (Date.now() < deadline) {
      if (this.runId !== myRun) return;
      const busy = [...this.server.pendingTurns.values()].some(
        (t) => t.zcodeSid === this.zcodeSid && !t.goalLoop,
      );
      if (!busy) return;
      await sleep(250);
    }
    warn("goal-loop: a normal turn is still in flight after 10s — pre-empting it");
    preemptInFlightTurn(this.server, this.zcodeSid, "");
  }

  /**
   * Id of the newest stored message (null when the store is empty) — the
   * cursor the round's other reads scope themselves with. `limit: 1` makes
   * this a tail read: the full-history transfer it replaces existed only to
   * produce a count.
   */
  private async lastMessageId(): Promise<string | null> {
    const { fetchMessages, TURN_READ } = await import("../handlers/replay.js");
    const msgs = await fetchMessages(this.server, this.zcodeSid, { ...TURN_READ, limit: 1 });
    return msgs[msgs.length - 1]?.info?.id ?? null;
  }

  /**
   * Text of the last assistant reply appended after `afterId` (the whole
   * history when null — verdict and ticket parsing read the session's final
   * reply). A turn's reply is its newest message, so the cursor-less case
   * caps the read at a tail window instead of transferring everything.
   */
  private async lastAssistantText(afterId: string | null = null): Promise<string> {
    const { fetchMessages, TURN_READ, GOAL_TAIL_READ_LIMIT } =
      await import("../handlers/replay.js");
    const msgs = await fetchMessages(this.server, this.zcodeSid, {
      ...TURN_READ,
      afterMessageId: afterId,
      limit: afterId ? undefined : GOAL_TAIL_READ_LIMIT,
    });
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i]!;
      if (m.info.role !== "assistant") continue;
      const text = m.parts
        .filter((p): p is { type: "text"; text: string } => p.type === "text")
        .map((p) => p.text)
        .join("");
      if (text.trim()) return text;
    }
    return "";
  }

  /** Tool-part count among the messages appended after `afterId` (stall signal). */
  private async toolActivitySince(afterId: string | null): Promise<number> {
    const { fetchMessages, TURN_READ } = await import("../handlers/replay.js");
    const msgs = await fetchMessages(this.server, this.zcodeSid, {
      ...TURN_READ,
      afterMessageId: afterId,
    });
    let tools = 0;
    for (const m of msgs) {
      if (m.parts.some((p) => p.type === "tool")) tools++;
    }
    return tools;
  }

  private async contextUsed(): Promise<number> {
    // messageLimit: only the projection is read; the cap keeps the backend
    // from serializing the whole message array into every round's snapshot.
    const backend = await this.server.ensureBackend();
    const resp = await backend.request(
      this.server.nextId(),
      "session/read",
      { sessionId: this.zcodeSid, messageLimit: 1 },
      5000,
    );
    if (resp.error) return 0;
    return (
      ((resp.result ?? {}) as { projection?: { contextUsed?: number } }).projection?.contextUsed ??
      0
    );
  }

  private async announce(text: string): Promise<void> {
    await sendTextChunk(
      this.server.clients.broadcast(),
      this.acpSid,
      text,
      `goal-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    ).catch(() => undefined);
  }

  private persist(): void {
    writeGoalState(this.server.projectCwd(), this.zcodeSid, this.state);
  }

  private async endLoop(
    status: GoalLoopState["status"],
    reason: string,
    note?: string,
  ): Promise<void> {
    this.state.status = status;
    this.state.endedReason = reason;
    // Settle parked prompts BEFORE persisting: keepText stores their text in
    // the state that the persist below must include.
    this.settleParked({ stopReason: "cancelled" }, status.startsWith("paused"));
    this.settleHolds(note ?? messages().goalPaused(reason));
    this.persist();
    if (status === "stopped") clearGoalState(this.server.projectCwd(), this.zcodeSid);
    // Settled-event push (§5.2): loop stop points only, never per round —
    // a 40-round loop must not cost 40 notifications.
    pushSettled(this.server, {
      kind: "goal",
      label: pushSourceLabel(this.server, this.acpSid),
      title: `goal ${status}`,
      body: reason,
    });
    await this.announce(note ?? messages().goalPaused(reason));
    log(`goal-loop: ${this.zcodeSid.slice(0, 8)} → ${status} (${reason})`);
  }

  private async run(myRun: number): Promise<void> {
    // Any throw from the round machinery (runOneTurn permanent send errors,
    // auth/quota failures, a corrupt state read) must still settle parked
    // prompts, disarm the keepalive, and persist a paused status — the outer
    // .catch in start() only logs (ADR-0022 §4: unrecoverable errors end the
    // loop, they must not wedge the editor's prompt request forever).
    // Loop rather than recurse on backend-lost recovery: a re-thrown failure
    // from a recursive runRounds would escape this handler and reject run().
    for (;;) {
      try {
        await this.runRounds(myRun);
        return;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        // A lost backend is recoverable at the loop level too: respawn,
        // reload the session, and re-enter the round machinery instead of
        // pausing — an unattended auto run must survive backend process
        // churn (observed 2026-09-11: "database is not open" during the
        // agent's own shutdown hard-stopped a night-long run). Bounded so a
        // persistently broken spawn still ends in a pause.
        if (
          isBackendLostRequestError(e) &&
          this.runId === myRun &&
          this.backendRecoveries < GoalLoopDriver.MAX_BACKEND_RECOVERIES
        ) {
          this.backendRecoveries++;
          warn(
            `goal-loop: backend lost — respawning and resuming (${this.backendRecoveries}/${GoalLoopDriver.MAX_BACKEND_RECOVERIES}, ${msg})`,
          );
          try {
            await this.server.ensureBackend();
            await reloadBackendSession(this.server, this.acpSid, this.zcodeSid);
          } catch (e2) {
            warn(
              `goal-loop: backend recovery failed — pausing loop (${e2 instanceof Error ? e2.message : String(e2)})`,
            );
            if (this.runId !== myRun) return;
            try {
              await this.endLoop("paused-crash", msg);
            } catch (e3) {
              warn(
                `goal-loop: crash recovery failed (${e3 instanceof Error ? e3.message : String(e3)})`,
              );
            }
            return;
          }
          await this.announce(messages().goalBackendRecovered);
          continue;
        }
        // Quota exhaustion (5h/weekly cap): a deterministic stop that heals
        // on its own at the window reset. Nothing upstream schedules that
        // "after" — the bridge waits it out and re-enters the round
        // machinery, so an unattended /auto run survives the cap without a
        // human or the app being awake. Bounded per loop; the reset moment is
        // derived from the provider (<- Retry-After) or the quota card.
        const quota = classifyQuotaExhaustion(e);
        if (
          quota &&
          quotaAutoResumeEnabled() &&
          this.runId === myRun &&
          this.quotaRecoveries < GoalLoopDriver.MAX_QUOTA_RECOVERIES
        ) {
          const outcome = await this.waitOutQuota(myRun, quota);
          if (outcome !== "continue") return;
          this.quotaRecoveries++;
          continue;
        }
        warn(`goal-loop: round machinery failed — pausing loop (${msg})`);
        if (this.runId !== myRun) return;
        try {
          await this.endLoop("paused-crash", msg);
        } catch (e2) {
          warn(
            `goal-loop: crash recovery failed (${e2 instanceof Error ? e2.message : String(e2)})`,
          );
        }
        return;
      }
    }
  }

  /**
   * Wait out a quota exhaustion, then let run() re-enter the round machinery.
   * The reset moment comes from the provider (`resetAt` ← Retry-After) or from
   * a fresh quota card; with neither, an exponential backoff ladder retries
   * anyway (a window can reset without the card reporting a future timestamp).
   * Sleeps in chunks so pause/stop flags — ESC, /auto pause, /auto stop —
   * take effect within seconds. Returns "continue" to proceed or "stop" when
   * the loop already ended.
   */
  private async waitOutQuota(
    myRun: number,
    info: QuotaExhaustionInfo,
  ): Promise<"continue" | "stop"> {
    if (this.runId !== myRun) return "stop";
    if (this.stopFlag) {
      await this.endLoop("stopped", "/auto stop", messages().goalStopped);
      return "stop";
    }
    if (this.pauseFlag) {
      await this.endLoop("paused", "cancelled at quota wait");
      return "stop";
    }
    let resumeAt = info.resetAt;
    if (resumeAt === undefined) {
      const quota = await queryQuota().catch((): QuotaResult => ({ kind: "unavailable" }));
      resumeAt = quotaResetAtFromResult(quota);
    }
    // Fallback ladder escalates across quota cycles (each failure re-enters
    // here), so repeated unknown-reset retries stretch instead of hammering.
    const waitMs =
      resumeAt !== undefined
        ? Math.max(0, resumeAt - Date.now()) + quotaResetMarginMs()
        : quotaBackoffMs(this.quotaRecoveries + 1, QUOTA_WAIT_BASE_MS);
    const until = resumeAt !== undefined ? new Date(resumeAt).toISOString() : undefined;
    await this.announce(messages().goalQuotaWait(until));
    warn(
      `goal-loop: quota exhausted${info.providerCode ? ` [${info.providerCode}]` : ""} — ` +
        `waiting ${Math.round(waitMs / 60_000)}min for the reset, then continuing`,
    );
    // Chunked sleep: flags stay responsive through a day-long wait.
    const target = Date.now() + waitMs;
    while (Date.now() < target) {
      if (this.runId !== myRun || this.stopFlag || this.pauseFlag) break;
      await sleep(Math.min(quotaWaitChunkMs(), target - Date.now()));
    }
    if (this.runId !== myRun) return "stop";
    if (this.stopFlag) {
      await this.endLoop("stopped", "/auto stop", messages().goalStopped);
      return "stop";
    }
    if (this.pauseFlag) {
      await this.endLoop("paused", "cancelled at quota wait");
      return "stop";
    }
    // Window boundary reached (or backoff elapsed). The re-entry may still
    // hit the tail of the cap: that failure classifies the same way and lands
    // back here with a longer wait / a fresh reset moment.
    await this.announce(messages().goalQuotaResumed);
    return "continue";
  }

  private async runRounds(myRun: number): Promise<void> {
    const alive = (): boolean => this.runId === myRun && !this.server.backend?.isDead;

    await this.waitForEditorTurnsIdle(myRun);
    if (this.runId !== myRun) return;

    // Round 0 (uncounted): decompose the objective into tickets — unless
    // resuming with a ticket list already on record.
    if (this.state.tickets.length === 0) {
      await this.announce(messages().goalStarted(this.state.objective));
      const res = await this.runGoalTurn(decomposePrompt(this.state.objective));
      if (this.runId !== myRun) return;
      if (res.stopReason === "cancelled") {
        if (this.consumeSandboxRestart()) return this.runRounds(myRun);
        return void (await this.endLoop("paused", "cancelled"));
      }
      const parsed = parseTickets(await this.lastAssistantText());
      this.state.tickets = (
        parsed ?? [{ title: this.state.objective, acceptance: this.state.objective }]
      ).map((t, i) => ({
        id: `t${i + 1}`,
        title: t.title,
        acceptance: t.acceptance,
        status: "pending" as const,
      }));
      this.persist();
    } else {
      await this.announce(messages().goalResumed(this.state.rounds));
    }

    let stallCount = 0;
    while (alive()) {
      if (this.stopFlag)
        return void (await this.endLoop("stopped", "/auto stop", messages().goalStopped));
      if (this.pauseFlag) return void (await this.endLoop("paused", "/auto pause"));

      const ticket = this.state.tickets.find(
        (t) => t.status === "pending" || t.status === "in_progress",
      );
      if (!ticket)
        return void (await this.endLoop(
          "complete",
          "all tickets done",
          messages().goalComplete(this.state.rounds),
        ));
      ticket.status = "in_progress";

      if (this.state.rounds >= goalMaxTurns()) {
        return void (await this.endLoop("paused-budget", `round budget ${goalMaxTurns()}`));
      }

      // Merge parked user text (plus any preserved across a resume) into this
      // round; ONLY the prompts parked before dispatch settle with it — text
      // parked DURING the round merges into the next one instead.
      const roundParked = [...this.parked];
      const userText =
        [this.state.parkedText, ...roundParked.map((p) => p.text)].filter(Boolean).join("\n\n") ||
        undefined;
      this.state.parkedText = undefined;

      const before = await this.lastMessageId();
      const result = await this.runGoalTurn(
        dispatchPrompt({
          objective: this.state.objective,
          ticket,
          ticketIndex: this.state.tickets.indexOf(ticket) + 1,
          ticketCount: this.state.tickets.length,
          handoffFile: this.state.handoffFresh
            ? handoffPath(this.server.projectCwd(), this.zcodeSid)
            : undefined,
          userText,
        }),
      );
      if (this.runId !== myRun) return;

      if (result.stopReason === "cancelled") {
        ticket.status = "pending";
        if (this.consumeSandboxRestart()) {
          // Sandbox allow-restart killed the backend mid-round: re-dispatch
          // the same ticket on the respawned backend (ensureBackend inside
          // runGoalTurn), don't pause — the user answered "allow" to keep
          // the loop going.
          await this.announce(messages().sandboxResumedStatus);
          continue;
        }
        // ESC / external cancel: the round was cut short — pause, keep text.
        return void (await this.endLoop("paused", "cancelled"));
      }
      this.state.rounds++;
      // A round completed against a live backend — the lost-backend streak
      // (if any) is broken, so the loop-level recovery budget resets.
      this.backendRecoveries = 0;

      // Stall detection: rounds with zero tool activity accumulate to a pause.
      const tools = await this.toolActivitySince(before);
      stallCount = tools > 0 ? 0 : stallCount + 1;

      const verdict = parseVerdict(await this.lastAssistantText());
      if (verdict?.kind === "impossible") {
        return void (await this.endLoop(
          "impossible",
          verdict.why ?? "reported impossible",
          messages().goalImpossible(verdict.why ?? ""),
        ));
      }

      if (verdict?.kind === "met") {
        // Verification turn (uncounted): re-run the acceptance criteria. The
        // verdict arrives as a model-WRITTEN file in a fixed format; the prose
        // reply is only a fallback (parsing prose looped forever on real
        // backends — observed 2026-09, 11 rounds of re-doing finished work).
        const vPath = verifyPath(this.server.projectCwd(), this.zcodeSid);
        const readVerify = (): { pass: boolean; reason?: string } | null => {
          try {
            return parseVerifyFile(readFileSync(vPath, "utf8"));
          } catch {
            return null;
          }
        };
        // Stale verdict from an earlier round must not be read as this one's.
        try {
          unlinkSync(vPath);
        } catch {
          /* absent — fine */
        }
        // Prose fallback reads ONLY messages appended by the verify turn: a
        // walk-back into the dispatch reply would let the worker's own "made
        // the tests pass" verify its own work.
        const vBefore = await this.lastMessageId();
        const vRes = await this.runGoalTurn(verifyPrompt(ticket, vPath));
        if (this.runId !== myRun) return;
        if (vRes.stopReason === "cancelled") {
          if (this.consumeSandboxRestart()) {
            await this.announce(messages().sandboxResumedStatus);
            this.persist();
            continue;
          }
          return void (await this.endLoop("paused", "cancelled"));
        }
        let v = readVerify() ?? parseVerifyReply(await this.lastAssistantText(vBefore));
        if (!v) {
          const rRes = await this.runGoalTurn(strictVerifyPrompt(ticket, vPath));
          if (this.runId !== myRun) return;
          if (rRes.stopReason === "cancelled") {
            if (this.consumeSandboxRestart()) {
              await this.announce(messages().sandboxResumedStatus);
              this.persist();
              continue;
            }
            return void (await this.endLoop("paused", "cancelled"));
          }
          v = readVerify() ?? parseVerifyReply(await this.lastAssistantText(vBefore));
        }
        if (!v) {
          // Still unreadable: pause for the user instead of looping or
          // blindly trusting the worker's claim.
          ticket.status = "pending";
          this.persist();
          return void (await this.endLoop(
            "paused",
            "verification unreadable",
            messages().goalVerifyUnreadable(ticket.title),
          ));
        }
        if (v.pass) {
          ticket.status = "done";
          ticket.feedback = undefined;
        } else {
          ticket.feedback = v.reason ?? messages().goalVerifyUnparsed;
          await this.announce(messages().goalVerifyFailed(ticket.title, ticket.feedback));
        }
      }

      this.persist();
      // Parked prompts merged into this round settle with it; ones parked
      // DURING the round stay for the next merge.
      this.settleParked({ stopReason: "end_turn" }, false, roundParked);

      if (stallCount >= STALL_ROUND_LIMIT) {
        return void (await this.endLoop(
          "paused-stall",
          "no tool activity",
          messages().goalStallPaused,
        ));
      }

      // Compaction at the round boundary (ADR-0022 §2).
      const { currentModelCached } = await import("../config/model-cache.js");
      const { modelContextWindow, parseModelValue } = await import("../config/options.js");
      const cur = parseModelValue(await currentModelCached(this.server, this.zcodeSid));
      const window =
        modelContextWindow(cur?.providerId ?? "", cur?.modelId ?? "") ||
        (await this.contextWindowFromRead());
      const used = await this.contextUsed();
      const threshold = goalCompactThreshold(window);
      // The same re-arm guard as the post-turn path: a compaction that cannot
      // get under the line would otherwise cost a handoff turn plus a
      // compaction at EVERY round boundary.
      if (window > 0 && used >= threshold) {
        if (autoCompactSuppressed(this.server, this.zcodeSid, used, threshold)) {
          log(
            "goal-loop: usage is within half a threshold of the last compaction's reading — skipping",
          );
        } else {
          const handoffCancelled = await this.compactBoundary(threshold);
          if (this.runId !== myRun) return;
          // ESC during the handoff turn pauses like any other round (a restart
          // cancel just skips this boundary's compaction).
          if (handoffCancelled && !this.consumeSandboxRestart()) {
            return void (await this.endLoop("paused", "cancelled"));
          }
        }
      }

      await this.announce(
        messages().goalReport(
          this.state.rounds,
          goalMaxTurns(),
          ticket.title,
          ticket.status === "done",
        ),
      );
    }
  }

  private async contextWindowFromRead(): Promise<number> {
    // messageLimit: only the projection is read (see contextUsed).
    const backend = await this.server.ensureBackend();
    const resp = await backend.request(
      this.server.nextId(),
      "session/read",
      { sessionId: this.zcodeSid, messageLimit: 1 },
      5000,
    );
    if (resp.error) return 0;
    return (
      ((resp.result ?? {}) as { projection?: { contextWindow?: number } }).projection
        ?.contextWindow ?? 0
    );
  }

  /**
   * Handoff turn → session/compact → mark handoffFresh for the next round.
   * `threshold` is the line this boundary fired on — it decides whether the
   * compaction's landing occupancy still counts as too high. Returns true
   * when the handoff turn was cancelled (ESC / restart).
   */
  private async compactBoundary(threshold: number): Promise<boolean> {
    const hPath = handoffPath(this.server.projectCwd(), this.zcodeSid);
    const used = await this.contextUsed();
    await this.announce(messages().autoCompactStart(used.toLocaleString(), "goal loop"));
    try {
      const hRes = await this.runGoalTurn(
        handoffPrompt({ objective: this.state.objective, handoffFile: hPath }),
      );
      if (hRes.stopReason === "cancelled") return true;
      // compact() waits out its internal turn itself; state rides along. Its
      // waitForTurnIdle window (up to 300s) runs with no pendingTurns entry,
      // so ESC there cannot flag a turn — cancel() parks the pause on the
      // driver instead (requestPause), consumed at the next round boundary.
      // Its outcome markers pick the announcement: the RPC ack alone reads
      // "accepted" for a failed or ineffective compaction too.
      const result = (await compact(
        this.server,
        { sessionId: this.acpSid },
        this.server.clients.broadcast(),
        { threshold },
      )) as CompactOutcome;
      // The handoff file exists either way — reading it back next round costs
      // one Read and loses nothing.
      this.state.handoffFresh = true;
      this.persist();
      await this.announce(compactVerdictText(messages(), judgeCompaction(result), threshold));
      return false;
    } catch (e) {
      warn(
        `goal-loop: compaction failed (${e instanceof Error ? e.message : String(e)}) — continuing without`,
      );
      await this.announce(messages().autoCompactFailed(e instanceof Error ? e.message : String(e)));
      return false;
    }
  }
}
