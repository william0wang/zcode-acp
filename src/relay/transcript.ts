/**
 * In-memory transcript cache of a Relay Bridge (ADR-0040 §6): the light
 * per-session record `exportTranscript` reads for Session Handoff.
 *
 * Fed from two channels — live turns and the replay frames a resume/load
 * pushes through the same update path — so a session this bridge opened
 * carries its history without touching the upstream's own store. Bounded:
 * the newest text survives, the oldest entries go first.
 */

import type { HandoffTranscript, HandoffTranscriptEntry } from "../remote/bridge-target.js";

/** Newest-last caps: a handoff needs the recent turns, not the whole log. */
const MAX_ENTRIES = 200;
const MAX_ENTRY_CHARS = 16_000;
const MAX_FILES = 200;

interface SessionRecord {
  title?: string;
  updatedAt: number;
  compactionSummary?: string;
  entries: HandoffTranscriptEntry[];
  files: string[];
  /** The last entry is a reply still being streamed into (chunks fold into it). */
  folding: boolean;
  /**
   * A history replay is in flight: the entries below this mark were cached
   * from live turns and the replay's first frame replaces them (the replay is
   * the whole record — appending it would store every turn twice).
   */
  replayMark?: number;
  /** The replay in flight leaves out the reply a live turn is still generating. */
  replayKeepsReply?: boolean;
  /** That reply's entry, set aside while the replay replaces the record. */
  heldReply?: HandoffTranscriptEntry;
}

/** Text of a content block, an array of them, or a `{ content: [...] }` message. */
function textOf(content: unknown): string {
  if (Array.isArray(content)) {
    return content
      .map((item) => textOf(item))
      .filter(Boolean)
      .join("\n\n");
  }
  if (typeof content === "string") return content;
  if (!content || typeof content !== "object") return "";
  const block = content as Record<string, unknown>;
  if (Array.isArray(block["content"])) return textOf(block["content"]);
  if (block["type"] === "text" && typeof block["text"] === "string") return block["text"];
  return "";
}

/** File paths a tool call touched: content blocks and declared locations. */
function pathsOf(update: Record<string, unknown>): string[] {
  const out: string[] = [];
  const content = update["content"];
  if (Array.isArray(content)) {
    for (const block of content as Array<Record<string, unknown>>) {
      if (block && typeof block["path"] === "string") out.push(block["path"]);
    }
  }
  const locations = update["locations"];
  if (Array.isArray(locations)) {
    for (const location of locations as Array<Record<string, unknown>>) {
      if (location && typeof location["path"] === "string") out.push(location["path"]);
    }
  }
  return out;
}

export class RelayTranscript {
  private readonly sessions = new Map<string, SessionRecord>();

  private record(sessionId: string): SessionRecord {
    let record = this.sessions.get(sessionId);
    if (!record) {
      record = { updatedAt: Date.now(), entries: [], files: [], folding: false };
      this.sessions.set(sessionId, record);
    }
    return record;
  }

  /** Append one entry, dropping the oldest past the cap. */
  private append(record: SessionRecord, role: HandoffTranscriptEntry["role"], text: string): void {
    if (record.entries.length >= MAX_ENTRIES) record.entries.shift();
    record.entries.push({ role, text, timestamp: Date.now() });
  }

