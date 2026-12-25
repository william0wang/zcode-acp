/**
 * Session-scoped background-task listener.
 *
 * Background sub-agents (the Agent/Task tool launched with `run_in_background:
 * true`) keep producing events AFTER `session/prompt` has returned: their
 * internal tool calls stream as `tool.updated`, and when they finish the
 * backend auto-triggers a notification turn (`turn.started` with
 * `inputSource:"background_task"`) whose `text_delta` carries the result.
 *
 * The per-prompt turn loop (`runEventTurn`) exits at `turn.completed` and
 * unregisters its listener, so without this module ALL of those post-turn
 * events are silently dropped — the user sees "background task launched" and
 * then nothing.
 *
 * This listener is registered once per session (lives across prompts) and
 * forwards a curated subset to the ACP client as out-of-band `session/update`
 * notifications:
 *
 *   - `session.updated` carrying `taskId`  → background task status change.
 *     First sighting emits a fresh `tool_call` card (`[background] …`);
 *     subsequent sightings emit `tool_call_update` with the new status.
 *   - `turn.started` with `inputSource:"background_task"` → marks the start
 *     of a notification turn; its `model.streaming text_delta` is forwarded
 *     as `agent_message_chunk` so the user sees the background result.
 *
 * It is ALSO the running-state authority for turns this bridge did not drive
 * (`server.foreignActiveTurns`): the turn loop only exists while a
 * bridge-initiated prompt is registered, so a background-subagent wake, a
 * `subagent_message` turn or a control-only turn would otherwise stream
 * messages into a session every consumer reports as idle. Upstream keys its
 * own running indicators off `turn.started` / `turn.terminal` facts
 * regardless of origin (taskActivityTracker), so the listener mirrors that:
 * foreign `turn.started` → `$/zcode/turnState running:true` broadcast +
 * `/status` running + `replayMeta.turnActive`; the terminal clears it.
 *
 * Everything else is ignored — the turn loop handles normal turns and normal
 * tool calls. Per the design decision, background agents' INTERNAL tool calls
 * are NOT expanded here (only the task-level card + the final result message).
 *
 * All work is best-effort: failures are logged via `warn()` and never thrown
 * into the event loop (would crash the bridge, per AGENTS.md).
 */

import { randomUUID } from "node:crypto";
import { closeSync, fstatSync, openSync, readSync } from "node:fs";

import type * as acp from "@agentclientprotocol/sdk/unstable";

import type { EventListener } from "../backend/client.js";
import type { ZcodeEvent } from "../backend/types.js";
import { messages } from "../i18n.js";
import { log, warn } from "../utils.js";
import type { ZcodeAcpServer } from "../server.js";
import { armWorkflowRunPoller, stopWorkflowRunPoller } from "../workflow/poller.js";
import { pushSettled, pushSourceLabel } from "../push/push.js";
import { echoSteeredInputs, emitSessionTurnState } from "./io.js";
import { dispatchEvent } from "./dispatch.js";
import { noteUnclaimedTerminal } from "./token-usage.js";
import { isAdoptableTurnStarted, isCompactionTurnStarted, runOrphanTurn } from "../v2/orphan.js";
import {
  flushV2OutputFile,
  noteV2OutputFile,
  noteV2TaskRegistered,
  noteV2TaskTerminal,
  noteV2TerminalOutput,
  streamedFromOutputFile,
  v2TaskOutcome,
} from "../v2/background.js";

/** Shape of a `session.updated` payload that reports a background task state. */
interface TaskStatusPayload {
  taskId: string;
  toolCallId?: string;
  toolName?: string;
  taskKind?: string;
  status?: string;
  description?: string;
  cancellable?: boolean;
  outputPath?: string;
  stdoutTail?: string;
  stderrTail?: string;
  outputTail?: string;
  terminalId?: string;
  pid?: number;
  startedAt?: string;
  completedAt?: string;
  childSessionId?: string;
  /** `SubagentSpawned` of a background agent: `background` on every one, `resumed` on a run SendMessage resumed. */
  background?: boolean;
  resumed?: boolean;
  /** A subagent parked (its round ended, background work of its own still running). */
  parked?: boolean;
}

/** Tracked background task → the ACP tool_call_id we address its updates with. */
interface TrackedTask {
  /**
   * ACP tool_call_id for this task's card. For background Bash we reuse the
   * original launch card's id (from `session.updated.toolCallId`), so the
   * lifecycle attaches to the existing terminal card instead of spawning a
   * second `[background]` card. For sub-agents (no resolvable launch card) we
   * mint a fresh `bg_<uuid>` id.
   */
  acpCallId: string;
  /** Description shown in the card title (from the launch `session.updated`). */
  description: string;
  /** Last status we advertised to the client (to skip no-op updates). */
  lastStatus: string;
  /** Backend tool name from the status payload ("Agent"/"Bash"/…), for the
   * card's `_meta.backgroundTask.toolName` classifier field. */
  toolName?: string;
  /** Backend start timestamp (verbatim); surfaced via _zcode/pendingBackgroundWork. */
  startedAt?: string;
  /**
   * The RAW upstream status spelling of the last `session.updated` sighting
   * ("" until one arrives). `lastStatus` stores the ACP display mapping, so
   * liveness decisions must NOT read it back through `v2TaskOutcome` (an ACP
   * "in_progress" would map to failed — upstream's rule is terminal-by-default
   * over its OWN vocabulary). Kept beside `lastStatus` so the outstanding
   * filters, `toAcpStatus` and the V2 settle all judge liveness from the same
   * shared rule instead of drifting copies.
   */
  rawStatus: string;
  /** messageId for the background-result message stream (allocated lazily). */
  messageId?: string;
  /**
   * The originating tool call id when this task reuses a launch card (background
   * Bash). Undefined for sub-agent tasks that mint their own `bg_*` card.
   */
  sourceToolCallId?: string;
  /**
   * Backend task kind as last seen on a `session.updated` for this task
   * (`taskKind`), verbatim: "subagent" (Agent/Task runs — the held-prompt
   * chain waits on these), "workflow", "bash", … Undefined until a sighting
   * carries it: a subagent's SPAWN event names no kind (only the task event
   * that follows it does), so a task tracked from its spawn event starts out
   * kindless and is classified through `isSubagentTask` meanwhile.
   */
  taskKind?: string;
  /**
   * The child session a subagent runs in, as last named on a sighting. The
   * spawn event is the one carrier that reaches the wire before any taskKind
   * does (the child is ready before the Agent call returns).
   */
  childSessionId?: string;
  /**
   * True when acpCallId === sourceToolCallId (background Bash reusing the
   * launch terminal card). Drives the terminal_exit + terminalSentData cleanup
   * on completion so Zed's terminal UI closes cleanly.
   */
  reusesLaunchCard: boolean;
  /**
   * Workflow-run task (taskKind "workflow") folded into the visible
   * CreateWorkflow tool card (acpCallId = that card's id). The entry exists
   * ONLY to make the fold decision sticky — no [background] card was minted
   * and no status updates are forwarded (the tool card's own events own its
   * lifecycle); the run poller addresses progress to acpCallId.
   */
  foldedIntoToolCard?: boolean;
  /** Terminal-status offline push already sent (§5.3 dedup). */
  terminalPushed?: boolean;
  /**
   * Cumulative output snapshot this listener has already streamed via
   * terminal_output for a reused launch card. Tracked SEPARATELY from
   * `server.terminalSentData` (which holds the launch acknowledgement text
   * written by the dispatcher) because the launch text and the real command
   * output are unrelated streams — they're not prefix-related, so diffing
   * against the launch text would drop or duplicate the real output. Only
   * `outputTail`/`stdoutTail` from `session.updated` events feeds this.
   */
  streamedOutput?: string;
}

/**
 * Map a zcode background task status string to an ACP ToolCallStatus.
 *
 * Terminal-by-default, mirroring upstream's own rule (`v2TaskOutcome`,
 * src/v2/background.ts): anything not KNOWN to mean live is terminal —
 * `timed_out`/`spawn_error`/`lost`/`stopped`/`killed` must not leave a card
 * spinning forever the way the old closed-set mapping did.
 */
