/**
 * Engine Binding store (the Universal Entry): which engine a thread runs on.
 *
 * The router of `zcode-acp server` keeps a thread's id as the editor knows it
 * (the "outer" id — a ZCode session id, since every thread starts there) and
 * maps it to the engine it was bound to and that engine's own session id. The
 * map must outlive the bridge: an editor re-opens a thread days later on a
 * fresh process, and only this table tells it the thread now runs elsewhere.
 *
 * A tiny JSON file under ~/.zcode/v2 shared by every bridge process. Lookups
 * read fresh; writers lock from the read through the atomic rename. Best
 * effort by design — a read failure reads as "no bindings", a write failure is
 * logged and the binding lives only in the process that made it.
 */

import { readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";

import { withFileLock } from "../settings/file-lock.js";
import { warn, zcodeHomeDirFor } from "../utils.js";

const STORE_FILENAME = "acp-engine-aliases.json";

/** Where a bound thread's conversation lives. */
export interface EngineAlias {
  /** The engine's kind (`antigravity`, `dsh`, `pi`, `custom:<id>`). */
  kind: string;
  /** The session id on that engine. */
  sessionId: string;
  /** The thread's workspace, as `session/new` named it. */
  cwd: string;
  at: number;
  /**
   * The thread ran a prompt: it has a history, which an engine that lost the
   * conversation must reopen — never re-create (the router's `reopen`).
   */
  started?: true;
}

type AliasTable = Record<string, EngineAlias>;

/** Resolved at call time so tests can stub HOME/ZCODE_HOME without re-import. */
function storePath(env: NodeJS.ProcessEnv): string {
  return path.resolve(zcodeHomeDirFor(env), "v2", STORE_FILENAME);
}

function isAlias(value: unknown): value is EngineAlias {
  if (!value || typeof value !== "object") return false;
  const alias = value as Record<string, unknown>;
  return (
    typeof alias["kind"] === "string" &&
    alias["kind"].length > 0 &&
    typeof alias["sessionId"] === "string" &&
    alias["sessionId"].length > 0 &&
    typeof alias["cwd"] === "string"
  );
}

/** Writers must preserve unrelated entries and never replace a store they failed to read. */
function readTable(file: string): Record<string, unknown> {
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error("invalid alias store");
    }
    return raw as Record<string, unknown>;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw e;
  }
}

/** The whole table, read fresh. Corrupt or unreadable reads as empty — never fatal. */
export function readEngineAliases(env: NodeJS.ProcessEnv = process.env): AliasTable {
  try {
    const table: AliasTable = {};
    for (const [outerId, alias] of Object.entries(readTable(storePath(env)))) {
      if (isAlias(alias)) table[outerId] = alias;
    }
    return table;
  } catch {
    return {};
  }
}

async function updateAlias(
  file: string,
  outerId: string,
  change: (previous: unknown) => unknown,
): Promise<boolean> {
  try {
    await withFileLock(file, async () => {
      const table = readTable(file);
      const previous = Object.hasOwn(table, outerId) ? table[outerId] : undefined;
      const next = change(previous);
      if (next === previous) return;
      if (next === undefined) delete table[outerId];
      else table[outerId] = next;
      const tmp = `${file}.tmp-${process.pid}`;
      writeFileSync(tmp, JSON.stringify(table, null, 2));
      renameSync(tmp, file);
    });
    return true;
  } catch (e) {
    warn(
      `engine-aliases: store write failed ` +
        `(${e instanceof Error ? e.message : String(e)}) — the binding will not outlive this process`,
    );
    return false;
  }
}

/** The engine a thread id is bound to; undefined when the thread runs on ZCode. */
export function engineAliasOf(
  outerId: string,
  env: NodeJS.ProcessEnv = process.env,
): EngineAlias | undefined {
  return readEngineAliases(env)[outerId];
}

/** The outer id under which a thread of `kind` is bound, undefined when none is. */
export function outerIdFor(
  kind: string,
  sessionId: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  for (const [outerId, alias] of Object.entries(readEngineAliases(env))) {
    if (alias.kind === kind && alias.sessionId === sessionId) return outerId;
  }
  return undefined;
}

/** A first prompt supplies a synchronous liveness check for its tentative started flag. */
export async function recordEngineAlias(
  outerId: string,
  alias: EngineAlias,
  env: NodeJS.ProcessEnv = process.env,
  canSend?: () => boolean,
): Promise<boolean> {
  const file = storePath(env);
  const next = { ...alias, at: alias.at || Date.now() };
  let marked = false;
  const saved = await updateAlias(file, outerId, (old) => {
    if (canSend && !canSend()) return old;
    if (isAlias(old) && old.kind === next.kind && old.sessionId === next.sessionId && old.started) {
      next.started = true;
    } else if (canSend && next.started) {
      marked = true;
    }
    return next;
  });
  // Unlocking is async too. If the relay died there, undo only the marker we
  // just added, and only if no later write has changed this binding.
  if (saved && marked && canSend && !canSend()) {
    return updateAlias(file, outerId, (old) => {
      if (JSON.stringify(old) !== JSON.stringify(next)) return old;
      delete next.started;
      return next;
    });
  }
  return saved;
}

export function removeEngineAlias(
  outerId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  return updateAlias(storePath(env), outerId, () => undefined);
}

const COMPOSITE_PREFIX = "e:";

/**
 * The id a thread of another engine goes by before anything bound it — one a
 * later `session/load` or `session/prompt` can be routed by, with no table
 * involved: `e:<base64url(kind)>:<base64url(session id)>`.
 */
export function compositeEngineSessionId(kind: string, sessionId: string): string {
  return (
    `${COMPOSITE_PREFIX}${Buffer.from(kind, "utf8").toString("base64url")}` +
    `:${Buffer.from(sessionId, "utf8").toString("base64url")}`
  );
}

/**
 * The engine and session a composite id names; undefined for any other id.
 * Only an id {@link compositeEngineSessionId} minted parses: it must round-trip.
 */
export function parseCompositeEngineSessionId(
  id: string,
): { kind: string; sessionId: string } | undefined {
  if (!id.startsWith(COMPOSITE_PREFIX)) return undefined;
  const separator = id.indexOf(":", COMPOSITE_PREFIX.length);
  if (separator <= COMPOSITE_PREFIX.length) return undefined;
  try {
    const kind = Buffer.from(id.slice(COMPOSITE_PREFIX.length, separator), "base64url").toString(
      "utf8",
    );
    const sessionId = Buffer.from(id.slice(separator + 1), "base64url").toString("utf8");
    if (compositeEngineSessionId(kind, sessionId) !== id) return undefined;
    return { kind, sessionId };
  } catch {
    return undefined;
  }
}
