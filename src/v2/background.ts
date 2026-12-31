/**
 * Background work on the V2 face (ADR-0039 B6): the list a session's
 * `state_update` carries, and the per-item updates V2 clients read.
 *
 * Upstream reports background tasks through `session.updated` payloads the
 * BackgroundTaskListener already tracks (cards for V1). This module keeps the
 * V2 view of the same tasks — terminals (background shells), tool calls
 * (workflow runs) and child sessions (subagents) — and emits the standard
 * updates around them: `terminal_update` / `terminal_output_chunk`,
 * `tool_call_update` with cancel capabilities, `subagent_update` with the
 * child's mirrored state. Nothing here talks to the backend on its own except
 * through the existing listener and cancel paths.
 *
 * A shell's output is the exception, by necessity: upstream puts a background
 * shell's output on the wire only with the task's end event, so while the
 * shell runs its output is read from the file the child process writes.
 */

import { open, type FileHandle } from "node:fs/promises";

import { RequestError } from "@agentclientprotocol/sdk/unstable";

import { enqueueSessionSend } from "../handlers/io.js";
import type { ClientLike } from "../remote/broadcast.js";
import type { ClientHandle } from "../remote/client-handle.js";
import type { ZcodeAcpServer } from "../server.js";
import { log, warn } from "../utils.js";
import { type ChildMirror, startChildMirror } from "./child-mirror.js";
import type { WireUpdate } from "./project.js";
import { type BackgroundWorkItem, emitV2, emitV2State } from "./state.js";

/** One tracked background task, in V2 terms. */
export interface BackgroundTask {
  zcodeSid: string;
  taskId: string;
  kind: "bash" | "subagent" | "workflow" | "other";
  /** The V2 handle of the work: terminal id, tool call id, or child session id. */
  terminalId?: string;
  toolCallId: string;
  childSessionId?: string;
  title: string;
  /** The first terminal or cancel claims the task before draining its output. */
  done?: boolean;
  /**
   * A subagent whose round ended while background work of its own still runs
   * (upstream 4.2 `parked`): the task itself has not ended — it stays listed
   * and cancellable.
   */
  parked?: boolean;
  /** Last output of a shell task (what a resume replays for it). */
  outputTail?: string;
  /** The last output snapshot upstream sent for a shell task, diffed against the next. */
  outputSnapshot?: string;
  /** Set after the final file drain, before the terminal's exit update. */
  outputClosed?: boolean;
  /** Set while a shell task's output file is being read as it grows. */
  tail?: OutputFileTail;
  mirror?: ChildMirror;
  /** The mirror's start, shared by everyone who asks for it at the same time. */
  mirrorStart?: Promise<ChildMirror>;
  /** A finished subagent's pending mirror release (it goes silent, still following the child); a resumed run cancels it. */
  mirrorRelease?: ReturnType<typeof setTimeout>;
}

/**
 * A live shell's output file, read as it grows: upstream's progress watcher
 * covers foreground runs alone, so the file the child process writes is the
 * only place a running shell's output exists before the task's end event.
 */
interface OutputFileTail {
  server: ZcodeAcpServer;
  path: string;
  /** Bytes of the file consumed so far — sent, or held in `pending`. */
  offset: number;
  /** The start of a UTF-8 sequence the last read cut; sent once it completes. */
  pending: Buffer;
  /** False until the first read chose where to start. */
  caughtUp: boolean;
  /** Bytes sent from the file; past zero the end event's tail is never sent. */
  sent: number;
  /** The read in flight; a second caller joins it instead of reading the same bytes twice. */
  busy?: Promise<boolean>;
  warned?: boolean;
}

/** taskId → task, per backend session. */
const tasks = new Map<string, Map<string, BackgroundTask>>();

/** Grace after a subagent finished before its transcript mirror is released (late rows). */
const MIRROR_RELEASE_MS = 3_000;

/** The `_meta.zcode` of a subagent's update: its task, and whether it waits on work of its own. */
function subagentMeta(
  task: BackgroundTask,
  extra: Record<string, unknown> = {},
): { zcode: Record<string, unknown> } {
  return {
    zcode: { taskId: task.taskId, ...(task.parked ? { parked: true } : {}), ...extra },
  };
}

/** How often a live shell's output file is read for what it gained. */
const OUTPUT_POLL_MS = 500;
/** What a first read goes back to at most: a shell first seen late shows its recent output, not its log. */
const OUTPUT_CATCHUP_BYTES = 64 * 1024;
/** Upper bound of one `terminal_output_chunk`, so a burst never becomes one huge frame. */
const OUTPUT_CHUNK_BYTES = 256 * 1024;
/** Reads at a task's end before its exit frame goes out; a flood at the very end is not waited on. */
const OUTPUT_FINAL_READS = 8;
/** What a resume replays for a shell's output. */
const OUTPUT_TAIL_CHARS = 8192;