function toAcpStatus(status: string | undefined): "in_progress" | "completed" | "failed" {
  if (v2TaskOutcome(status) === undefined) return "in_progress"; // running / pending / no status yet
  if (status === "completed") return "completed";
  return "failed";
}

/** Build the card title for a background task. */
function cardTitle(description: string | undefined): string {
  return messages().backgroundTaskTitle((description ?? "").trim());
}

/**
 * True when a tracked task is a subagent run (the kind the held-prompt chain
 * waits on). Read on every check, never frozen at first sight: on 4.0 the
 * first event for a subagent is its SPAWN (`SubagentSpawned`, a generic
 * `session.updated` carrying `childSessionId` and NO `taskKind` — the child
 * is ready before the Agent call returns), and `taskKind: "subagent"` only
 * rides the task event that follows. The V2 face classifies the same way
 * (`kindOf`, v2/background.ts); a taskKind that IS present always wins.
 */
function isSubagentTask(task: TrackedTask): boolean {
  return task.taskKind === "subagent" || (!task.taskKind && !!task.childSessionId);
}

/** Char cap for a card's terminal `resultText`. */
const RESULT_TEXT_MAX_CHARS = 4096;
/** Char cap for the `_meta.backgroundTask.description` echoed on each update. */
const META_DESCRIPTION_MAX_CHARS = 1000;
/**
 * Bytes in one resultText file read from OFFSET 0: output.txt holds only the
 * run's final message (writeCompletedAgentArtifacts joins the text blocks and
 * overwrites on a resumed run), so the HEAD is the content and a 16 KiB bound
 * covers any 4096-char resultText many times over - no tail window, no
 * mid-character start, no U+FFFD seam.
 */
const RESULT_TEXT_FILE_MAX_BYTES = 16 * 1024;

/**
 * Bound a text to `maxChars` keeping the head, WITHOUT splitting a UTF-16
 * surrogate pair: a cut landing between a high and a low surrogate would put
 * a lone surrogate escape on the wire, which strict JSON parsers (the product
 * clients are Rust/serde_json) reject.
 */
function clampText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let cut = text.slice(0, maxChars);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1); // lone high surrogate
  return `${cut}…`;
}

/** Bound a result text; keeps the head (the outcome is stated first). */
function clampResultText(text: string): string {
  return clampText(text, RESULT_TEXT_MAX_CHARS);
}

/**
 * The agent's actual result, read from the output file its terminal event
 * names (`outputPath`; upstream writes the run's final output there —
 * writeCompletedAgentArtifacts). The notification turn's text is the PARENT
 * model's commentary ABOUT the result, not the result. Best-effort: a file
 * that cannot be read enriches nothing (the terminal status already
 * shipped). Read from offset 0, bounded (see RESULT_TEXT_FILE_MAX_BYTES) —
 * the file's head is at a character boundary by construction, so no UTF-8
 * seam can put a U+FFFD at the head, and the head-kept clamp (4096 chars)
 * keeps the same stretch either way. NOTE for hosts: a terminal but
 * CANCELLED-family task also has a file — upstream writes the stopped-state
 * message there (writeStoppedAgentArtifacts) — so "finished" keys off the
 * STATUS, never off the presence of a resultText.
 */
function readTaskResultText(path: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const size = fstatSync(fd).size;
    const length = Math.min(size, RESULT_TEXT_FILE_MAX_BYTES);
    if (length === 0) return undefined;
    const buffer = Buffer.allocUnsafe(length);
    let read = 0;
    while (read < length) {
      const bytesRead = readSync(fd, buffer, read, length - read, read);
      if (bytesRead === 0) break;
      read += bytesRead;
    }
    const text = buffer.subarray(0, read).toString("utf8").trim();
    return text || undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * The `_meta.backgroundTask` object this listener advertises for a task's
 * card. Classifier fields (`toolName`, `description`) ride EVERY update — a
 * tool_call_update's `_meta` is read whole, not merged, so any single update
 * must carry them for a host-side classifier (t3code extractSubagentUpdate).
 * The description echo is bounded: a subagent's prompt can be multi-KB and
 * would otherwise ride every status event verbatim.
 */
function backgroundTaskMeta(
  taskId: string,
  task: TrackedTask,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    backgroundTask: {
      taskId,
      ...(task.toolName ? { toolName: task.toolName } : {}),
      ...(task.description
        ? { description: clampText(task.description, META_DESCRIPTION_MAX_CHARS) }
        : {}),
      ...extra,
    },
  };
}

/**
 * How long a rewind claim stays claimable. The replacement turn follows its
 * admission within seconds (upstream command FIFO); anything starting later
 * is an unrelated foreign turn and must not be misclaimed.
 */
const REWIND_CLAIM_TTL_MS = 90_000;

/** Ownership-token sequence for the single rewind-claim slot (per process). */
let rewindClaimTokenSeq = 0;

/** Ceiling of the forwarded-delta ledger (see `forwardedDelta`). */
const FORWARDED_DELTA_LEDGER_MAX = 20_000;

export class BackgroundTaskListener implements EventListener {
  private readonly server: ZcodeAcpServer;
  readonly zcodeSid: string;
  /** taskId → tracked state. */
  private readonly tasks = new Map<string, TrackedTask>();
  /**
   * The turnId of the currently-active background notification turn, if any.
   * While set, that turn's `model.streaming text_delta` events are forwarded
   * to the client as `agent_message_chunk`.
   */
  private activeNotifyTurnId: string | null = null;
  /**
   * The turnId that opened the notification busy window
   * (`server.notifyTurnActiveSince`). Tracked SEPARATELY from
   * `activeNotifyTurnId` because the two arms split (held prompt turn): the
   * window is published on EVERY notification turn (the prompt path's send
   * busy budget, the load/resume wait and steering liveness depend on it),
   * while the text-forwarding arm (`activeNotifyTurnId`) is suppressed when a
   * held prompt turn owns the session — the loop dispatches that turn itself.
   * The window's turn terminal settles it even when forwarding never armed.
   */
  private windowTurnId: string | null = null;
  /**
   * Identity (`turnId#seq`) of the text deltas the forwarding path delivered,
   * oldest first, for the turn loops' de-dup (see {@link forwardedDelta}). The
   * arm clears at the turn's terminal, but a loop stalled in a completion diff
   * can still be draining that turn's buffered events after later turns armed,
   * so entries outlive their arm: the oldest roll off at the ceiling, and all
   * of them go when a turn arms with no loop registered.
   */
  private readonly forwardedDeltas = new Set<string>();
  /**
   * Rewind claim (rewind.ts): a bridge-sent v4 editUserQuery/retryTurn admits
   * its replacement turn through the command channel — no turn loop ever owns
   * it, so without a claim its text would be silently dropped. Non-null while
   * a rewind command is in flight or admitted-but-not-yet-started; the first
   * non-background `turn.started` after it claims the notification-turn
   * forwarding path. Timestamp (not boolean) so the TTL backstop can expire a
   * claim whose turn never started (queue-admission edge).
   */
  private rewindClaimAt: number | null = null;
  private rewindClaimToken: number | null = null;
  private rewindClaimTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(server: ZcodeAcpServer, zcodeSid: string) {
    this.server = server;
    this.zcodeSid = zcodeSid;
  }