  /** A user row: a submitted prompt, or the upstream echoing / replaying one. */
  private pushUser(record: SessionRecord, text: string): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    // The upstream echoes a submitted prompt as a user row (live, and again
    // on replay): the bridge already recorded it.
    const last = record.entries[record.entries.length - 1];
    if (last?.role === "user" && last.text === trimmed) return;
    this.append(record, "user", trimmed.slice(-MAX_ENTRY_CHARS));
  }

  /** A prompt left the Bridge Queue for the upstream. */
  noteUserPrompt(sessionId: string, prompt: unknown[]): void {
    const record = this.record(sessionId);
    record.folding = false;
    this.pushUser(record, textOf(prompt));
    record.updatedAt = Date.now();
  }

  /** The session's title, as the upstream reports it. */
  noteTitle(sessionId: string, title: string): void {
    const trimmed = title.trim();
    if (!trimmed) return;
    const record = this.record(sessionId);
    record.title = trimmed;
  }

  /**
   * A history replay began: the upstream is about to send the whole record —
   * or, with `keepsReply`, one that leaves out the reply a live turn is still
   * generating (a store read mid-turn). Only that turn saw the reply's first
   * part, so its entry survives the replay; the chunks to come fold into it.
   */
  replayStarted(sessionId: string, keepsReply = false): void {
    const record = this.record(sessionId);
    record.replayMark = record.entries.length;
    record.replayKeepsReply = keepsReply;
  }

  /** The replay ended — or never came: nothing is replaced after this. */
  replayEnded(sessionId: string): void {
    const record = this.sessions.get(sessionId);
    if (!record) return;
    record.replayMark = undefined;
    record.replayKeepsReply = undefined;
    const held = record.heldReply;
    record.heldReply = undefined;
    // Nothing was replaced (the replay delivered nothing): the entry never left.
    if (!held) return;
    if (record.entries.length >= MAX_ENTRIES) record.entries.shift();
    record.entries.push(held);
    record.folding = true;
  }

  /** An upstream `session/update` is passing through. */
  observe(sessionId: string, update: Record<string, unknown>): void {
    const record = this.record(sessionId);
    record.updatedAt = Date.now();
    if (record.replayMark !== undefined) {
      const last = record.entries[record.entries.length - 1];
      if (record.replayKeepsReply && record.folding && last?.role === "assistant") {
        record.heldReply = last;
      }
      // The replay's first frame: what live turns cached gives way to it.
      record.entries.splice(0, record.replayMark);
      record.replayMark = undefined;
      record.folding = false;
    }
    switch (update["sessionUpdate"]) {
      case "user_message_chunk":
      case "user_message":
        record.folding = false;
        this.pushUser(record, textOf(update["content"]) || textOf(update["message"]));
        return;
      case "agent_message_chunk":
      case "agent_message": {
        const raw = textOf(update["content"]) || textOf(update["message"]);
        if (!raw.trim()) return;
        const last = record.entries[record.entries.length - 1];
        // Streamed chunks of one reply fold into a single entry until some
        // other update (a tool call, the next user row) shows the reply moved
        // on. The text is folded untrimmed: the whitespace between two chunks
        // is the whitespace between two words.
        if (
          update["sessionUpdate"] === "agent_message_chunk" &&
          record.folding &&
          last?.role === "assistant"
        ) {
          last.text = `${last.text}${raw}`.slice(-MAX_ENTRY_CHARS);
        } else {
          this.append(record, "assistant", raw.replace(/^\s+/, "").slice(-MAX_ENTRY_CHARS));
        }
        record.folding = update["sessionUpdate"] === "agent_message_chunk";
        return;
      }
      case "tool_call":
      case "tool_call_update": {
        record.folding = false;
        for (const path of pathsOf(update)) {
          if (record.files.includes(path)) continue;
          if (record.files.length >= MAX_FILES) record.files.shift();
          record.files.push(path);
        }
        return;
      }
      case "compaction_update": {
        const status = update["status"];
        const summary = textOf(update["summary"]).trim();
        if (summary && (status === undefined || status === "completed")) {
          record.compactionSummary = summary.slice(-MAX_ENTRY_CHARS);
        }
        return;
      }
      case "session_info_update":
        if (typeof update["title"] === "string") this.noteTitle(sessionId, update["title"]);
        return;
      default:
        // Unrelated kinds (usage, plan, state, the relay's own notices) do not
        // interrupt a reply: only a tool call or a user row shows it moved on.
        return;
    }
  }

  /**
   * The handoff extract, or null for a session this bridge never saw. Pure
   * and deterministic: no model call, nothing but what passed through.
   */
  export(
    sessionId: string,
    meta: { backendKind: string; workspacePath: string },
  ): HandoffTranscript | null {
    const record = this.sessions.get(sessionId);
    if (!record) return null;
    return {
      backendKind: meta.backendKind,
      sessionId,
      workspacePath: meta.workspacePath,
      ...(record.title ? { title: record.title } : {}),
      ...(record.compactionSummary ? { compactionSummary: record.compactionSummary } : {}),
      entries: record.entries.filter((entry) => entry.text !== "").map((entry) => ({ ...entry })),
      touchedFiles: [...record.files],
    };
  }

  forget(sessionId: string): void {
    this.sessions.delete(sessionId);
  }
}