export function backgroundTasksOf(zcodeSid: string): BackgroundTask[] {
  return [...(tasks.get(zcodeSid)?.values() ?? [])].filter((t) => !t.done);
}

/** The `background` list of a session (V2 `BackgroundWork`). */
export function backgroundItemsOf(zcodeSid: string): BackgroundWorkItem[] {
  return backgroundTasksOf(zcodeSid).flatMap((t): BackgroundWorkItem[] => {
    // Each piece of work is listed once: a shell is its terminal, a workflow
    // its tool call, a subagent its child session.
    if (t.kind === "bash" && t.terminalId) return [{ type: "terminal", terminalId: t.terminalId }];
    if (t.kind === "subagent" && t.childSessionId) {
      return [{ type: "subagent", sessionId: t.childSessionId }];
    }
    return [{ type: "tool_call", toolCallId: t.toolCallId }];
  });
}

function find(
  zcodeSid: string,
  predicate: (t: BackgroundTask) => boolean,
): BackgroundTask | undefined {
  return backgroundTasksOf(zcodeSid).find(predicate);
}

/** The task behind a `terminal/cancel` / `tool_call/cancel` target. */
export function taskForCancel(
  zcodeSid: string,
  target: { terminalId?: string; toolCallId?: string },
): BackgroundTask | undefined {
  return find(
    zcodeSid,
    (t) =>
      (target.terminalId !== undefined && t.terminalId === target.terminalId) ||
      (target.toolCallId !== undefined && t.toolCallId === target.toolCallId),
  );
}

/** The subagent task a child session id belongs to (child `session/cancel`). */
export function subagentTaskFor(
  zcodeSid: string,
  childSessionId: string,
): BackgroundTask | undefined {
  return find(zcodeSid, (t) => t.childSessionId === childSessionId);
}

/** Is this session id a child of some session this bridge serves? */
export function parentOfChild(
  childSessionId: string,
): { zcodeSid: string; task: BackgroundTask } | undefined {
  for (const [zcodeSid, byTask] of tasks) {
    for (const task of byTask.values()) {
      if (task.childSessionId === childSessionId) return { zcodeSid, task };
    }
  }
  return undefined;
}

function acpSidOf(server: ZcodeAcpServer, zcodeSid: string): string | undefined {
  try {
    return server.resolveAcpSid(zcodeSid);
  } catch {
    return undefined; // partial servers in tests
  }
}

function v1SubagentsClients(server: ZcodeAcpServer): ClientLike[] {
  return server.clients?.v1SubagentsClients?.() ?? [];
}

async function emit(server: ZcodeAcpServer, acpSid: string, update: WireUpdate): Promise<void> {
  await emitV2(server, acpSid, update);
}

/**
 * Emit a `subagent_update` on the parent session to BOTH V2 holders and any V1
 * client that advertised `clientCapabilities.subagents`.
 */
async function emitSubagentUpdate(
  server: ZcodeAcpServer,
  acpSid: string,
  update: WireUpdate,
): Promise<void> {
  if (server.v2?.held(server, acpSid)) {
    await emitV2(server, acpSid, update);
  }
  const v1Clients = v1SubagentsClients(server);
  if (v1Clients.length === 0) return;
  const aliases = server.sessionAliases?.(acpSid) ?? [acpSid];
  await Promise.allSettled(
    aliases.flatMap((alias) =>
      v1Clients.map((client) =>
        enqueueSessionSend(alias, () =>
          client.notify("session/update", { sessionId: alias, update }).catch((e: unknown) => {
            warn(`v1 subagent_update failed: ${e instanceof Error ? e.message : String(e)}`);
          }),
        ),
      ),
    ),
  );
}

/**
 * The child's transcript mirror, started once per task: a registration and a
 * resume landing at the same moment share the one start.
 */
function mirrorFor(
  server: ZcodeAcpServer,
  acpSid: string,
  task: BackgroundTask,
): Promise<ChildMirror> {
  const childSessionId = task.childSessionId!;
  if (!task.mirrorStart) {
    task.mirrorStart = startChildMirror(server, acpSid, childSessionId, (state) => {
      void emitSubagentUpdate(server, acpSid, {
        sessionUpdate: "subagent_update",
        sessionId: childSessionId,
        state: { state },
        _meta: subagentMeta(task),
      });
    }).then((mirror) => {
      task.mirror = mirror;
      return mirror;
    });
  }
  return task.mirrorStart;
}

