/**
 * History from pi's own session files (pi 1.9.0, read 2026-12-13).
 *
 * The adapter replays a stored conversation itself — `session/load` asks the
 * pi child for `get_entries` and maps the active branch — but the relay asks
 * for no replay while one of its prompts streams on the session: a v1 agent
 * marks no boundary between replayed and live frames. A client attaching
 * mid-turn therefore got the relay's notice and a live view with nothing
 * before it. pi appends every finished message to the session's `.jsonl` at
 * once (session-manager.js `_persist`), and nothing in the bridge moves the
 * leaf off the file's last entry (a fork runs in a child of its own), so
 * mid-turn that file IS the active branch: this reads it and builds the
 * frames the adapter's `replayTo` sends — the same `branchEntries` /
 * `replayMessages`, with the fork cursors the relay declares to every engine.
 *
 * While a turn runs the file holds every message that ENDED, the running
 * turn's prompt included; the reply still streaming is in no file yet, so
 * nothing of it arrives twice. pi announces a message before it appends it
 * (agent-session.js `_handleAgentEvent`), both in one synchronous step: an
 * attach that reads between the two misses or repeats that single frame, and
 * the next one reads whole.
 *
 * A version-1 file (pi's linear layout, no entry ids) is not read: pi assigns
 * the ids when it loads one, so that conversation stays the upstream's to
 * replay. A file that moved while it was read — an entry pi appended, a
 * rewrite pi started — is read again, once; a line pi is still writing is
 * left out, as pi's own loader leaves it.
 *
 * The store is the only copy of a conversation. What is kept here is the
 * frame list of the last read, reused for as long as the file's (size,
 * modification time) is unchanged: every attach and every older page reads
 * the store, and a conversation nobody writes to must not be parsed again
 * for each.
 */

import { readFileSync, statSync } from "node:fs";

import { log, warn } from "../../utils.js";
import type { EngineHistory, HistoryRead } from "../history.js";
import { findSessionRow } from "./sessions.js";
import { branchEntries, replayMessages } from "./turn.js";

type Wire = Record<string, unknown>;

/**
 * Views kept at once, and the text they may hold together: a conversation
 * whose view is larger is read again every time.
 */
const MAX_VIEWS = 8;
const MAX_VIEW_CHARS = 16_000_000;
const MAX_CACHED_CHARS = 32_000_000;

interface View {
  file: string;
  /** The store file's size and modification time the frames were read at. */
  stamp: string;
  frames: Wire[];
  /** Rough size of the frames: the text they carry. */
  chars: number;
}

/** What a rewrite of the session file changes: its size and its modification time. */
function storeStamp(file: string): string {
  try {
    const stat = statSync(file);
    return `${stat.size}:${stat.mtimeMs}`;
  } catch {
    return "?";
  }
}

/** Rough size of a frame: the text it carries. */
function charsOf(value: unknown, depth = 0): number {
  if (typeof value === "string") return value.length;
  if (!value || typeof value !== "object" || depth > 3) return 0;
  return Object.values(value).reduce((sum, item) => sum + charsOf(item, depth + 1), 0);
}

/**
 * The file as the frames of the adapter's own replay, built the same way:
 * the active branch is the path from the leaf — the last entry, where pi's
 * own index leaves it on a load — to the root.
 */
function readStore(
  file: string,
  readFile: (file: string) => string,
): { frames: Wire[]; read: number } {
  const entries: Wire[] = [];
  let version = 1;
  for (const line of readFile(file).split("\n")) {
    if (!line.trim()) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Wire;
    if (record["type"] === "session") {
      version = typeof record["version"] === "number" ? record["version"] : 1;
      continue;
    }
    entries.push(record);
  }
  if (version < 2)
    throw new Error("its session file is version 1 (pi adds entry ids when it loads it)");
  const leaf = entries.at(-1)?.["id"];
  return {
    frames: replayMessages(
      branchEntries({ entries, leafId: typeof leaf === "string" ? leaf : undefined }),
      {
        cursors: true,
      },
    ),
    read: entries.length,
  };
}

export class PiHistory implements EngineHistory {
  /** Insertion order is age: the least recently read view comes first. */
  private readonly views = new Map<string, View>();
  private viewedChars = 0;
  private readonly noted = new Set<string>();

  constructor(
    private readonly options: {
      /** The upstream agent's working directory: its sessions are filed under it first. */
      cwd?: string;
      /** The environment pi's children run with; defaults to this process's. */
      env?: NodeJS.ProcessEnv;
      /** File reader (tests inject one that moves the file under the read). */
      readFile?: (file: string) => string;
    } = {},
  ) {}

  read(sessionId: string): HistoryRead {
    const row = findSessionRow(sessionId, this.options.env ?? process.env, this.options.cwd);
    // pi writes no file until the session's first message.
    if (!row) return { ok: false, reason: "missing" };
    for (let attempt = 0; ; attempt += 1) {
      const before = storeStamp(row.file);
      const kept = this.views.get(sessionId);
      if (kept && kept.file === row.file && kept.stamp === before) {
        return { ok: true, updates: kept.frames, read: 0 };
      }
      let store: { frames: Wire[]; read: number };
      try {
        store = readStore(row.file, this.options.readFile ?? defaultReadFile);
      } catch (error) {
        // Nothing of the conversation is trusted after a read that failed midway.
        this.drop(sessionId);
        return this.fail(sessionId, error instanceof Error ? error.message : String(error));
      }
      const moved = before !== storeStamp(row.file);
      if (!moved) this.keep(sessionId, row.file, before, store.frames);
      if (!moved || attempt > 0) {
        log(
          `relay: pi history of ${sessionId.slice(0, 8)} — ${store.frames.length} frames, ` +
            `${store.read} entries read`,
        );
        return { ok: true, updates: store.frames, read: store.read };
      }
    }
  }

  forget(sessionId: string): void {
    this.drop(sessionId);
  }

  private keep(sessionId: string, file: string, stamp: string, frames: Wire[]): void {
    this.drop(sessionId);
    const chars = frames.reduce((sum, frame) => sum + charsOf(frame), 0);
    if (chars > MAX_VIEW_CHARS) return;
    this.views.set(sessionId, { file, stamp, frames, chars });
    this.viewedChars += chars;
    // The newest view is the last entry, so neither cap reaches it.
    for (const [id, view] of this.views) {
      if (this.views.size <= MAX_VIEWS && this.viewedChars <= MAX_CACHED_CHARS) break;
      if (id === sessionId) continue;
      this.viewedChars -= view.chars;
      this.views.delete(id);
    }
  }

  private drop(sessionId: string): void {
    const view = this.views.get(sessionId);
    if (!view) return;
    this.viewedChars -= view.chars;
    this.views.delete(sessionId);
  }

  /** Once per conversation and reason: a store that cannot be read is said, not repeated on every attach. */
  private fail(sessionId: string, detail: string): HistoryRead {
    const key = `${sessionId}:${detail}`;
    if (!this.noted.has(key)) {
      this.noted.add(key);
      warn(`relay: pi history of ${sessionId.slice(0, 8)} is unreadable: ${detail}`);
    }
    return { ok: false, reason: "unreadable", detail };
  }
}

function defaultReadFile(file: string): string {
  return readFileSync(file, "utf8");
}
