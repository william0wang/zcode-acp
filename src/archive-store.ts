/**
 * Archive flag per backend session (ACP V2 face, ADR-0039 B9).
 *
 * Upstream has no archive for its sessions; the bridge keeps the bit in a
 * small JSON file under ~/.zcode/v2 (temp+rename like the other shared
 * stores). `session/archive` sets it after the conversation stopped, and it
 * stays until `session/unarchive` or the hub's delete clears it. Everything
 * that lists sessions honors it: the hub heartbeat skips archived
 * conversations, the bridge's `/sessions` rows carry the flag, and the V2
 * `session/list` filters on it.
 *
 * Entries are keyed by engine (`sessionKey`, ADR-0040): a ZCode session is its
 * bare id — the spelling of every record written before a second engine
 * existed — and any other engine's is `<kind>:<id>`, so the shared file never
 * confuses two engines' sessions.
 *
 * Best-effort by design: a read failure reads as "nothing archived", a write
 * failure is logged and the flag does not stick.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";

import { ZCODE_KIND, sessionKey } from "./engines/registry.js";
import { warn, zcodeHomeDir } from "./utils.js";

const STORE_FILENAME = "acp-archived-sessions.json";

/** Resolved at call time so tests can stub HOME/ZCODE_HOME without re-importing. */
function storePath(): string {
  return path.join(zcodeHomeDir(), "v2", STORE_FILENAME);
}

function readIds(): Set<string> {
  try {
    const p = storePath();
    if (!existsSync(p)) return new Set();
    const raw = JSON.parse(readFileSync(p, "utf8")) as { archived?: unknown };
    if (!raw || !Array.isArray(raw.archived)) return new Set();
    return new Set(raw.archived.filter((id): id is string => typeof id === "string"));
  } catch {
    // Corrupt or unreadable reads as nothing archived — never fatal.
    return new Set();
  }
}

function persist(ids: Set<string>): void {
  try {
    const p = storePath();
    mkdirSync(path.dirname(p), { recursive: true });
    const tmp = `${p}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify({ archived: [...ids].sort() }, null, 2));
    renameSync(tmp, p);
  } catch (e) {
    warn(
      `archive-store: store write failed ` +
        `(${e instanceof Error ? e.message : String(e)}) — the flag will not stick`,
    );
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

/** Set or clear the archive flag. */
export function setSessionArchived(
  sessionId: string,
  archived: boolean,
  backendKind: string = ZCODE_KIND,
): void {
  const key = sessionKey(backendKind, sessionId);
  const ids = readIds();
  const had = ids.has(key);
  if (archived) ids.add(key);
  else ids.delete(key);
  if (had !== archived) persist(ids);
}

/** Clear the flag for a conversation's spellings (the hub's delete path). */
export function clearArchivedSessions(
  sessionIds: Array<string | undefined>,
  backendKind: string = ZCODE_KIND,
): void {
  const ids = readIds();
  let touched = false;
  for (const sid of sessionIds) {
    if (typeof sid === "string" && ids.delete(sessionKey(backendKind, sid))) touched = true;
  }
  if (touched) persist(ids);
}