/** Re-publish the session's `background` list (reported once, then always). */
async function publish(server: ZcodeAcpServer, zcodeSid: string): Promise<void> {
  const acpSid = acpSidOf(server, zcodeSid);
  if (!acpSid || !server.v2?.held(server, acpSid)) return;
  const state = server.v2.get(server, acpSid);
  state.background = backgroundItemsOf(zcodeSid);
  state.backgroundReported = true;
  await emitV2State(server, acpSid);
}

/** The kind of work a task is, from the listener's `session.updated` payload. */
function kindOf(payload: { taskKind?: string; childSessionId?: string }): BackgroundTask["kind"] {
  if (
    payload.taskKind === "subagent" ||
    payload.taskKind === "workflow" ||
    payload.taskKind === "bash"
  ) {
    return payload.taskKind;
  }
  // A subagent's spawn event names no taskKind — only the task event that
  // follows it does — but it is the one other carrier of a child session id,
  // and it reaches the wire FIRST (the child is ready before the Agent call
  // returns). Without this the task is filed as "other" for good.
  if (!payload.taskKind && payload.childSessionId) return "subagent";
  return "other";
}

/**
 * The V2 outcome of an upstream task status; undefined while the task is
 * still live. Upstream's terminal spellings go beyond failed/cancelled
 * (killed, stopped, lost, timed_out, …): anything not known to mean "live"
 * ends the item, so no status wording can strand it in the list.
 */
export function v2TaskOutcome(
  status: string | undefined,
): "completed" | "failed" | "cancelled" | undefined {
  switch (status) {
    case undefined:
    case "":
    case "pending":
    case "running":
      return undefined;
    case "completed":
      return "completed";
    case "cancelled":
    case "killed":
    case "stopped":
      return "cancelled";
    default:
      return "failed";
  }
}

/**
 * What a cumulative output snapshot adds over the previous one. Upstream's
 * tails are bounded windows over a growing stream: once the output outgrows
 * the window, the next snapshot no longer extends the last one — it has
 * scrolled past it — so the delta is the part after the longest overlap.
 */
export function snapshotDelta(previous: string | undefined, next: string): string {
  if (!previous) return next;
  if (next.startsWith(previous)) return next.slice(previous.length);
  if (previous.endsWith(next)) return "";
  const max = Math.min(previous.length, next.length);
  for (let size = max; size > 0; size--) {
    if (previous.endsWith(next.slice(0, size))) return next.slice(size);
  }
  return next;
}

/** What a `session.updated` task sighting carries that the V2 item reads. */
export interface TaskSighting {
  taskId: string;
  taskKind?: string;
  status?: string;
  description?: string;
  childSessionId?: string;
  background?: boolean;
  resumed?: boolean;
  parked?: boolean;
}

/**
 * The spawn event of a run SendMessage resumed (`SubagentSpawned
 * {background, resumed}`, written when the child is ready again). It is the
 * only start that run has — no `BackgroundTaskStarted` follows — and
 * upstream's task projection answers it by replacing the finished entry with
 * a running one in place (`applyResumedSubagentSpawned`).
 */
function isResumedSubagentSpawn(payload: TaskSighting): boolean {
  return payload.background === true && payload.resumed === true;
}

/**
 * A finished subagent runs again: back in the list under the card the
 * listener tracks now, its transcript mirror live again. The rows the mirror
 * holds stay — the resumed run continues the same child session — and they
 * are complete: a released mirror keeps following the child, because the
 * run's opening rows reach the bridge before its spawn event does.
 */
function reopenTask(
  task: BackgroundTask,
  payload: TaskSighting,
  toolCallId: string,
): BackgroundTask {
  if (task.mirrorRelease) clearTimeout(task.mirrorRelease);
  task.mirrorRelease = undefined;
  task.done = undefined;
  task.parked = undefined;
  task.tail = undefined;
  task.outputSnapshot = undefined;
  task.toolCallId = toolCallId;
  task.title = (payload.description ?? "").trim() || task.title;
  task.mirror?.resume();
  return task;
}

/**
 * A subagent parked, or picked its own work up again (upstream 4.2: its round
 * ended while background work of its own still runs; the task stays
 * `running`). The item stays listed and cancellable — only the flag changes,
 * and like upstream's v4 summary it rides every later update of the item.
 */