  /**
   * Pre-claim the replacement turn of a rewind command (called by rewind.ts
   * BEFORE the v4 command is sent, so a turn starting while the ack is still
   * settling is caught too). The claim arms the notification-turn forwarding
   * path — the busy window is held by `notifyTurnActiveSince` + foreign-turn
   * tracking, and settles at the turn's terminal. Returns an ownership
   * token: the claim is single-slot, and a concurrent rewind's claim
   * supersedes an earlier one — `releaseRewindClaim(token)` is a no-op when
   * the slot belongs to a newer claim, so a FAILED concurrent call cannot
   * drop the claim of the one still in flight.
   */
  claimRewindTurn(): number {
    const token = ++rewindClaimTokenSeq;
    this.rewindClaimAt = Date.now();
    this.rewindClaimToken = token;
    if (this.rewindClaimTimer) clearTimeout(this.rewindClaimTimer);
    // Backstop: an accepted rewind whose replacement turn never starts (queue
    // admission edge) would otherwise leave the busy window open forever —
    // the handler deliberately does not settle the accepted path.
    this.rewindClaimTimer = setTimeout(() => {
      this.rewindClaimTimer = null;
      if (this.rewindClaimAt === null) return;
      this.rewindClaimAt = null;
      this.rewindClaimToken = null;
      warn(`  [bg] rewind claim expired without a turn — settling busy state`);
      // Settle only when nothing else holds the session busy: a later
      // legitimate turn (prompted while our claim sat unarmed) must not be
      // unlocked by OUR expired claim.
      if (this.sessionBusyElsewhere()) return;
      const acpSid = this.server.acpSidByZcodeSid.get(this.zcodeSid);
      if (acpSid) void emitSessionTurnState(this.server, acpSid, false);
    }, REWIND_CLAIM_TTL_MS).unref();
    return token;
  }

  /** True while a turn OTHER than our (expired) claim holds the session. */
  private sessionBusyElsewhere(): boolean {
    return (
      [...this.server.pendingTurns.values()].some((t) => t.zcodeSid === this.zcodeSid) ||
      this.server.foreignActiveTurns.has(this.zcodeSid) ||
      this.server.notifyTurnActiveSince.has(this.zcodeSid)
    );
  }

  /** Drop a claim that never armed (command rejected / errored). No-op when
   * the slot was re-claimed by a newer rewind call. */
  releaseRewindClaim(token: number): void {
    if (this.rewindClaimToken !== token) return;
    this.rewindClaimAt = null;
    this.rewindClaimToken = null;
    if (this.rewindClaimTimer) {
      clearTimeout(this.rewindClaimTimer);
      this.rewindClaimTimer = null;
    }
  }

  /** True while a rewind command's replacement-turn claim is still open. */
  hasActiveRewindClaim(): boolean {
    return this.rewindClaimAt !== null;
  }

  /** Clear rewind-claim and notification-turn forwarding state after an
   * explicit user cancel on a session with no pendingTurns entry. */
  clearRewindAndNotifyState(): void {
    this.rewindClaimAt = null;
    this.rewindClaimToken = null;
    if (this.rewindClaimTimer) {
      clearTimeout(this.rewindClaimTimer);
      this.rewindClaimTimer = null;
    }
    this.activeNotifyTurnId = null;
    this.windowTurnId = null;
    this.firstMessageId = null;
  }

  /**
   * True while at least one subagent background task is still running: the
   * held-prompt turn loop keeps `session/prompt` open for exactly this work
   * (the backend auto-triggers a result turn per finished task). Liveness is
   * upstream's own rule (`v2TaskOutcome` — anything not known to mean live is
   * terminal, so `timed_out`/`spawn_error`/`lost`/`stopped`/`killed` do NOT
   * hold the session); a fresh card with no status yet counts as running.
   */
  subagentWorkOutstanding(): boolean {
    for (const task of this.tasks.values()) {
      if (!isSubagentTask(task)) continue;
      if (v2TaskOutcome(task.rawStatus) === undefined) return true;
    }
    return false;
  }

  /** acpCallIds of the outstanding subagent tasks — the held loop's heartbeat
   * re-emits `in_progress` for these cards so client idle deadlines stay fed. */
  outstandingSubagentCallIds(): string[] {
    const ids: string[] = [];
    for (const task of this.tasks.values()) {
      if (!isSubagentTask(task)) continue;
      if (v2TaskOutcome(task.rawStatus) !== undefined) continue;
      ids.push(task.acpCallId);
    }
    return ids;
  }

  /**
   * Detail rows for the outstanding subagent tasks (the
   * `_zcode/pendingBackgroundWork` query's `tasks[]`): card id, backend tool
   * name, the advertised title and the backend start timestamp. Same
   * filtering as {@link outstandingSubagentCallIds}.
   */
  outstandingSubagentTaskSummaries(): Array<{
    callId: string;
    toolName?: string;
    title?: string;
    startedAt?: string;
  }> {
    const rows: Array<{ callId: string; toolName?: string; title?: string; startedAt?: string }> =
      [];
    for (const task of this.tasks.values()) {
      if (!isSubagentTask(task)) continue;
      if (v2TaskOutcome(task.rawStatus) !== undefined) continue;
      rows.push({
        callId: task.acpCallId,
        ...(task.toolName ? { toolName: task.toolName } : {}),
        title: cardTitle(task.description),
        ...(task.startedAt ? { startedAt: task.startedAt } : {}),
      });
    }
    return rows;
  }

  /**
   * Safety-net writer for a DROPPED task-terminal event (one that would
   * otherwise hold a prompt open for the rest of the process): flips every
   * running subagent-kind task to a terminal tracked state and returns how
   * many were flipped. "failed" mirrors the other bridge-side inferred
   * terminals (markCancelled / shutdown records); the warn line is the audit
   * trail. Called only after the subagent roster twice reported empty while
   * the tracked state still said outstanding.
   */
  markOutstandingSubagentsTerminal(): number {
    let flipped = 0;
    for (const [taskId, task] of this.tasks) {
      if (!isSubagentTask(task)) continue;
      if (v2TaskOutcome(task.rawStatus) !== undefined) continue;
      task.lastStatus = "failed";
      task.rawStatus = "failed";
      // The V2 item ends with the tracked state: left listed, every later
      // attach replays the dead agent as live work — a cancel button on a
      // task the backend no longer holds — for the rest of the process.
      void noteV2TaskTerminal(this.server, this.zcodeSid, taskId, "failed").catch(() => undefined);
      flipped++;
    }
    if (flipped > 0) {
      warn(
        `  [bg] ${flipped} outstanding subagent task(s) marked terminal without a status event ` +
          `(dropped terminal suspected; roster twice reported empty)`,
      );
    }
    return flipped;
  }

  /** Read-only forwarding probe for the held loop: true while `turnId` is the
   * turn the notification-forwarding path currently owns (a rewind-claimed
   * replacement turn) — such a turn must NOT be adopted into the chain. */
  isForwardingTurn(turnId: string): boolean {
    return this.activeNotifyTurnId === turnId;
  }

  /**
   * Whether the forwarding path already delivered this text delta — the turn
   * loops ask before dispatching it. A background notification turn that
   * started while a loop was live but not holding arms the forwarding here,
   * and that loop (a held prompt's chain, or the chained hand-off a finishing
   * prompt gives runOrphanTurn) can still take the turn and read the same
   * buffered events: without this each delta renders twice.
   */
  forwardedDelta(event: ZcodeEvent): boolean {
    const key = this.deltaKey(event);
    return key !== null && this.forwardedDeltas.has(key);
  }

  /** Arm the forwarding path for `turnId`. */
  private armForwarding(turnId: string | null): void {
    // Every turn loop registers before its first await and hands a chained
    // turn off synchronously, so with none registered no loop can still be
    // draining an older turn's forwarded events — none must stay matchable.
    if (![...this.server.pendingTurns.values()].some((t) => t.zcodeSid === this.zcodeSid)) {
      this.forwardedDeltas.clear();
    }
    this.activeNotifyTurnId = turnId;
  }

  /** Enter a forwarded delta in the ledger; at the ceiling the oldest rolls off. */
  private rememberForwarded(key: string): void {
    const oldest = this.forwardedDeltas.values().next().value;
    if (this.forwardedDeltas.size >= FORWARDED_DELTA_LEDGER_MAX && oldest !== undefined) {
      this.forwardedDeltas.delete(oldest);
    }
    this.forwardedDeltas.add(key);
  }

  /** `turnId#seq` of an event — its identity across listeners — or null. */
  private deltaKey(event: ZcodeEvent): string | null {
    if (!(event.seq > 0)) return null;
    const turnId =
      (event.turnId as string | undefined) ??
      (event.payload?.["turnId"] as string | undefined) ??
      "";
    return `${turnId}#${event.seq}`;
  }

