/**
 * Engine Binding store (the Universal Entry): which engine a thread runs on.
 *
 * The router of `zcode-acp server` keeps a thread's id as the editor knows it
 * (the "outer" id — a ZCode session id, since every thread starts there) and
 * maps it to the engine it was bound to and that engine's own session id. The
 * map must outlive the bridge: an editor re-opens a thread days later on a
 * fresh process, and only this table tells it the thread now runs elsewhere.
 *
 * Same durability rules as the lazy-alias store: a tiny JSON file under
 * ~/.zcode/v2 shared by every bridge process, read fresh on every lookup and
 * written only via temp+rename after a fresh read (merge-at-write). Best
 * effort by design — a read failure reads as "no bindings", a write failure is
 * logged and the binding lives only in the process that made it.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";

import { warn } from "../utils.js";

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
  const home = env.ZCODE_HOME || path.join(env.HOME || env.USERPROFILE || "~", ".zcode");
  return path.join(home, "v2", STORE_FILENAME);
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

/** The whole table, read fresh. Corrupt or unreadable reads as empty — never fatal. */
export function readEngineAliases(env: NodeJS.ProcessEnv = process.env): AliasTable {
  try {
    const file = storePath(env);
    if (!existsSync(file)) return {};
    const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
    if (typeof raw !== "object" || raw === null) return {};
    const table: AliasTable = {};
    for (const [outerId, alias] of Object.entries(raw as Record<string, unknown>)) {
      if (isAlias(alias)) table[outerId] = alias;
    }
    return table;
  } catch {
    return {};
  }
}

function persist(table: AliasTable, env: NodeJS.ProcessEnv): void {
  try {
    const file = storePath(env);
    mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(table, null, 2));
    renameSync(tmp, file);
  } catch (e) {
    warn(
      `engine-aliases: store write failed ` +
        `(${e instanceof Error ? e.message : String(e)}) — the binding will not outlive this process`,
    );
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

/** Record (or replace) a binding. */
export function recordEngineAlias(
  outerId: string,
  alias: EngineAlias,
  env: NodeJS.ProcessEnv = process.env,
): void {
  // Merge-at-write: another bridge may have written since this process read.
  const table = readEngineAliases(env);
  table[outerId] = { ...alias, at: alias.at || Date.now() };
  persist(table, env);
}

export function removeEngineAlias(outerId: string, env: NodeJS.ProcessEnv = process.env): void {
  // Merge-at-write, and no write at all when nothing is recorded.
  const table = readEngineAliases(env);
  if (!(outerId in table)) return;
  delete table[outerId];
  persist(table, env);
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
