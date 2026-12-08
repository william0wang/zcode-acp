/**
 * Subagent child transcript on the V2 face (ADR-0039 B6).
 *
 * A subagent runs as its own backend session. The legacy event stream does
 * not serve child sessions (`session/subscribe` answers "runtime not ready"),
 * but their v4 conversation topic does: a snapshot of display rows, then
 * row-level deltas. This mirror subscribes to the child's topic while a V2
 * connection holds the PARENT session and translates the rows into V2
 * updates addressed to the child's session id — a read-only live transcript
 * the client shows next to the parent's. It is history plus live text: no
 * prompts, no asks (the parent owns those).
 */

import type * as acp from "@agentclientprotocol/sdk/unstable";

import { enqueueSessionSend } from "../handlers/io.js";
import type { ZcodeAcpServer } from "../server.js";
import { warn } from "../utils.js";
import type { WireUpdate } from "./project.js";
import { ensureV4Conversation, onV4Frames } from "./queue.js";
import { type BackgroundWorkItem, emitV2Child } from "./state.js";

/** One display row of the v4 conversation projection (fields this mirror reads). */
interface Row {
  rowId: number;
  kind: string;
  entityId?: string;
  toolCallId?: string;
  toolName?: string;
  status?: string;
  text?: string;
  input?: unknown;
  inputText?: string;
  output?: unknown;
  state?: string;
  endedAt?: number;
}

/** Per-row bookkeeping: what was already emitted, and whether its text streamed. */
interface RowTrack {
  kind: string;
  entityId: string;
  streamed: boolean;
  complete: boolean;
  /** What clients hold for this row: its text, or a tool call's last update. */
  text?: string;
  tool?: WireUpdate;
}

// Rows a replay re-sends at most (the tail; a subagent's whole life is not
// a phone sheet's business).
const MAX_REPLAY_ROWS = 2000;

/** Backend tool-row status → V2 ToolCallStatus. */
function toolStatusOf(status: string | undefined): string {
  switch (status) {
    case "inputStreaming":
      return "pending";
    case "running":
      return "in_progress";
    case "success":
      return "completed";
    case "error":
    case "failed":
      return "failed";
    case "cancelled":
    case "canceled":
      return "cancelled";
    default:
      return status ?? "in_progress";
  }
}

/** The tool result as client content. */
function outputContent(output: unknown): unknown[] {
  if (output === undefined || output === null) return [];
  if (typeof output === "string") {
    return output ? [{ type: "content", content: { type: "text", text: output } }] : [];
  }
  return [{ type: "content", content: { type: "text", text: JSON.stringify(output, null, 2) } }];
}

/** The row kinds this mirror turns into updates. */
function isProjected(kind: string): boolean {
  return (
    kind === "userInput" || kind === "assistantText" || kind === "reasoning" || kind === "toolCall"
  );
}

/** A snapshot's tool row as the update a client holds for it. */
function snapshotToolUpdate(row: Row): WireUpdate {
  const final = row.endedAt !== undefined || row.output !== undefined;
  return {
    sessionUpdate: "tool_call_update",
    toolCallId: row.toolCallId ?? row.entityId ?? `row_${row.rowId}`,
    name: row.toolName ?? null,
    title: row.toolName ?? null,
    status: toolStatusOf(row.status),
    ...(row.input !== undefined ? { rawInput: row.input } : {}),
    ...(final
      ? { rawOutput: row.output ?? null, content: outputContent(row.output) as never }
      : {}),
  };
}

/**
 * Project one V2 child-session update onto the ACP V1 schema for V1 clients
 * advertising `clientCapabilities.subagents`:
 * - Whole messages (`user_message` / `agent_message` / `agent_thought`) become
 *   their V1 `*_chunk` equivalents (empty entity-first headers are dropped).
 * - First sighting of a `toolCallId` emits `tool_call` (required in V1); later
 *   updates for the same id emit `tool_call_update`.
 * - Child `state_update` is V2-only and dropped (V1 receives child state on
 *   the parent's `subagent_update.state`).
 */
