/**
 * Archive flag per backend session (ACP session lifecycle, ADR-0039 B9).
 *
 * Upstream has no archive for its sessions; the bridge keeps the bit in a
 * small JSON file under ~/.zcode/v2 (temp+rename like the other shared
 * stores). `session/archive` sets it after the conversation stopped, and it
 * stays until `session/unarchive` or the hub's delete clears it. Everything
 * that lists sessions honors it: the hub heartbeat skips archived
 * conversations, the bridge's `/sessions` rows carry the flag, and both
 * faces' `session/list` filter on it.
 *
 * Entries are keyed by engine (`sessionKey`, ADR-0040): a ZCode session is its
 * bare id — the spelling of every record written before a second engine
 * existed — and any other engine's is `<kind>:<id>`, so the shared file never
 * confuses two engines' sessions.
 *
 * Best-effort by design: a read failure reads as "nothing archived", a write
 * failure is logged and the flag does not stick.
 */

import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import process from "node:process";

import { ZCODE_KIND, sessionKey } from "./engines/registry.js";
import { withFileLock } from "./settings/file-lock.js";
import { warn, zcodeHomeDir } from "./utils.js";

const STORE_FILENAME = "acp-archived-sessions.json";

/** Resolved at call time so tests can stub HOME/ZCODE_HOME without re-importing. */
function storePath(): string {
  return path.join(zcodeHomeDir(), "v2", STORE_FILENAME);
}

function readIds(reportFailure = false): Set<string> {
  try {
    const p = storePath();
    const raw = JSON.parse(readFileSync(p, "utf8")) as { archived?: unknown };
    if (!raw || !Array.isArray(raw.archived)) {
      if (reportFailure) throw new Error("invalid archive store");
      return new Set();
    }
    return new Set(raw.archived.filter((id): id is string => typeof id === "string"));
  } catch (error) {
    // Corrupt or unreadable reads as nothing archived — never fatal.
    if (reportFailure && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return new Set();
  }
}

function syncArchiveDirectory(): void {
  // Node does not expose a directory handle suitable for fsync on Windows.
  if (process.platform === "win32") return;
  const dir = openSync(path.dirname(storePath()), "r");
  try {
    fsyncSync(dir);
  } finally {
    closeSync(dir);
  }
}

function persist(ids: Set<string>): boolean {
  try {
    const p = storePath();
    mkdirSync(path.dirname(p), { recursive: true });
    const tmp = `${p}.tmp-${process.pid}`;
    const fd = openSync(tmp, "w");
    try {
      writeFileSync(fd, JSON.stringify({ archived: [...ids].sort() }, null, 2));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, p);
    syncArchiveDirectory();
    return true;
  } catch (e) {
    warn(
      `archive-store: store write failed ` +
        `(${e instanceof Error ? e.message : String(e)}) — the flag will not stick`,
    );
    return false;
  }
}

/**
 * True when the session is archived. `backendKind` scopes the id to its
 * engine; the default is ZCode, the engine every earlier record belongs to.
 */
export function isArchivedSession(
  sessionId: string | undefined,
  backendKind: string = ZCODE_KIND,
): boolean {
  return (
    typeof sessionId === "string" &&
    sessionId.length > 0 &&
    readIds().has(sessionKey(backendKind, sessionId))
  );
}

/** Read the current archive flags once for a list of sessions from one engine. */
export function readArchiveFlags(backendKind: string): (sessionId: string) => boolean {
  const ids = readIds();
  return (sessionId) => ids.has(sessionKey(backendKind, sessionId));
}

/** Set or clear the archive flag. */
export async function setSessionArchived(
  sessionId: string,
  archived: boolean,
  backendKind: string = ZCODE_KIND,
): Promise<boolean> {
  try {
    return await withFileLock(storePath(), async () => {
      const key = sessionKey(backendKind, sessionId);
      // Best-effort like the read: an unparseable store already reads as
      // "nothing archived" everywhere, and refusing the flip would put
      // archive/unarchive out of reach until the file is fixed by hand. Only
      // a purge's cleanup reads strictly (clearArchivedSessions + `verify`).
      const ids = readIds();
      const had = ids.has(key);
      if (archived) ids.add(key);
      else ids.delete(key);
      if (had !== archived) return persist(ids);
      // A previous rename may have succeeded even if syncing its directory
      // failed. Acknowledge an idempotent retry only after that sync.
      syncArchiveDirectory();
      return true;
    });
  } catch (error) {
    warn("archive-store: " + String(error));
    return false;
  }
}

/** Clear the flag for a conversation's spellings (the hub's delete path). */
export async function clearArchivedSessions(
  sessionIds: Array<string | undefined>,
  backendKind: string = ZCODE_KIND,
  verify?: (clear: (ids: Array<string | undefined>) => boolean) => Promise<boolean>,
): Promise<boolean> {
  if (!sessionIds.length) return true;
  try {
    return await withFileLock(storePath(), async () => {
      const clear = (eligible: Array<string | undefined>) => {
        // Strict only for a purge's cleanup, which acknowledges a clear it
        // could verify; a plain clear stays best-effort (setSessionArchived).
        const ids = readIds(verify !== undefined);
        let touched = false;
        for (const sid of eligible) {
          if (typeof sid === "string" && ids.delete(sessionKey(backendKind, sid))) touched = true;
        }
        if (touched) return persist(ids);
        syncArchiveDirectory();
        return true;
      };
      return verify ? verify(clear) : clear(sessionIds);
    });
  } catch {
    return false;
  }
}