async function noteV2Parked(
  server: ZcodeAcpServer,
  zcodeSid: string,
  task: BackgroundTask,
  payload: TaskSighting,
): Promise<void> {
  // No flag is no news (upstream's merge keeps the value an update omits).
  if (payload.parked === undefined || Boolean(task.parked) === payload.parked) return;
  task.parked = payload.parked === true;
  // A terminal sighting's own update, which follows at once, says everything.
  if (v2TaskOutcome(payload.status) || task.kind !== "subagent" || !task.childSessionId) return;
  const acpSid = acpSidOf(server, zcodeSid);
  if (!acpSid) return;
  await emitSubagentUpdate(server, acpSid, {
    sessionUpdate: "subagent_update",
    sessionId: task.childSessionId,
    _meta: subagentMeta(task),
  });
}

/**
 * First sighting of a background task on a session a V2 connection holds:
 * announce it in its V2 form and list it. `payload` is the listener's
 * `session.updated` task status; `toolCallId` the card the listener tracks.
 * A subagent that runs again after it finished (SendMessage) is announced
 * and listed a second time, its transcript mirror back live.
 */
export async function noteV2TaskRegistered(
  server: ZcodeAcpServer,
  zcodeSid: string,
  payload: TaskSighting,
  toolCallId: string,
): Promise<void> {
  let byTask = tasks.get(zcodeSid);
  if (!byTask) {
    byTask = new Map();
    tasks.set(zcodeSid, byTask);
  }
  let task = byTask.get(payload.taskId);
  let resumed = false;
  if (task) {
    if (!task.done || !isResumedSubagentSpawn(payload)) {
      await noteV2Parked(server, zcodeSid, task, payload);
      return;
    }
    task = reopenTask(task, payload, toolCallId);
    resumed = true;
  } else {
    const kind = kindOf(payload);
    task = {
      zcodeSid,
      taskId: payload.taskId,
      kind,
      toolCallId,
      title: (payload.description ?? "").trim(),
      ...(payload.childSessionId ? { childSessionId: payload.childSessionId } : {}),
      ...(payload.parked ? { parked: true } : {}),
    };
    // A shell the listener tracks under its launch card: the terminal is that card.
    if (kind === "bash" || kind === "other") task.terminalId = toolCallId;
    byTask.set(payload.taskId, task);
  }
  const kind = task.kind;
  const acpSid = acpSidOf(server, zcodeSid);
  const v2Held = Boolean(acpSid && server.v2?.held(server, acpSid));
  const v1Sub = v1SubagentsClients(server).length > 0;
  if (!acpSid || (!v2Held && !v1Sub)) return;

  if (v2Held && task.terminalId) {
    await emit(server, acpSid, {
      sessionUpdate: "terminal_update",
      terminalId: task.terminalId,
      output: { data: "" },
      capabilities: { cancel: {} },
      _meta: { zcode: { taskId: task.taskId, title: task.title } },
    });
  }
  if (kind === "subagent" && task.childSessionId) {
    await emitSubagentUpdate(server, acpSid, {
      sessionUpdate: "subagent_update",
      sessionId: task.childSessionId,
      title: task.title || "Subagent",
      capabilities: { cancel: {} },
      state: { state: "running" },
      // The listener's task id (a workflow run's is its run id): the one
      // link between a V2 item and the task the hub's workflow routes name.
      // `resumed` marks the announcement of an item that had finished: what
      // the client held for it is superseded, the transcript follows again.
      _meta: subagentMeta(task, resumed ? { resumed: true } : {}),
    });
    const mirror = await mirrorFor(server, acpSid, task);
    // A mirror that kept the earlier run's rows re-sends them: the
    // announcement above is a client's signal to clear the child transcript.
    if (resumed) await mirror.replayHeld();
  }
  if (v2Held && (kind === "workflow" || (kind !== "bash" && kind !== "subagent"))) {
    await emit(server, acpSid, {
      sessionUpdate: "tool_call_update",
      toolCallId: task.toolCallId,
      status: "in_progress",
      capabilities: { cancel: {} },
      _meta: { zcode: { taskId: task.taskId, title: task.title } },
    });
  }
  if (v2Held) {
    await publish(server, zcodeSid);
  }
  log(`  [v2] background task listed: ${payload.taskId.slice(-12)} (${kind})`);
}

// ---------- a running shell's output file ----------

/**
 * How many leading bytes of `buffer` end complete UTF-8 sequences. A read can
 * stop inside a multi-byte character; its unfinished tail waits for the next
 * read instead of going out as a broken one.
 */
export function completeUtf8Prefix(buffer: Buffer): number {
  const end = buffer.length;
  for (let back = 1; back <= 3 && back <= end; back++) {
    const byte = buffer[end - back]!;
    if ((byte & 0xc0) === 0x80) continue; // a continuation byte: the lead is further back
    const width = byte < 0x80 || byte >= 0xf8 ? 1 : byte < 0xe0 ? 2 : byte < 0xf0 ? 3 : 4;
    return back < width ? end - back : end;
  }
  return end;
}