  handleEvent(event: ZcodeEvent): void {
    try {
      if (event.type === "session.updated") {
        const raw = event.payload as Partial<TaskStatusPayload> | undefined;
        if (raw && typeof raw.taskId === "string" && raw.taskId) {
          // taskId is verified string above; cast to the full shape (other
          // fields are optional and read defensively inside onTaskStatus).
          void this.onTaskStatus(raw as TaskStatusPayload).finally(() =>
            this.noteV2(raw as TaskStatusPayload),
          );
          return;
        }
        // Out-of-turn mode transitions (SessionModeChanged rides this generic
        // wire type with a raw {mode, planEnabled} payload): record the
        // runtime-confirmed Plan state for the read paths, and — when NO
        // bridge prompt turn is registered — refresh the clients' mode
        // display through the same ConfigChanged dispatch the turn-path
        // translator feeds. During a turn the turn loop's own translator
        // publishes the transition; dispatching here too would double-send.
        const p = (raw ?? {}) as Record<string, unknown>;
        if (typeof p["mode"] === "string" && typeof p["planEnabled"] === "boolean") {
          const planEnabled = p["planEnabled"] === true;
          this.server.notePlanState(this.zcodeSid, planEnabled);
          this.server.noteBaseMode(this.zcodeSid, p["mode"]);
          log(`  [bg] mode transition: ${p["mode"]} plan=${planEnabled}`);
          const turnLoopActive = [...this.server.pendingTurns.values()].some(
            (t) => t.zcodeSid === this.zcodeSid,
          );
          if (!turnLoopActive) {
            const acpSid = this.server.resolveAcpSid(this.zcodeSid);
            if (acpSid) {
              void dispatchEvent(
                this.server,
                this.server.clients.broadcast(),
                acpSid,
                { kind: "ConfigChanged", mode: p["mode"], planEnabled },
                `bgmode_${Date.now()}`,
              ).catch((e: unknown) =>
                log(
                  `  [bg] mode transition display refresh failed: ` +
                    `${e instanceof Error ? e.message : String(e)}`,
                ),
              );
            }
          }
        }
        return;
      }
      if (event.type === "turn.started") {
        const inputSource = event.payload?.["inputSource"];
        // Envelope-first (0.16.9); the payload spelling is the legacy fallback.
        const turnId =
          (event.turnId as string | undefined) ??
          (event.payload?.["turnId"] as string | undefined) ??
          "";
        if (inputSource === "background_task") {
          // Busy window: publish on EVERY notification turn — the prompt path
          // extends its send busy-retry budget while a notification turn (a
          // real model turn) holds the prompt lock, and the load/resume wait
          // + steering liveness read the same map.
          this.windowTurnId = turnId || null;
          this.server.notifyTurnActiveSince.set(this.zcodeSid, Date.now());
          // Text forwarding arms ONLY when no loop will adopt that turn: a
          // held prompt turn adopts it and dispatches it through the full
          // prompt path — forwarding here would render it twice. A chain loop
          // between two members that will re-hold counts as holding
          // (reholdingChainLoop).
          const heldPrompt =
            [...this.server.pendingTurns.values()].some(
              (t) => t.zcodeSid === this.zcodeSid && t.holding,
            ) || this.reholdingChainLoop();
          if (heldPrompt) {
            if (this.activeNotifyTurnId) {
              // The held prompt adopted the chain: drop any forwarding state
              // so the loop's dispatch is the only path to the client.
              this.activeNotifyTurnId = null;
              this.firstMessageId = null;
            }
            log(
              `  [bg] background notification turn started (${turnId.slice(-8)}); forwarding held by prompt loop`,
            );
          } else {
            if (this.activeNotifyTurnId !== (turnId || null)) {
              // A replacement notification started without the previous one's
              // terminal ever arriving: drop the unfinished turn's generated
              // message id so the new turn's text does not append to it.
              this.firstMessageId = null;
              this.armForwarding(turnId || null);
            }
            if (this.activeNotifyTurnId) {
              log(`  [bg] background notification turn started (${turnId.slice(-8)})`);
            }
          }
        } else if (this.rewindClaimAt !== null && !this.activeNotifyTurnId) {
          // The replacement turn of a bridge-sent v4 editUserQuery/retryTurn:
          // admitted through the command channel, so no turn loop owns it and
          // its inputSource is not "background_task". Claim it into the
          // notification-turn forwarding path so its text streams to clients;
          // the busy window and running transitions ride the foreign-turn
          // tracking below (this branch only owns the text forwarding).
          //
          // A registered-but-not-started pendingTurn does NOT block the
          // claim: upstream serializes turns FIFO, so the replacement always
          // runs BEFORE a prompt queued behind it — and that prompt's turn
          // loop drops foreign-turn events anyway (skippingForeignTurn), so
          // forwarding here can never double-render. Skipping instead would
          // LOSE the replacement text and strand the claim until the TTL
          // backstop misfires its busy settle.
          this.armForwarding(turnId || null);
          this.firstMessageId = null;
          // The rewind claim arms BOTH arms (window + forwarding) for a
          // non-background turn — unchanged by the held-prompt split.
          this.windowTurnId = turnId || null;
          this.server.notifyTurnActiveSince.set(this.zcodeSid, Date.now());
          this.releaseRewindClaim(this.rewindClaimToken!);
          log(`  [bg] rewind replacement turn claimed (${(turnId || "?").slice(-8)})`);
        } else if (this.activeNotifyTurnId) {
          // A non-background turn starting while a notification is marked
          // active means the notification's terminal event was never observed
          // (dropped stream / superseded — v3 sends cannot start mid-turn on
          // 0.16.9+). Clear the stale state: the prompt translator owns normal
          // turns, and a stale marker would forward THEIR text as duplicated
          // background output and hold the busy window open (#351).
          log(`  [bg] stale notification state cleared by normal turn (${turnId.slice(-8)})`);
          this.activeNotifyTurnId = null;
          this.firstMessageId = null;
          this.server.notifyTurnActiveSince.delete(this.zcodeSid);
        }
        // The same start announced to whoever waits for a turn's message id
        // (a V2 prompt submitted through the v4 command while a loop ran).
        const p = (event.payload ?? {}) as Record<string, unknown>;
        this.server.noteTurnStarted?.(this.zcodeSid, {
          turnId,
          messageId: typeof p["messageId"] === "string" ? (p["messageId"] as string) : undefined,
          inputId: typeof p["inputId"] === "string" ? (p["inputId"] as string) : undefined,
          input: typeof p["input"] === "string" ? (p["input"] as string) : undefined,
          inputSource: inputSource as string | undefined,
        });
        // V2 face (ADR-0039 B5): with a V2 connection holding the session, a
        // turn no LIVE loop owns runs through the full turn path instead of
        // text forwarding. A loop that finished its turn (primaryDone, not
        // holding) is on its way out — the backend already started the next
        // turn (a queue draining item after item), so that one is ours too.
        if (this.adoptForV2(event)) return;
        // Foreign-turn running state (upstream taskActivityTracker parity):
        // a turn.started from ANY source — background_task wake, subagent_message,
        // control-only — marks the session running for every consumer that has
        // no turn loop of its own to derive it from. Skip detached compaction's
        // internal turn: compaction already owns busy state via
        // `autoCompactInFlight`, and recording it in `foreignActiveTurns` would
        // bypass the cancel guard and let ESC kill compaction.
        if (isCompactionTurnStarted(this.server, this.zcodeSid, event)) {
          return;
        }
        this.trackForeignTurn(turnId, true);
        return;
      }
      if (event.type === "turn.steerDrained") {
        // Mirror drained steer inputs in the no-turn-loop window (the zombie
        // after a bridge-side cancel: the backend turn keeps generating, a
        // steer drained then has no runEventTurn to echo it — without this
        // the injected user text stays invisible until the next replay).
        // While a turn loop is live it owns the echo; both listeners receive
        // every event, so the pendingTurns gate is what keeps the two paths
        // from double-echoing.
        const turnLive = [...this.server.pendingTurns.values()].some(
          (t) => t.zcodeSid === this.zcodeSid,
        );
        if (!turnLive) {
          const acpSid = this.server.acpSidByZcodeSid.get(this.zcodeSid);
          if (acpSid) echoSteeredInputs(this.server, acpSid, event.payload);
        }
        return;
      }
      // Token accounting of every backend turn, by turn id at arrival. The
      // turn loops' translators drop whole classes of terminals (a foreign
      // wake-up turn, compaction's internal turn, the abandoned turn after a
      // bridge-side cancel) whose tokens were spent all the same, so the
      // listener records each one: the loop that processes the terminal
      // reports the turn itself, the listener what none did. A terminal
      // naming no turn cannot be deduplicated: the loop's alone.
      if (event.type === "turn.completed") {
        const acpSid = this.server.acpSidByZcodeSid.get(this.zcodeSid);
        const turnId =
          (event.turnId as string | undefined) ?? (event.payload?.["turnId"] as string | undefined);
        if (acpSid && turnId) {
          noteUnclaimedTerminal(this.server, acpSid, {
            id: turnId,
            usage: (event.payload?.["usage"] as Record<string, unknown> | undefined) ?? null,
          });
        }
      }
      // Terminal: settle the busy WINDOW for the turn that opened it, even
      // when text forwarding was never armed (held prompt turn suppressed it)
      // — the window turn's terminal is what releases the prompt path's
      // extended busy budget. When forwarding IS armed, the block below owns
      // the whole settlement (foreign-turn guard + firstMessageId reset tied
      // to the forwarding path, exactly as before the held-prompt split).
      if (
        (event.type === "turn.completed" || event.type === "turn.failed") &&
        this.activeNotifyTurnId === null
      ) {
        const settleTurnId =
          (event.turnId as string | undefined) ??
          (event.payload?.["turnId"] as string | undefined) ??
          "";
        if (
          this.windowTurnId !== null &&
          this.server.notifyTurnActiveSince.has(this.zcodeSid) &&
          (!settleTurnId || settleTurnId === this.windowTurnId)
        ) {
          this.server.notifyTurnActiveSince.delete(this.zcodeSid);
          this.windowTurnId = null;
          log(`  [bg] notification busy window settled (${event.type})`);
        }
      }
      // Inside an active background notification turn → forward its text.
      if (this.activeNotifyTurnId) {
        // Envelope-first turn attribution: an event naming a DIFFERENT turnId
        // belongs to another turn (the user's foreground reply above all) —
        // never forward it as background output and never let it close the
        // busy window (#351). Events without any turnId (legacy backends)
        // keep the window-open forwarding behavior.
        const eventTurnId =
          (event.turnId as string | undefined) ??
          (event.payload?.["turnId"] as string | undefined) ??
          "";
        const foreignTurn = !!eventTurnId && eventTurnId !== this.activeNotifyTurnId;
        if (event.type === "model.streaming") {
          if (foreignTurn) return;
          const kind = event.payload?.["kind"];
          if (kind === "text_delta") {
            const delta = (event.payload?.["delta"] as string | undefined) ?? "";
            if (delta) {
              // Prefer the backend's assistantMessageId — replay/history
              // surfaces key on it; the generated id covers legacy events.
              const backendMessageId = event.payload?.["assistantMessageId"];
              const messageId =
                typeof backendMessageId === "string" && backendMessageId
                  ? backendMessageId
                  : undefined;
              // Ledger first: a turn loop draining this same event reads it
              // right after (forwardedDelta) and must not dispatch it too.
              const key = this.deltaKey(event);
              if (key) this.rememberForwarded(key);
              void this.forwardText(delta, messageId);
            }
          }
          return;
        }
        if (event.type === "turn.completed" || event.type === "turn.failed") {
          if (foreignTurn) return;
          log(`  [bg] background notification turn ended (${event.type})`);
          this.activeNotifyTurnId = null;
          this.server.notifyTurnActiveSince.delete(this.zcodeSid);
          // Reset the result messageId so the NEXT background task in this
          // session gets its own — otherwise the editor would merge/overwrite
          // distinct tasks' outputs under one shared messageId.
          this.firstMessageId = null;
          this.trackForeignTurn(eventTurnId, false);
          return;
        }
      }
      // Terminal outside any active notification turn: a pure foreign turn
      // (subagent_message wake, control-only) ending — close its running
      // state the same way.
      if (event.type === "turn.completed" || event.type === "turn.failed") {
        const eventTurnId =
          (event.turnId as string | undefined) ??
          (event.payload?.["turnId"] as string | undefined) ??
          "";
        this.trackForeignTurn(eventTurnId, false);
      }
    } catch (e) {
      warn(
        `BackgroundTaskListener: event handling failed: ${
          e instanceof Error ? e.message : String(e)
        }`,
      );
    }
  }

