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
 */

import type { ZcodeAcpServer } from "../server.js";
import { log, warn } from "../utils.js";
import type { ClientHandle } from "../remote/client-handle.js";
import { startChildMirror, type ChildMirror } from "./child-mirror.js";
import { RequestError } from "@agentclientprotocol/sdk/unstable";
import type { WireUpdate } from "./project.js";
import { emitV2, emitV2State, type BackgroundWorkItem } from "./state.js";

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
  /** Set once its terminal update went out (the item left the list). */
  done?: boolean;
  /** Last output of a shell task (what a resume replays for it). */
  outputTail?: string;
  mirror?: ChildMirror;
  /** The mirror's start, shared by everyone who asks for it at the same time. */
  mirrorStart?: Promise<ChildMirror>;
}

/** taskId → task, per backend session. */
const tasks = new Map<string, Map<string, BackgroundTask>>();

/** Grace after a subagent finished before its transcript mirror is released (late rows). */
const MIRROR_RELEASE_MS = 3_000;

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

async function emit(server: ZcodeAcpServer, acpSid: string, update: WireUpdate): Promise<void> {
  await emitV2(server, acpSid, update);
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
      void emit(server, acpSid, {
        sessionUpdate: "subagent_update",
        sessionId: childSessionId,
        state: { state },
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

/**
 * First sighting of a background task on a session a V2 connection holds:
 * announce it in its V2 form and list it. `payload` is the listener's
 * `session.updated` task status; `toolCallId` the card the listener tracks.
 */
export async function noteV2TaskRegistered(
  server: ZcodeAcpServer,
  zcodeSid: string,
  payload: {
    taskId: string;
    taskKind?: string;
    description?: string;
    childSessionId?: string;
  },
  toolCallId: string,
): Promise<void> {
  let byTask = tasks.get(zcodeSid);
  if (!byTask) {
    byTask = new Map();
    tasks.set(zcodeSid, byTask);
  }
  if (byTask.has(payload.taskId)) return;
  const kind =
    payload.taskKind === "subagent" ||
    payload.taskKind === "workflow" ||
    payload.taskKind === "bash"
      ? payload.taskKind
      : "other";
  const task: BackgroundTask = {
    zcodeSid,
    taskId: payload.taskId,
    kind,
    toolCallId,
    title: (payload.description ?? "").trim(),
    ...(payload.childSessionId ? { childSessionId: payload.childSessionId } : {}),
  };
  // A shell the listener tracks under its launch card: the terminal is that card.
  if (kind === "bash" || kind === "other") task.terminalId = toolCallId;
  byTask.set(payload.taskId, task);
  const acpSid = acpSidOf(server, zcodeSid);
  if (!acpSid || !server.v2?.held(server, acpSid)) return;

  if (task.terminalId) {
    await emit(server, acpSid, {
      sessionUpdate: "terminal_update",
      terminalId: task.terminalId,
      output: { data: "" },
      capabilities: { cancel: {} },
      _meta: { zcode: { taskId: task.taskId, title: task.title } },
    });
  }
  if (kind === "subagent" && task.childSessionId) {
    await emit(server, acpSid, {
      sessionUpdate: "subagent_update",
      sessionId: task.childSessionId,
      title: task.title || "Subagent",
      capabilities: { cancel: {} },
      state: { state: "running" },
    });
    await mirrorFor(server, acpSid, task);
  }
  if (kind === "workflow" || (kind !== "bash" && kind !== "subagent")) {
    await emit(server, acpSid, {
      sessionUpdate: "tool_call_update",
      toolCallId: task.toolCallId,
      status: "in_progress",
      capabilities: { cancel: {} },
    });
  }
  await publish(server, zcodeSid);
  log(`  [v2] background task listed: ${payload.taskId.slice(-12)} (${kind})`);
}

/** A shell task produced output (already diffed by the listener). */
export async function noteV2TerminalOutput(
  server: ZcodeAcpServer,
  zcodeSid: string,
  taskId: string,
  delta: string,
): Promise<void> {
  const task = tasks.get(zcodeSid)?.get(taskId);
  const acpSid = acpSidOf(server, zcodeSid);
  if (!task?.terminalId) return;
  task.outputTail = ((task.outputTail ?? "") + delta).slice(-8192);
  if (!acpSid || !server.v2?.held(server, acpSid)) return;
  await emit(server, acpSid, {
    sessionUpdate: "terminal_output_chunk",
    terminalId: task.terminalId,
    data: Buffer.from(delta, "utf8").toString("base64"),
  });
}

/**
 * The task ended (completed / failed / cancelled): its final update, then it
 * leaves the list. Idempotent — the listener may see a terminal status twice.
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
  task.done = true;
  const acpSid = acpSidOf(server, zcodeSid);
  if (!acpSid || !server.v2?.held(server, acpSid)) return;
  const stopReason =
    status === "completed" ? "end_turn" : status === "cancelled" ? "cancelled" : "error";
  if (task.terminalId) {
    await emit(server, acpSid, {
      sessionUpdate: "terminal_update",
      terminalId: task.terminalId,
      exitStatus: { ...(exitCode === undefined ? {} : { exitCode }) },
      capabilities: null,
      _meta: { zcode: { taskId, status } },
    });
  }
  if (task.kind === "subagent" && task.childSessionId) {
    await emit(server, acpSid, {
      sessionUpdate: "subagent_update",
      sessionId: task.childSessionId,
      state: {
        state: "idle",
        stopReason,
        ...(status === "failed" ? { error: { message: "subagent failed" } } : {}),
      },
    });
  }
  if (task.kind === "workflow" || (!task.terminalId && task.kind !== "subagent")) {
    await emit(server, acpSid, {
      sessionUpdate: "tool_call_update",
      toolCallId: task.toolCallId,
      status:
        status === "completed" ? "completed" : status === "cancelled" ? "cancelled" : "failed",
      capabilities: null,
    });
  }
  await publish(server, zcodeSid);
  // Late rows of a finished child still arrive for a moment.
  const mirror = task.mirror;
  if (mirror) {
    setTimeout(() => mirror.stop(), MIRROR_RELEASE_MS).unref?.();
  }
}

/** Forget a session's tasks (the conversation closed). */
export function forgetBackground(zcodeSid: string): void {
  for (const task of tasks.get(zcodeSid)?.values() ?? []) task.mirror?.stop();
  tasks.delete(zcodeSid);
}

/** Test seam. */
export function resetBackgroundForTests(): void {
  for (const byTask of tasks.values()) for (const task of byTask.values()) task.mirror?.stop();
  tasks.clear();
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
      });
      for (const update of task.mirror?.replayRows() ?? []) send(task.childSessionId, update);
      if (task.mirror) send(task.childSessionId, task.mirror.stateUpdate());
    } else if (!task.terminalId) {
      send(acpSid, {
        sessionUpdate: "tool_call_update",
        toolCallId: task.toolCallId,
        status: "in_progress",
        capabilities: { cancel: {} },
      });
    }
  }
  await Promise.allSettled(sends);
  const state = server.v2.get(server, acpSid);
  state.background = backgroundItemsOf(zcodeSid);
  state.backgroundReported = true;
}