/** The output a resume replays for a shell: the last stretch of what it wrote. */
function keepOutputTail(previous: string | undefined, delta: string): string {
  const kept = (previous ?? "") + delta;
  if (kept.length <= OUTPUT_TAIL_CHARS) return kept;
  const cut = kept.slice(-OUTPUT_TAIL_CHARS);
  // A low surrogate first is one half of a pair the cut took the other half of.
  const first = cut.charCodeAt(0);
  return first >= 0xdc00 && first <= 0xdfff ? cut.slice(1) : cut;
}

let outputPoll: ReturnType<typeof setInterval> | undefined;

function ensureOutputPoll(): void {
  if (outputPoll) return;
  outputPoll = setInterval(() => {
    void pollOutputFiles().catch((e: unknown) =>
      warn(`  [v2] shell output poll failed: ${e instanceof Error ? e.message : String(e)}`),
    );
  }, OUTPUT_POLL_MS);
  outputPoll.unref?.();
}

function stopOutputPoll(): void {
  if (outputPoll) clearInterval(outputPoll);
  outputPoll = undefined;
}

/**
 * The file a live shell writes its output to — every task event names it.
 * From here on the file is read while the task runs, whether or not a V2
 * connection holds the session: the tail a resume replays stays current for
 * a late joiner, and the chunks go out to whoever holds the session then.
 */
export function noteV2OutputFile(
  server: ZcodeAcpServer,
  zcodeSid: string,
  taskId: string,
  path: string | undefined,
): void {
  const task = tasks.get(zcodeSid)?.get(taskId);
  if (!task || task.done || !task.terminalId || !path || task.tail) return;
  task.tail = { server, path, offset: 0, pending: Buffer.alloc(0), caughtUp: false, sent: 0 };
  ensureOutputPoll();
  log(`  [v2] shell output watched: ${path}`);
}

/**
 * One pass over every live shell's output file: what each gained since its
 * last read goes out as a chunk. Runs on a timer while any shell is live.
 */
export async function pollOutputFiles(): Promise<void> {
  let live = false;
  for (const byTask of tasks.values()) {
    for (const task of byTask.values()) {
      if (!task.tail || task.done) continue;
      live = true;
      await pumpOutputFile(task);
    }
  }
  if (!live) stopOutputPoll();
}

/**
 * Read what a shell's output file gained, as one bounded chunk. Resolves true
 * once nothing is left to read.
 */
function pumpOutputFile(task: BackgroundTask): Promise<boolean> {
  const tail = task.tail;
  if (!tail) return Promise.resolve(true);
  if (tail.busy) return tail.busy;
  tail.busy = readOutputFile(task, tail).finally(() => {
    tail.busy = undefined;
  });
  return tail.busy;
}