  /**
   * Hand a backend-owned turn to the full turn path when a V2 connection
   * holds the session (ADR-0039 B5 item 7). Returns true when handed off —
   * the caller then skips the forwarding arms and the foreign-turn tracking:
   * the loop is the only dispatch path, and it reports its own running
   * state. The loop registers itself before its first await, so a second
   * `turn.started` racing in sees a live loop.
   *
   * A loop has a claim on the next turn while it is still on its first
   * backend turn, while it holds, and while it sits between two chain members
   * about to re-hold (`betweenMembers`, subagent work outstanding — the
   * roster its own hold decision reads). A chain loop in that window used to
   * read as "on its way out" (the earlier hold had set primaryDone, the
   * adoption had cleared `holding`): the turn went to an orphan loop here and
   * the chain loop adopted the SAME turn when its completion diff returned —
   * two loops streamed one turn, and every delta, reasoning chunk and tool
   * card reached the clients twice (observed live 2026-12-24: the next
   * notification turn started 18 ms after the previous member's terminal).
   * A loop whose member is still running holds no such claim: a turn that
   * starts then began after that member ended upstream (its terminal was
   * lost) — the loop drops the new turn's events, an orphan must take it.
   */
  private adoptForV2(event: ZcodeEvent): boolean {
    const reholds = this.subagentWorkOutstanding();
    const owned = [...this.server.pendingTurns.values()].some(
      (t) =>
        t.zcodeSid === this.zcodeSid &&
        (t.primaryDone !== true ||
          t.holding === true ||
          (t.betweenMembers === true && reholds && !t.cancelled)),
    );
    if (owned) return false;
    const acpSid = this.server.acpSidByZcodeSid.get(this.zcodeSid);
    if (!acpSid || !this.server.v2?.held(this.server, acpSid)) return false;
    if (!isAdoptableTurnStarted(this.server, this.zcodeSid, event)) return false;
    this.activeNotifyTurnId = null;
    this.firstMessageId = null;
    void runOrphanTurn(this.server, acpSid, this.zcodeSid, event).catch((e: unknown) =>
      warn(`  [v2] backend turn hand-off failed: ${e instanceof Error ? e.message : String(e)}`),
    );
    return true;
  }

  /**
   * A V2 chain loop that sits between two members and will take the next
   * turn (`betweenMembers`, subagent work outstanding): when its completion
   * diff returns the loop re-arms its hold and adopts the turn at its own
   * filter.
   *
   * For the forwarding arm such a loop IS the held prompt. A notification turn
   * that starts inside the window must not arm text forwarding here: the hold
   * filter leaves a forwarding-claimed turn to the forwarding path — text
   * only, no tool cards, no asks, no completion diff — and with several
   * subagents finishing close together the next notification turn starts
   * right behind the previous member (18 ms, observed live 2026-12-24), so
   * this window is the common case. Left unforwarded, the same loop adopts
   * the turn and runs the full turn path. The flag is what keeps a loop whose
   * member is still running out of this reading: that one drops the next
   * turn's events, so the turn needs the forwarding.
   *
   * V2 loops on a V2-held session alone. Should the reading be stale — the
   * work ends before the diff returns — the loop exits, and its exit paths
   * take the queued turn themselves (runOneTurn's finally hands it to an
   * orphan loop, runOrphanTurn continues its chain with it), so nothing is
   * left without a dispatcher. A V1 loop has no such exit path: its window
   * turns stay with the forwarding path, as before.
   */
  private reholdingChainLoop(): boolean {
    if (!this.subagentWorkOutstanding()) return false;
    const acpSid = this.server.acpSidByZcodeSid.get(this.zcodeSid);
    if (!acpSid || !this.server.v2?.held(this.server, acpSid)) return false;
    return [...this.server.pendingTurns.values()].some(
      (t) =>
        t.zcodeSid === this.zcodeSid &&
        t.face === "v2" &&
        t.primaryDone === true &&
        t.betweenMembers === true &&
        !t.cancelled,
    );
  }