export function projectChildUpdateToV1(
  update: WireUpdate,
  seenToolCalls: Set<string>,
): acp.SessionUpdate | null {
  switch (update.sessionUpdate) {
    case "user_message":
    case "agent_message":
    case "agent_thought": {
      const blocks = Array.isArray(update.content) ? update.content : [];
      const text = blocks
        .flatMap((b) =>
          b && typeof b === "object" && (b as { type?: unknown }).type === "text"
            ? [String((b as { text?: unknown }).text ?? "")]
            : [],
        )
        .join("");
      if (!text) return null;
      const sessionUpdate =
        update.sessionUpdate === "user_message"
          ? "user_message_chunk"
          : update.sessionUpdate === "agent_message"
            ? "agent_message_chunk"
            : "agent_thought_chunk";
      return {
        sessionUpdate,
        ...(typeof update.messageId === "string" ? { messageId: update.messageId } : {}),
        content: { type: "text", text },
      };
    }
    case "user_message_chunk":
    case "agent_message_chunk":
    case "agent_thought_chunk":
      return update as unknown as acp.SessionUpdate;
    case "tool_call_update": {
      const toolCallId = String(update.toolCallId ?? "");
      if (!toolCallId) return null;
      if (!seenToolCalls.has(toolCallId)) {
        seenToolCalls.add(toolCallId);
        const name = typeof update.name === "string" && update.name ? update.name : undefined;
        const title =
          (typeof update.title === "string" && update.title ? update.title : undefined) ??
          name ??
          "Tool";
        return {
          sessionUpdate: "tool_call",
          toolCallId,
          title,
          ...(name ? { name } : {}),
          kind: "other",
          status: (typeof update.status === "string"
            ? update.status
            : "pending") as acp.ToolCallStatus,
          ...(update.rawInput !== undefined ? { rawInput: update.rawInput } : {}),
          ...(update.rawOutput !== undefined ? { rawOutput: update.rawOutput } : {}),
          ...(Array.isArray(update.content)
            ? { content: update.content as acp.ToolCallContent[] }
            : {}),
          ...(update._meta ? { _meta: update._meta as Record<string, unknown> } : {}),
        };
      }
      return update as unknown as acp.SessionUpdate;
    }
    case "state_update":
      return null;
    default:
      return null;
  }
}

export class ChildMirror {
  private readonly rows = new Map<number, RowTrack>();
  /** Row ids in first-seen order — the order a replay re-sends them in. */
  private readonly order: number[] = [];
  /** Tool calls already announced via V1 `tool_call` on the live V1 stream. */
  private readonly v1SeenTools = new Set<string>();
  private unsubscribe?: () => void;
  private stopped = false;
  /** The child's phase, mirrored into the parent's `subagent_update.state`. */
  state: "idle" | "running" = "running";

  constructor(
    private readonly server: ZcodeAcpServer,
    /** The ACP session id of the PARENT as the V2 connection knows it. */
    readonly parentAcpSid: string,
    readonly childSessionId: string,
    private readonly emitState: (state: "idle" | "running") => void,
  ) {}

  async start(): Promise<void> {
    this.unsubscribe = onV4Frames(this.childSessionId, (frame) => this.onFrame(frame));
    await ensureV4Conversation(this.server, this.childSessionId).catch(() => undefined);
  }

