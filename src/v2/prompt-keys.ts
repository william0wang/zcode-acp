/**
 * `session/prompt` idempotency keys (ACP V2 face, ADR-0039 B5).
 *
 * V2 requires the Agent to recognize a key for as long as it retains the
 * message — including across connections and Agent restarts — so the
 * key → messageId map is a small JSON file under ~/.zcode/v2 (temp+rename
 * under the shared file lock like the archive store), the last 200 keys per
 * session. A retried prompt answers with the original messageId and is not
 * inserted again.
 *
 * The file is shared by every bridge process, so a remember re-reads the
 * latest disk state inside the lock and merges into it — a table captured
 * before the lock would erase another bridge's keys (last-writer-wins).
 *
 * Best-effort by design: a read failure reads as "no such key" (the prompt is
 * inserted again), a write failure is logged and the key does not stick.
 */

import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import process from "node:process";

import { withFileLock } from "../settings/file-lock.js";
import { warn, zcodeHomeDir } from "../utils.js";

const STORE_FILENAME = "acp-prompt-keys.json";
const KEYS_PER_SESSION = 200;

type Table = Record<string, Record<string, string>>;

/** Resolved at call time so tests can stub HOME/ZCODE_HOME without re-importing. */
function storePath(): string {
  return path.join(zcodeHomeDir(), "v2", STORE_FILENAME);
}

function readTable(): Table {
  try {
    const p = storePath();
    if (!existsSync(p)) return Object.create(null) as Table;
    const raw = JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>;
    if (typeof raw !== "object" || raw === null) return Object.create(null) as Table;
    const out = Object.create(null) as Table;
    for (const [sid, keys] of Object.entries(raw)) {
      if (typeof keys !== "object" || keys === null || Array.isArray(keys)) continue;
      const clean = Object.create(null) as Record<string, string>;
      for (const [key, messageId] of Object.entries(keys)) {
        if (typeof messageId === "string") clean[key] = messageId;
      }
      out[sid] = clean;
    }
    return out;
  } catch {
    // Corrupt or unreadable reads as no keys — never fatal.
    return Object.create(null) as Table;
  }
}

function syncStoreDirectory(): void {
  // Node does not expose a directory handle suitable for fsync on Windows.
  if (process.platform === "win32") return;
  const dir = openSync(path.dirname(storePath()), "r");
  try {
    fsyncSync(dir);
  } finally {
    closeSync(dir);
  }
}

function persist(table: Table): void {
  try {
    const p = storePath();
    mkdirSync(path.dirname(p), { recursive: true });
    const tmp = `${p}.tmp-${process.pid}`;
    const fd = openSync(tmp, "w");
    try {
      writeFileSync(fd, JSON.stringify(table, null, 2));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, p);
    syncStoreDirectory();
  } catch (e) {
    warn(
      `prompt-keys: store write failed ` +
        `(${e instanceof Error ? e.message : String(e)}) — the key will not stick`,
    );
  }
}

/** The messageId an idempotency key was answered with, if this bridge still remembers it. */
export function lookupPromptKey(zcodeSid: string, key: string): string | undefined {
  return readTable()[zcodeSid]?.[key];
}

/** Record a key → messageId answer, keeping the newest KEYS_PER_SESSION keys of the session. */
export async function rememberPromptKey(
  zcodeSid: string,
  key: string,
  messageId: string,
): Promise<void> {
  try {
    await withFileLock(storePath(), async () => {
      // Re-read INSIDE the lock: a table read before acquiring it can be
      // stale by the time the write lands, and writing it back would erase
      // another bridge's keys in between.
      const table = readTable();
      const keys = table[zcodeSid] ?? (Object.create(null) as Record<string, string>);
      keys[key] = messageId;
      // Insertion order is the age order: drop the oldest past the cap.
      const names = Object.keys(keys);
      for (const stale of names.slice(0, Math.max(0, names.length - KEYS_PER_SESSION))) {
        delete keys[stale];
      }
      table[zcodeSid] = keys;
      persist(table);
    });
  } catch (e) {
    // Lock acquisition failure (timeout, EACCES) — best-effort like the write.
    warn(
      `prompt-keys: store write failed ` +
        `(${e instanceof Error ? e.message : String(e)}) — the key will not stick`,
    );
  }
}