  /**
   * Maintain `server.foreignActiveTurns` for a turn this bridge did not drive
   * (no `pendingTurns` entry exists for it) and broadcast the matching
   * `turnState` transition when no bridge turn loop owns the session.
   *
   * OWNERSHIP IS DECIDED AT START: a turn.started arriving while a
   * bridge-driven turn is registered belongs to the turn loop — it is neither
   * tracked here nor emitted. Tracking it would poison the loop's finally
   * (its stillBusy re-check reads this map): after an ESC cancel whose
   * terminal never arrives, the map would hold the cancelled turn's own id
   * and the session would report running forever (observed in review with a
   * [true, true] broadcast sequence). The pendingTurns entry is registered
   * before the send, so every bridge-driven turn's own turn.started lands
   * behind it. A genuinely foreign start (background wake, subagent_message)
   * can only begin when no bridge turn is registered — turns are serialized
   * upstream-side.
   *
   * Terminal deletion is per turnId: interleaved turns' terminals must not
   * clear a newer active entry; legacy envelopes without a turnId clear
   * unconditionally. Emission stays gated on the pendingTurns emptiness —
   * while a turn loop owns the session, its own start/finally emissions are
   * the only transitions clients see.
   */
  private trackForeignTurn(turnId: string, started: boolean): void {
    const turnLoopLive = [...this.server.pendingTurns.values()].some(
      (t) => t.zcodeSid === this.zcodeSid,
    );
    if (started) {
      if (turnLoopLive) return;
      this.server.foreignActiveTurns.set(this.zcodeSid, turnId);
    } else {
      const current = this.server.foreignActiveTurns.get(this.zcodeSid);
      if (turnId && current && current !== turnId) return;
      this.server.foreignActiveTurns.delete(this.zcodeSid);
    }
    if (turnLoopLive) return;
    const acpSid = this.server.acpSidByZcodeSid.get(this.zcodeSid);
    if (!acpSid) return;
    void emitSessionTurnState(this.server, acpSid, started);
  }

  /**
   * V2 view of the same task (ADR-0039 B6): announce it in its V2 form on
   * first sight, stream its output, end it when the listener saw a terminal
   * status. Runs after the listener tracked the card, so the card id is
   * known, and strictly in event order: the handlers of two task events may
   * settle out of order, and a V2 note landing late would stream an older
   * output snapshot over a newer one.
   */
  private v2Notes: Promise<void> = Promise.resolve();

  private noteV2(p: TaskStatusPayload): void {
    if (!this.server.v2) return;
    this.v2Notes = this.v2Notes
      .then(() => this.settleV2(p))
      .catch((e: unknown) =>
        warn(`  [v2] background note failed: ${e instanceof Error ? e.message : String(e)}`),
      );
  }

  private async settleV2(p: TaskStatusPayload): Promise<void> {
    const task = this.tasks.get(p.taskId);
    if (!task) return;
    await noteV2TaskRegistered(this.server, this.zcodeSid, p, task.acpCallId);
    // A running shell's output is in the file every task event names, not on
    // the wire (upstream sends it with the end event alone).
    noteV2OutputFile(this.server, this.zcodeSid, p.taskId, p.outputPath);
    const outcome = v2TaskOutcome(p.status);
    // The shell's last output goes out before its exit frame.
    if (outcome) await flushV2OutputFile(this.zcodeSid, p.taskId);
    // A task event also carries the output as a cumulative tail (a shell's
    // stdout, else stderr), which the V2 side diffs and streams — the path
    // for a shell whose file could not be read; once the file was read, that
    // tail is the head of the same output. Rides the events rather than the
    // launch-card path below, which only a client that declared terminal
    // output ever takes.
    if (!streamedFromOutputFile(this.zcodeSid, p.taskId)) {
      await noteV2TerminalOutput(
        this.server,
        this.zcodeSid,
        p.taskId,
        p.outputTail ?? p.stdoutTail ?? p.stderrTail,
      );
    }
    if (outcome) {
      await noteV2TaskTerminal(
        this.server,
        this.zcodeSid,
        p.taskId,
        outcome,
        outcome === "completed" ? 0 : 1,
      );
    }
  }