  stop(): void {
    this.stopped = true;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  /**
   * Go silent for a finished child, but keep following its topic. A run
   * SendMessage resumes opens on the child's topic BEFORE the bridge has
   * worked the spawn event through (`SubagentSpawned {background, resumed}`
   * arrives on the parent's stream, behind the listener's own handling) and
   * takes the mirror back: those opening rows — the message that resumed the
   * agent, its first reply — are tracked here, unheard by any client, and
   * `replayHeld()` sends them once the run is announced. A mirror that
   * dropped its frames there lost them for good: the topic stays subscribed,
   * so no snapshot ever re-sent them. Only `stop()` drops the frames.
   */
  release(): void {
    this.stopped = true;
  }

  /**
   * Back to live for a run SendMessage resumed (upstream writes
   * `SubagentSpawned {background, resumed}` when the child is ready again):
   * the child session is the same, and the rows it wrote since the release
   * were followed. A topic whose subscription died with the backend is
   * ensured again — the fresh snapshot then re-sends the history.
   */
  resume(): void {
    if (!this.unsubscribe) return; // stopped for good: the conversation closed
    this.stopped = false;
    this.state = "running";
    void ensureV4Conversation(this.server, this.childSessionId).catch(() => undefined);
  }

  /** Send one update addressed to the child session to V2 holders and V1 subagents clients. */
  private async send(update: WireUpdate): Promise<void> {
    if (this.stopped) return;
    await emitV2Child(this.server, this.parentAcpSid, this.childSessionId, update);
    const v1Clients = this.server.clients?.v1SubagentsClients?.() ?? [];
    if (v1Clients.length === 0) return;
    const v1Update = projectChildUpdateToV1(update, this.v1SeenTools);
    if (!v1Update) return;
    const sid = this.childSessionId;
    await Promise.allSettled(
      v1Clients.map((client) =>
        enqueueSessionSend(sid, () =>
          client
            .notify("session/update", { sessionId: sid, update: v1Update })
            .catch((e: unknown) => {
              warn(
                `v1 child emit failed (${v1Update.sessionUpdate}): ${
                  e instanceof Error ? e.message : String(e)
                }`,
              );
            }),
        ),
      ),
    );
  }

  private onFrame(frame: unknown): void {
    const payload = (frame as { frame?: { payload?: Record<string, unknown> } })?.frame?.payload;
    if (!payload) return;
    if (payload.kind === "snapshot") {
      const snapshot = payload.snapshot as {
        rows?: { window?: Row[] };
        control?: { phase?: string };
      };
      this.replay(snapshot.rows?.window ?? [], snapshot.control?.phase);
      return;
    }
    if (payload.kind !== "deltas" || !Array.isArray(payload.deltas)) return;
    for (const delta of payload.deltas as Array<Record<string, unknown>>) {
      if (delta.op === "state.updated") {
        const patch = delta.patch as
          { control?: { phase?: string }; usage?: Record<string, unknown> } | undefined;
        if (patch?.control) this.notePhase(patch.control.phase);
        continue;
      }
      const row = delta.row as Row | undefined;
      if ((delta.op === "row.appended" || delta.op === "row.upserted") && row) {
        void this.emitRow(row, delta.op === "row.appended");
        continue;
      }
      if (delta.op === "row.delta") {
        void this.emitDelta(Number(delta.rowId), String(delta.path), String(delta.append ?? ""));
      }
    }
  }

  /** History first: whole rows, then the child's state marks where live starts. */
  private replay(rows: Row[], phase: string | undefined): void {
    // Track every row first, and queue every row's update without waiting:
    // the deltas of a row can land right behind its snapshot frame, and the
    // session FIFO must see the rows in order before any of them.
    for (const row of rows) {
      if (!isProjected(row.kind)) continue;
      const t = this.track(row, true, true);
      if (row.kind === "toolCall") t.tool = snapshotToolUpdate(row);
      else t.text = row.text ?? "";
    }
    for (const row of rows) {
      const t = this.rows.get(row.rowId);
      if (t) void this.send(this.wholeUpdate(t));
    }
    this.notePhase(phase);
  }

  private track(row: Row, streamed: boolean, complete: boolean): RowTrack {
    let t = this.rows.get(row.rowId);
    if (!t) {
      t = {
        kind: row.kind,
        entityId: row.entityId ?? `row_${row.rowId}`,
        streamed: false,
        complete: false,
      };
      this.rows.set(row.rowId, t);
      this.order.push(row.rowId);
      // The replay window is the tail: the oldest row falls off.
      if (this.order.length > MAX_REPLAY_ROWS) this.rows.delete(this.order.shift()!);
    }
    t.streamed ||= streamed;
    t.complete ||= complete;
    return t;
  }

  /** A row as one whole update — what a client that was not watching gets. */
  private wholeUpdate(t: RowTrack): WireUpdate {
    if (t.tool) return t.tool;
    return {
      sessionUpdate:
        t.kind === "userInput"
          ? "user_message"
          : t.kind === "assistantText"
            ? "agent_message"
            : "agent_thought",
      messageId: t.entityId,
      content: t.text ? [{ type: "text", text: t.text }] : [],
    };
  }

  /**
   * Everything projected so far as whole updates, in row order — what a
   * connection that resumes the parent gets for this child. Built at one
   * instant; the caller sends the list without waiting in between, so no
   * live frame can interleave with it.
   */
  replayRows(): WireUpdate[] {
    const out: WireUpdate[] = [];
    for (const rowId of this.order) {
      const t = this.rows.get(rowId);
      if (t) out.push(this.wholeUpdate(t));
    }
    return out;
  }

  /**
   * Send what this mirror holds to whoever listens now: the rows as whole
   * updates, then the child's state. For an announcement that just told the
   * audience to clear the child's transcript (one that carries
   * capabilities) — a resumed run, whose earlier transcript this mirror
   * still holds.
   */
  replayHeld(): Promise<void> {
    const sends: Promise<void>[] = [];
    for (const update of this.replayRows()) sends.push(this.send(update));
    sends.push(this.send(this.stateUpdate()));
    return Promise.allSettled(sends).then(() => undefined);
  }

  /** V1-projected replay rows for a V1 client advertising `subagents`. */
  replayRowsV1(): acp.SessionUpdate[] {
    const seenTools = new Set<string>();
    const out: acp.SessionUpdate[] = [];
    for (const row of this.replayRows()) {
      const projected = projectChildUpdateToV1(row, seenTools);
      if (projected) out.push(projected);
    }
    return out;
  }

  /** The child's phase as its own state update — the end of a replay. */
  stateUpdate(): WireUpdate {
    return { sessionUpdate: "state_update", state: this.state };
  }

  private async emitRow(row: Row, appended: boolean): Promise<void> {
    const messageId = row.entityId ?? `row_${row.rowId}`;
    if (row.kind === "userInput") {
      const t = this.track(row, false, appended ? false : true);
      if (!t.streamed && row.text) {
        t.streamed = true;
        t.text = row.text;
        await this.send(this.wholeUpdate(t));
      }
      return;
    }
    if (row.kind === "assistantText" || row.kind === "reasoning") {
      const kind = row.kind === "assistantText" ? "agent_message" : "agent_thought";
      if (appended) {
        this.track(row, false, false);
        // Entity-first: the emptied message, then its chunks.
        await this.send({ sessionUpdate: kind, messageId, content: [] });
        return;
      }
      const t = this.track(row, false, row.state !== "streaming");
      // Text that never streamed as chunks arrives whole on the final upsert.
      if (t.complete && !t.streamed && row.text) {
        t.text = row.text;
        await this.send(this.wholeUpdate(t));
      }
      return;
    }
    if (row.kind === "toolCall") {
      const toolCallId = row.toolCallId ?? row.entityId ?? `row_${row.rowId}`;
      const final = row.endedAt !== undefined || row.output !== undefined;
      const update: WireUpdate = appended
        ? {
            sessionUpdate: "tool_call_update",
            toolCallId,
            name: row.toolName ?? null,
            title: row.toolName ?? null,
            status: "pending",
          }
        : final
          ? {
              sessionUpdate: "tool_call_update",
              toolCallId,
              status: toolStatusOf(row.status),
              ...(row.input !== undefined ? { rawInput: row.input } : {}),
              rawOutput: row.output ?? null,
              content: outputContent(row.output) as never,
            }
          : {
              sessionUpdate: "tool_call_update",
              toolCallId,
              status: toolStatusOf(row.status),
              ...(row.input !== undefined ? { rawInput: row.input } : {}),
              ...(row.input !== undefined ? { _meta: { zcode: { partialInput: null } } } : {}),
            };
      // A tool row's whole form is its last update: a replay re-sends it as is.
      this.track(row, false, final).tool = update;
      await this.send(update);
    }
  }

  private async emitDelta(rowId: number, path: string, append: string): Promise<void> {
    const t = this.rows.get(rowId);
    if (!t || !append) return;
    if (path === "inputText") {
      // Streaming tool arguments: the accumulated JSON text so far.
      await this.send({
        sessionUpdate: "tool_call_update",
        toolCallId: t.entityId,
        status: "pending",
        _meta: { zcode: { partialInput: append } },
      });
      return;
    }
    if (path !== "text") return;
    t.streamed = true;
    t.text = (t.text ?? "") + append;
    const kind =
      t.kind === "assistantText"
        ? "agent_message_chunk"
        : t.kind === "reasoning"
          ? "agent_thought_chunk"
          : t.kind === "userInput"
            ? "user_message_chunk"
            : null;
    if (!kind) return;
    await this.send({
      sessionUpdate: kind,
      messageId: t.entityId,
      content: { type: "text", text: append },
    });
  }

  private notePhase(phase: string | undefined): void {
    if (!phase) return;
    const next: "idle" | "running" = phase === "running" ? "running" : "idle";
    this.state = next;
    // Released: noted, told to nobody — the item on the parent is finished.
    if (this.stopped) return;
    void this.send({ sessionUpdate: "state_update", state: next });
    this.emitState(next);
  }

  /** The item the parent lists in `background`. */
  workItem(): BackgroundWorkItem {
    return { type: "subagent", sessionId: this.childSessionId };
  }
}

/** Start a child transcript mirror for a subagent the parent session launched. */
export async function startChildMirror(
  server: ZcodeAcpServer,
  parentAcpSid: string,
  childSessionId: string,
  emitState: (state: "idle" | "running") => void,
): Promise<ChildMirror> {
  const mirror = new ChildMirror(server, parentAcpSid, childSessionId, emitState);
  await mirror.start().catch((e) => warn(`child mirror start failed: ${String(e)}`));
  return mirror;
}