async function readOutputFile(task: BackgroundTask, tail: OutputFileTail): Promise<boolean> {
  let handle: FileHandle;
  try {
    handle = await open(tail.path, "r");
  } catch (e) {
    return noteOutputFileError(tail, e);
  }
  try {
    const { size } = await handle.stat();
    // Shorter than what was read already: rewritten in place, so its content is new output.
    if (size < tail.offset) {
      tail.offset = 0;
      tail.pending = Buffer.alloc(0);
    }
    if (!tail.caughtUp) {
      tail.caughtUp = true;
      tail.offset = await catchUpOffset(handle, size);
    }
    if (size <= tail.offset) return true;
    const length = Math.min(size - tail.offset, OUTPUT_CHUNK_BYTES);
    const buffer = Buffer.allocUnsafe(length);
    let read = 0;
    while (read < length) {
      const { bytesRead } = await handle.read(buffer, read, length - read, tail.offset + read);
      if (bytesRead === 0) break;
      read += bytesRead;
    }
    tail.offset += read;
    // The task may have ended while the read was out: no output after its exit frame.
    if (task.tail === tail) {
      await sendOutputFile(task, tail, Buffer.concat([tail.pending, buffer.subarray(0, read)]));
    }
    return tail.offset >= size;
  } catch (e) {
    return noteOutputFileError(tail, e);
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * Where the first read of an already long output file starts: far enough back
 * to show recent output, never mid-line.
 */
async function catchUpOffset(handle: FileHandle, size: number): Promise<number> {
  if (size <= OUTPUT_CATCHUP_BYTES) return 0;
  const start = size - OUTPUT_CATCHUP_BYTES;
  const probe = Buffer.allocUnsafe(4096);
  await handle.read(probe, 0, probe.length, start);
  const newline = probe.indexOf(0x0a);
  let at = newline >= 0 ? newline + 1 : 0;
  // No line start near enough: the next character boundary will do.
  while (at < probe.length && (probe[at]! & 0xc0) === 0x80) at++;
  return start + at;
}

function noteOutputFileError(tail: OutputFileTail, e: unknown): boolean {
  const code = (e as NodeJS.ErrnoException | undefined)?.code;
  // Not there is the ordinary case: a shell that has not written yet, or whose file was cleaned up.
  if (code !== "ENOENT" && !tail.warned) {
    tail.warned = true;
    warn(`  [v2] shell output ${tail.path}: ${e instanceof Error ? e.message : String(e)}`);
  }
  return true;
}

async function sendOutputFile(
  task: BackgroundTask,
  tail: OutputFileTail,
  buffer: Buffer,
): Promise<void> {
  const end = completeUtf8Prefix(buffer);
  tail.pending = Buffer.from(buffer.subarray(end));
  const delta = buffer.subarray(0, end);
  if (delta.length === 0) return;
  tail.sent += delta.length;
  task.outputTail = keepOutputTail(task.outputTail, delta.toString("utf8"));
  const acpSid = acpSidOf(tail.server, task.zcodeSid);
  if (!acpSid || !tail.server.v2?.held(tail.server, acpSid)) return;
  await emit(tail.server, acpSid, {
    sessionUpdate: "terminal_output_chunk",
    terminalId: task.terminalId!,
    data: delta.toString("base64"),
  });
}

/**
 * The last of a shell's output: its file read to the end before the update
 * that retires the terminal.
 */
export async function flushV2OutputFile(zcodeSid: string, taskId: string): Promise<void> {
  const task = tasks.get(zcodeSid)?.get(taskId);
  if (!task?.tail) return;
  for (let reads = 0; reads < OUTPUT_FINAL_READS; reads++) {
    if (await pumpOutputFile(task)) break;
  }
}

/**
 * Whether a shell's output came from its file. The end event's tail is the
 * head of that same file: sent once the file was read, it would repeat output
 * the client already has.
 */
export function streamedFromOutputFile(zcodeSid: string, taskId: string): boolean {
  return (tasks.get(zcodeSid)?.get(taskId)?.tail?.sent ?? 0) > 0;
}

/**
 * A shell task's output as upstream last reported it: a CUMULATIVE snapshot
 * (`outputTail` / `stdoutTail` / `stderrTail` of a task event), not a delta.
 * Only the part newer than the last snapshot goes out as a chunk, and the
 * tail a resume replays is kept whether or not a V2 connection is held. The
 * path for a shell whose output file could not be read (ADR-0039 B6).
 */
export async function noteV2TerminalOutput(
  server: ZcodeAcpServer,
  zcodeSid: string,
  taskId: string,
  snapshot: string | undefined,
): Promise<void> {
  const task = tasks.get(zcodeSid)?.get(taskId);
  if (!task?.terminalId || task.outputClosed || !snapshot) return;
  // A cancel can claim the exit while an earlier end event awaits the same
  // read. Its fallback is due after that read. Progress arriving mid-drain
  // must not get ahead of the file.
  if (task.done && task.tail?.busy) return;
  const delta = snapshotDelta(task.outputSnapshot, snapshot);
  task.outputSnapshot = snapshot;
  if (!delta) return;
  task.outputTail = keepOutputTail(task.outputTail, delta);
  const acpSid = acpSidOf(server, zcodeSid);
  if (!acpSid || !server.v2?.held(server, acpSid)) return;
  await emit(server, acpSid, {
    sessionUpdate: "terminal_output_chunk",
    terminalId: task.terminalId,
    data: Buffer.from(delta, "utf8").toString("base64"),
  });
}

/**
 * The task ended (completed / failed / cancelled): a shell's remaining output
 * first, then its final update, then it leaves the list. Idempotent — the
 * listener may see a terminal status twice.
 */
export async function noteV2TaskTerminal(
  server: ZcodeAcpServer,
  zcodeSid: string,
  taskId: string,
  status: "completed" | "failed" | "cancelled",
  exitCode?: number,
): Promise<void> {
  const task = tasks.get(zcodeSid)?.get(taskId);
  if (!task || task.done) return;
  // Marked before the first await: a cancel and the end event may both land here.
  task.done = true;
  task.parked = undefined;
  await flushV2OutputFile(zcodeSid, taskId);
  if (task.terminalId) task.outputClosed = true;
  task.tail = undefined;
  const acpSid = acpSidOf(server, zcodeSid);
  const v2Held = Boolean(acpSid && server.v2?.held(server, acpSid));
  const v1Sub = v1SubagentsClients(server).length > 0;
  if (!acpSid || (!v2Held && !v1Sub)) return;
  const stopReason =
    status === "completed" ? "end_turn" : status === "cancelled" ? "cancelled" : "error";
  if (v2Held && task.terminalId) {
    await emit(server, acpSid, {
      sessionUpdate: "terminal_update",
      terminalId: task.terminalId,
      exitStatus: { ...(exitCode === undefined ? {} : { exitCode }) },
      capabilities: null,
      _meta: { zcode: { taskId, status } },
    });
  }
  if (task.kind === "subagent" && task.childSessionId) {
    await emitSubagentUpdate(server, acpSid, {
      sessionUpdate: "subagent_update",
      sessionId: task.childSessionId,
      capabilities: null,
      state: {
        state: "idle",
        stopReason,
        ...(status === "failed" ? { error: { message: "subagent failed" } } : {}),
      },
    });
  }
  if (v2Held && (task.kind === "workflow" || (!task.terminalId && task.kind !== "subagent"))) {
    await emit(server, acpSid, {
      sessionUpdate: "tool_call_update",
      toolCallId: task.toolCallId,
      status:
        status === "completed" ? "completed" : status === "cancelled" ? "cancelled" : "failed",
      capabilities: null,
    });
  }
  if (v2Held) {
    await publish(server, zcodeSid);
  }
  // Late rows of a finished child still go out for a moment — until the
  // release, or a resumed run that takes the mirror back (reopenTask). A
  // released mirror goes silent but keeps following the child: the next
  // run's opening rows reach the bridge before its spawn event does, and
  // they belong to the transcript the reopened item replays.
  const mirror = task.mirror;
  if (mirror) {
    task.mirrorRelease = setTimeout(() => {
      task.mirrorRelease = undefined;
      mirror.release();
    }, MIRROR_RELEASE_MS);
    task.mirrorRelease.unref?.();
  }
}

/** Forget a session's tasks (the conversation closed). */
export function forgetBackground(zcodeSid: string): void {
  for (const task of tasks.get(zcodeSid)?.values() ?? []) {
    if (task.mirrorRelease) clearTimeout(task.mirrorRelease);
    task.mirror?.stop();
    task.tail = undefined;
  }
  tasks.delete(zcodeSid);
}

/** Test seam. */
export function resetBackgroundForTests(): void {
  for (const byTask of tasks.values()) {
    for (const task of byTask.values()) {
      if (task.mirrorRelease) clearTimeout(task.mirrorRelease);
      task.mirror?.stop();
      task.tail = undefined;
    }
  }
  tasks.clear();
  stopOutputPoll();
}

// ---------- cancel + resume ----------

/**
 * Stop one background item (V2 `terminal/cancel` / `tool_call/cancel` /
 * a child's `session/cancel`): the existing per-task cancel path. The
 * request answers once accepted; the final update confirms it. Unknown or
 * already finished work answers -32602 (V2 contract).
 */
export async function cancelV2Background(
  server: ZcodeAcpServer,
  target: { terminalId?: string; toolCallId?: string; childSessionId?: string },
  sessionHint?: string,
): Promise<void> {
  const { cancelBackgroundTask } = await import("../handlers/extensions.js");
  // A terminal / tool call is addressed with its session; a child session id
  // is searched across the sessions this bridge serves.
  const scopes: Array<[string, Map<string, BackgroundTask>]> = [];
  if (sessionHint) {
    const zcodeSid = server.resolveSid(sessionHint) ?? sessionHint;
    const byTask = tasks.get(zcodeSid);
    if (byTask) scopes.push([zcodeSid, byTask]);
  } else {
    scopes.push(...tasks);
  }
  for (const [zcodeSid, byTask] of scopes) {
    for (const task of byTask.values()) {
      if (task.done) continue;
      const hit =
        (target.terminalId !== undefined && task.terminalId === target.terminalId) ||
        (target.toolCallId !== undefined && task.toolCallId === target.toolCallId) ||
        (target.childSessionId !== undefined && task.childSessionId === target.childSessionId);
      if (!hit) continue;
      const acpSid = acpSidOf(server, zcodeSid);
      if (!acpSid) break;
      await cancelBackgroundTask(server, { sessionId: acpSid, taskId: task.taskId });
      return;
    }
  }
  throw new RequestError(-32602, "no such background work: unknown, or already finished");
}

/**
 * The current state of every listed item, for the connection that just
 * resumed (V2 resume rules): a shell's output tail, a workflow still running,
 * a subagent's transcript so far. A late joiner or a reconnecting client gets
 * what it missed; the other holders are live on the same session already and
 * are left alone — a replay goes to the connection that asked, never around.
 */
export async function replayBackground(
  server: ZcodeAcpServer,
  acpSid: string,
  handle: ClientHandle,
): Promise<void> {
  const zcodeSid = server.resolveSid(acpSid) ?? acpSid;
  const live = backgroundTasksOf(zcodeSid);
  // A subagent with no mirror yet gets one first: its topic snapshot then
  // reaches every holder, this connection included.
  for (const task of live) {
    if (task.kind === "subagent" && task.childSessionId) {
      await mirrorFor(server, acpSid, task);
    }
  }
  // Issued back to back, never awaited in between: a live frame landing
  // mid-replay would otherwise interleave with the rows it re-sends.
  const sends: Promise<void>[] = [];
  const send = (sessionId: string, update: WireUpdate) => {
    sends.push(
      handle.notify("session/update", { sessionId, update }).catch((e: unknown) => {
        warn(
          `v2 replay to client failed (${update.sessionUpdate}): ${
            e instanceof Error ? e.message : String(e)
          }`,
        );
      }),
    );
  };
  for (const task of live) {
    if (task.terminalId) {
      send(acpSid, {
        sessionUpdate: "terminal_update",
        terminalId: task.terminalId,
        output: { data: task.outputTail ?? "" },
        capabilities: { cancel: {} },
        _meta: { zcode: { taskId: task.taskId, title: task.title, replayed: true } },
      });
    }
    if (task.kind === "subagent" && task.childSessionId) {
      // The announcement precedes the transcript (a client clears what it
      // held for the child on it). A mirror started just above has no rows
      // yet — its snapshot follows on its own.
      send(acpSid, {
        sessionUpdate: "subagent_update",
        sessionId: task.childSessionId,
        title: task.title || "Subagent",
        capabilities: { cancel: {} },
        state: { state: task.mirror?.state ?? "running" },
        _meta: subagentMeta(task, { replayed: true }),
      });
      for (const update of task.mirror?.replayRows() ?? []) send(task.childSessionId, update);
      if (task.mirror) send(task.childSessionId, task.mirror.stateUpdate());
    } else if (!task.terminalId) {
      send(acpSid, {
        sessionUpdate: "tool_call_update",
        toolCallId: task.toolCallId,
        status: "in_progress",
        capabilities: { cancel: {} },
        _meta: { zcode: { taskId: task.taskId, title: task.title, replayed: true } },
      });
    }
  }
  await Promise.allSettled(sends);
  const state = server.v2.get(server, acpSid);
  state.background = backgroundItemsOf(zcodeSid);
  state.backgroundReported = true;
}

/**
 * Replay live subagents for a V1 client that advertised
 * `clientCapabilities.subagents` (Zed PR #67291+). Must run AFTER the
 * `session/load` response resolves — during pre-response replay, Zed strips
 * `state` and `capabilities` from `subagent_update`.
 */
export async function replayV1Subagents(
  server: ZcodeAcpServer,
  acpSid: string,
  client: ClientLike,
): Promise<void> {
  if (!server.clients?.advertisesSubagents?.(client)) return;
  const zcodeSid = server.resolveSid(acpSid) ?? acpSid;
  const live = backgroundTasksOf(zcodeSid).filter((t) => t.kind === "subagent" && t.childSessionId);
  if (live.length === 0) return;
  for (const task of live) {
    await mirrorFor(server, acpSid, task);
  }
  const sends: Promise<void>[] = [];
  const send = (sessionId: string, update: unknown) => {
    sends.push(
      enqueueSessionSend(sessionId, () =>
        client.notify("session/update", { sessionId, update }).catch((e: unknown) => {
          warn(`v1 subagent replay failed: ${e instanceof Error ? e.message : String(e)}`);
        }),
      ),
    );
  };
  for (const task of live) {
    // Re-check liveness after awaiting mirrorFor: the task may have ended mid-await.
    if (task.done) continue;
    const childId = task.childSessionId!;
    send(acpSid, {
      sessionUpdate: "subagent_update",
      sessionId: childId,
      title: task.title || "Subagent",
      capabilities: { cancel: {} },
      state: { state: task.mirror?.state ?? "running" },
      _meta: subagentMeta(task, { replayed: true }),
    });
    for (const update of task.mirror?.replayRowsV1() ?? []) {
      send(childId, update);
    }
  }
  await Promise.allSettled(sends);
}