  /** Handle a `session.updated` carrying a background task status. */
  private async onTaskStatus(p: TaskStatusPayload): Promise<void> {
    const taskId = p.taskId;
    const status = p.status ?? "running";
    const acpStatus = toAcpStatus(status);
    // Keep the classification inputs current on EVERY sighting, before any
    // path returns: a task tracked from its spawn event (no taskKind) learns
    // its kind from the task event that follows, and a task event that is the
    // first sighting still has to remember the child session.
    const tracked = this.tasks.get(taskId);
    if (tracked) {
      if (p.taskKind && !tracked.taskKind) tracked.taskKind = p.taskKind;
      if (p.childSessionId && !tracked.childSessionId) {
        tracked.childSessionId = p.childSessionId;
      }
      // A finished subagent runs again (SendMessage): its next end is a new
      // result, and the offline push goes out for it once more.
      if (p.background === true && p.resumed === true) tracked.terminalPushed = false;
      tracked.rawStatus = status; // the liveness authority stays current (see rawStatus)
    }
    // Dynamic-workflow run (taskKind "workflow"; taskId ≡ runId upstream).
    // The fold-vs-fallback decision is made ONCE at first sight and stored on
    // the tracked task — never re-evaluated against dispatchedToolCalls on
    // later events: that registry is a bounded FIFO (2048) whose entries age
    // out mid-run, and re-evaluating would mint a second card beside the
    // CreateWorkflow one. Settings-launched runs dispatch NO live tool event
    // (their CreateWorkflow call is synthetic upstream), so the fallback
    // [background] card is a first-class fold target too: the poller arms
    // against whichever card exists — this listener is the single arm point
    // for both launch paths.
    if (p.taskKind === "workflow") {
      const tracked = this.tasks.get(taskId);
      if (tracked?.foldedIntoToolCard) {
        if (acpStatus !== "in_progress") stopWorkflowRunPoller(taskId);
        // Sticky: the CreateWorkflow card's own tool events own the lifecycle;
        // no [background] card now or later.
        return;
      }
      if (!tracked) {
        const cardId = p.toolCallId ? this.server.dispatchedToolCalls.get(p.toolCallId) : undefined;
        if (cardId) {
          this.tasks.set(taskId, {
            acpCallId: cardId,
            foldedIntoToolCard: true,
            reusesLaunchCard: false,
            description: p.description ?? "",
            lastStatus: "",
            rawStatus: status,
            taskKind: p.taskKind,
            childSessionId: p.childSessionId,
            ...(p.toolName ? { toolName: p.toolName } : {}),
            ...(p.startedAt ? { startedAt: p.startedAt } : {}),
          });
          if (acpStatus !== "in_progress") stopWorkflowRunPoller(taskId);
          else {
            armWorkflowRunPoller(this.server, this.zcodeSid, {
              runId: taskId,
              toolCallId: cardId,
              name: this.server.workflowRunNames.get(taskId),
            });
          }
          log(
            `  [bg] workflow run ${taskId.slice(-12)} → progress folded into card ${cardId.slice(-12)}`,
          );
          return;
        }
      }
      if (acpStatus !== "in_progress") stopWorkflowRunPoller(taskId);
      // Not folded (no visible card at first sight, or already tracked as a
      // background card) → fall through to the generic background-card path;
      // the mint site arms the poller against the bg card's own id.
    }
    let task = this.tasks.get(taskId);
    if (!task) {
      // First sighting → decide whether to reuse the launch card or mint a
      // fresh bg_* card. Background Bash: the dispatcher seeds
      // `terminalSentData[toolCallId]` when the launch card is created, so its
      // presence means the client already has a terminal card for this call —
      // route the lifecycle back to it instead of creating a duplicate. Sub-
      // agents (Agent/Task tool) have no such launch card → fall back to bg_*.
      const launchToolCallId = p.toolCallId;
      const reusesLaunchCard =
        !!launchToolCallId && this.server.terminalSentData.has(launchToolCallId);
      if (reusesLaunchCard) {
        task = {
          acpCallId: launchToolCallId!,
          sourceToolCallId: launchToolCallId!,
          reusesLaunchCard: true,
          description: p.description ?? "",
          lastStatus: "",
          rawStatus: status,
          taskKind: p.taskKind,
          childSessionId: p.childSessionId,
          ...(p.toolName ? { toolName: p.toolName } : {}),
          ...(p.startedAt ? { startedAt: p.startedAt } : {}),
        };
        this.tasks.set(taskId, task);
        // The launch card already exists (dispatch created it in the main
        // turn). Don't emit a new tool_call — just push the first status update
        // so the card reflects "running in background" with task metadata.
        await this.emitStatusUpdate(task, acpStatus, p);
        log(
          `  [bg] reusing launch card ${launchToolCallId!.slice(-12)} for task ${taskId.slice(-12)}`,
        );
        return;
      }
      // No launch card to reuse → emit a fresh [background] tool_call card.
      task = {
        acpCallId: `bg_${randomUUID().slice(0, 12)}`,
        reusesLaunchCard: false,
        description: p.description ?? "",
        lastStatus: "",
        rawStatus: status,
        taskKind: p.taskKind,
        childSessionId: p.childSessionId,
        ...(p.toolName ? { toolName: p.toolName } : {}),
        ...(p.startedAt ? { startedAt: p.startedAt } : {}),
      };
      this.tasks.set(taskId, task);
      // First sight already terminal and carrying output: the result rides
      // the mint card — a subagent's from its output file, anything else's
      // from the event tail (same split as the update path below).
      const mintResult =
        acpStatus !== "in_progress"
          ? isSubagentTask(task)
            ? p.outputPath
              ? readTaskResultText(p.outputPath)
              : undefined
            : (p.outputTail ?? p.stdoutTail)
          : undefined;
      const meta: Record<string, unknown> = backgroundTaskMeta(taskId, task, {
        agentId: p.terminalId ?? undefined,
        outputPath: p.outputPath ?? undefined,
        sourceToolCallId: p.toolCallId ?? undefined,
        ...(mintResult ? { resultText: clampResultText(mintResult) } : {}),
      });
      const ok = await this.notifyBgCard(task, {
        sessionUpdate: "tool_call",
        toolCallId: task.acpCallId,
        title: cardTitle(task.description),
        kind: "other",
        status: acpStatus,
        _meta: meta,
      });
      task.lastStatus = acpStatus;
      if (ok) {
        log(`  [bg] task card emitted: ${taskId.slice(-12)} status=${acpStatus}`);
      }
      // Workflow run with no visible tool card (settings-launched runs never
      // dispatch one): the bg card IS the progress surface — arm the poller
      // against its own acpCallId so the run's journal lines land on it.
      // In-progress only: a first sighting that is already terminal has
      // nothing left to poll.
      if (p.taskKind === "workflow" && acpStatus === "in_progress") {
        armWorkflowRunPoller(this.server, this.zcodeSid, {
          runId: taskId,
          toolCallId: task.acpCallId,
          name: this.server.workflowRunNames.get(taskId),
        });
      }
      if (acpStatus !== "in_progress") this.pushTaskTerminal(task, p, acpStatus);
      return;
    }
    await this.emitStatusUpdate(task, acpStatus, p);
  }

  /**
   * Offline push for a terminal background-task status (§5.3). Workflow runs
   * are excluded — they push via the poller's `kind:"run"` hook, and pushing
   * here too would notify twice for one run. One push per task: terminal
   * status events can repeat (reusesLaunchCard updates are not deduped), so
   * the sent flag lives on the tracked task.
   */
  private pushTaskTerminal(
    task: TrackedTask,
    p: TaskStatusPayload,
    acpStatus: "completed" | "failed",
    exitCode?: number,
  ): void {
    if (task.terminalPushed || p.taskKind === "workflow") return;
    task.terminalPushed = true;
    const acpSid = this.server.acpSidByZcodeSid?.get(this.zcodeSid);
    const label = pushSourceLabel(this.server, acpSid);
    const desc = task.description.trim();
    const rawDetail = p.status && p.status !== "running" ? p.status : acpStatus;
    if (isSubagentTask(task)) {
      const title =
        acpStatus === "completed"
          ? "subagent completed"
          : rawDetail !== "failed"
            ? `subagent ${rawDetail}`
            : "subagent failed";
      const body = desc ? `${desc} · ${rawDetail}` : rawDetail;
      pushSettled(this.server, { kind: "task", label, title, body });
      return;
    }
    const statusLine = exitCode !== undefined ? `exit ${exitCode} · ${acpStatus}` : rawDetail;
    pushSettled(this.server, {
      kind: "task",
      label,
      title: acpStatus === "completed" ? "background task done" : "background task failed",
      body: desc ? `${desc} · ${statusLine}` : statusLine,
    });
  }

  /**
   * Push a status update for an already-tracked task. For background Bash
   * (reusesLaunchCard), a terminal-state transition also streams the final
   * output via terminal_output and closes the terminal UI with terminal_exit
   * (mirroring dispatchTerminalUpdate's 2-notification split), then clears
   * terminalSentData so the launch card is fully retired.
   */
  private async emitStatusUpdate(
    task: TrackedTask,
    acpStatus: "in_progress" | "completed" | "failed",
    p: TaskStatusPayload,
  ): Promise<void> {
    // Skip no-op status updates (same as last advertised).
    if (task.lastStatus === acpStatus && !task.reusesLaunchCard) return;

    // Backfill fields a first sighting's payload lacked (defensive — the mint
    // sites capture them, but an earlier-registered task may predate the
    // field on some payload shapes).
    if (p.toolName && !task.toolName) task.toolName = p.toolName;
    if (p.startedAt && !task.startedAt) task.startedAt = p.startedAt;

    const isTerminal = acpStatus === "completed" || acpStatus === "failed";
    // A terminal card's `resultText`: a subagent's ACTUAL result comes from
    // the output file its terminal event names (the notification turn's text
    // is the parent model's commentary ABOUT the result — see
    // readTaskResultText); anything else carries its event tail (bash).
    const resultText = isTerminal
      ? isSubagentTask(task)
        ? p.outputPath
          ? readTaskResultText(p.outputPath)
          : undefined
        : (p.outputTail ?? p.stdoutTail)
      : undefined;
    const meta: Record<string, unknown> = backgroundTaskMeta(p.taskId, task, {
      ...(p.outputPath ? { outputPath: p.outputPath } : {}),
      ...(resultText ? { resultText: clampResultText(resultText) } : {}),
    });

    // Background Bash closing a launch terminal card: stream final output +
    // emit terminal_exit so Zed's terminal UI finalises. The terminal_output
    // diff guard mirrors dispatchTerminalUpdate (only emit the suffix beyond
    // what was already streamed; for a background launch the launch text was
    // already sent, so outputTail here is the real command output).
    if (task.reusesLaunchCard && task.sourceToolCallId) {
      // Stream any new command output via terminal_output. The output is
      // tracked on `task.streamedOutput` (NOT server.terminalSentData) because
      // terminalSentData holds the launch acknowledgement text written by the
      // dispatcher, which is unrelated to the command's actual stdout — they
      // aren't prefix-related, so diffing against the launch text would drop
      // the real output entirely. Each session.updated carries a CUMULATIVE
      // outputTail snapshot, so we diff against what we last streamed and emit
      // only the suffix (mirrors dispatchTerminalUpdate's progress diffing).
      const finalOutput = p.outputTail ?? p.stdoutTail ?? "";
      const lastSent = task.streamedOutput ?? "";
      if (finalOutput) {
        const delta =
          lastSent && finalOutput.startsWith(lastSent)
            ? finalOutput.slice(lastSent.length)
            : finalOutput;
        if (delta) {
          task.streamedOutput = finalOutput;
          await this.server.notifyByZcodeSid(this.zcodeSid, {
            sessionUpdate: "tool_call_update",
            toolCallId: task.sourceToolCallId,
            _meta: { terminal_output: { terminal_id: task.sourceToolCallId, data: delta } },
          });
        }
      }
      // terminal_exit only fires on a terminal status. A non-terminal (running)
      // update has streamed its progress above; also push an in_progress status
      // update with backgroundTask metadata so the card reflects "running in
      // background" on first sighting (the launch card was left in_progress by
      // the dispatcher, but we still advertise the status to attach taskId).
      if (!isTerminal) {
        await this.server.notifyByZcodeSid(this.zcodeSid, {
          sessionUpdate: "tool_call_update",
          toolCallId: task.sourceToolCallId,
          status: acpStatus,
          _meta: meta,
        });
        task.lastStatus = acpStatus;
        return;
      }
      const exitCode = acpStatus === "failed" ? 1 : 0;
      (meta.backgroundTask as Record<string, unknown>)["completed"] = true;
      await this.server.notifyByZcodeSid(this.zcodeSid, {
        sessionUpdate: "tool_call_update",
        toolCallId: task.sourceToolCallId,
        status: acpStatus,
        content: [{ type: "terminal", terminalId: task.sourceToolCallId }],
        _meta: {
          ...meta,
          claudeCode: { toolName: "Bash" },
          terminal_exit: {
            terminal_id: task.sourceToolCallId,
            exit_code: exitCode,
            signal: null,
          },
        },
      });
      this.server.terminalSentData.delete(task.sourceToolCallId);
      task.lastStatus = acpStatus;
      this.pushTaskTerminal(task, p, acpStatus, exitCode);
      log(`  [bg] launch card ${task.sourceToolCallId.slice(-12)} → ${acpStatus} (terminal_exit)`);
      return;
    }

    // Subsequent sighting (bg_* card) or non-terminal → status update only.
    if (task.lastStatus === acpStatus) return;
    if (isTerminal) this.pushTaskTerminal(task, p, acpStatus);
    const ok = await this.notifyBgCard(task, {
      sessionUpdate: "tool_call_update",
      toolCallId: task.acpCallId,
      status: acpStatus,
      _meta: meta,
    });
    task.lastStatus = acpStatus;
    if (ok) {
      log(`  [bg] task status update: ${p.taskId.slice(-12)} → ${acpStatus}`);
    }
  }

  /**
   * Emit a synthetic `bg_*` card update. For subagent tasks, V1 clients that
   * advertised `clientCapabilities.subagents` already receive native
   * `subagent_update` + mirrored child transcripts and suppress the duplicate
   * `[background]` tool card; non-advertising V1 clients (older
   * editors) and V2 clients keep the card unchanged.
   */
  private notifyBgCard(task: TrackedTask, update: acp.SessionUpdate): Promise<boolean> {
    if (
      isSubagentTask(task) &&
      Boolean(task.childSessionId) &&
      !task.reusesLaunchCard &&
      this.server.notifyByZcodeSidPerClient
    ) {
      return this.server.notifyByZcodeSidPerClient(this.zcodeSid, (client) =>
        this.server.clients.advertisesSubagents(client) ? null : update,
      );
    }
    return this.server.notifyByZcodeSid(this.zcodeSid, update);
  }

  /**
   * Forward a text delta from the active background notification turn.
   * `backendMessageId` (the payload's assistantMessageId) wins when present;
   * otherwise the lazily-allocated generated id keeps one id per turn.
   */
  private async forwardText(delta: string, backendMessageId?: string): Promise<void> {
    // Register on the session differ's live-delivery tracker so the in-flight
    // user turn's completion diff (the notification turn's journal rows land
    // after its anchor) doesn't replay this text over the forwarded copy.
    this.server.differs?.get(this.zcodeSid)?.noteLiveTextDelta("text", delta, backendMessageId);
    // Allocate the messageId lazily so an empty-result turn emits nothing.
    let msgId = backendMessageId ?? this.activeMessageId();
    if (!msgId) {
      msgId = `bg_msg_${randomUUID().slice(0, 12)}`;
      this.firstMessageId = msgId;
    }
    await this.server.notifyByZcodeSid(this.zcodeSid, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: delta },
      messageId: msgId,
    });
  }

  private firstMessageId: string | null = null;
  private activeMessageId(): string | null {
    return this.firstMessageId;
  }

  /**
   * Mark a tracked task as cancelled (used by `session/cancelBackgroundTask`).
   * Emits a final `failed` update with `_meta.backgroundTask.cancelled = true`
   * so the editor card reflects the cancellation, then drops local state. For
   * background Bash reusing a launch terminal card, also emits terminal_exit
   * and clears terminalSentData so the terminal UI closes cleanly.
   */
  async markCancelled(taskId: string): Promise<void> {
    const task = this.tasks.get(taskId);
    if (!task) return;
    void noteV2TaskTerminal(this.server, this.zcodeSid, taskId, "cancelled").catch(() => undefined);
    if (task.reusesLaunchCard && task.sourceToolCallId) {
      await this.server.notifyByZcodeSid(this.zcodeSid, {
        sessionUpdate: "tool_call_update",
        toolCallId: task.sourceToolCallId,
        status: "failed",
        content: [{ type: "terminal", terminalId: task.sourceToolCallId }],
        _meta: {
          backgroundTask: { taskId, cancelled: true },
          claudeCode: { toolName: "Bash" },
          terminal_exit: {
            terminal_id: task.sourceToolCallId,
            exit_code: 1,
            signal: null,
          },
        },
      });
      this.server.terminalSentData.delete(task.sourceToolCallId);
    } else {
      await this.notifyBgCard(task, {
        sessionUpdate: "tool_call_update",
        toolCallId: task.acpCallId,
        status: "failed",
        _meta: { backgroundTask: { taskId, cancelled: true } },
      });
    }
    this.tasks.delete(taskId);
    log(`  [bg] task cancelled: ${taskId.slice(-12)}`);
  }

  /**
   * Terminal record for tasks still in flight when the bridge (or its backend
   * subprocess) shuts down. The CLI runtime keeps its task registry in memory
   * and aborts silently on adapter close — no completion/termination event is
   * ever emitted, so the client's card would stay in_progress forever. Emit a
   * `failed` update with `shutdown: true` metadata instead (#194). Best-effort;
   * called from the bridge shutdown paths before the backend pipe closes.
   */
  async emitShutdownRecords(): Promise<void> {
    for (const [taskId, task] of [...this.tasks]) {
      if (task.lastStatus === "completed" || task.lastStatus === "failed") continue;
      void noteV2TaskTerminal(this.server, this.zcodeSid, taskId, "failed").catch(() => undefined);
      if (task.reusesLaunchCard && task.sourceToolCallId) {
        await this.server.notifyByZcodeSid(this.zcodeSid, {
          sessionUpdate: "tool_call_update",
          toolCallId: task.sourceToolCallId,
          status: "failed",
          content: [{ type: "terminal", terminalId: task.sourceToolCallId }],
          _meta: {
            backgroundTask: { taskId, shutdown: true },
            claudeCode: { toolName: "Bash" },
            terminal_exit: {
              terminal_id: task.sourceToolCallId,
              exit_code: 1,
              signal: null,
            },
          },
        });
        this.server.terminalSentData.delete(task.sourceToolCallId);
      } else {
        await this.notifyBgCard(task, {
          sessionUpdate: "tool_call_update",
          toolCallId: task.acpCallId,
          status: "failed",
          _meta: { backgroundTask: { taskId, shutdown: true } },
        });
      }
      task.lastStatus = "failed";
      log(`  [bg] shutdown record emitted for task ${taskId.slice(-12)}`);
    }
  }
}
