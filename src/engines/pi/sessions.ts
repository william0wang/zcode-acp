/**
 * pi session index (ADR-0040): the `.jsonl` files pi writes under its
 * sessions directory, read directly — pi's RPC has no list/delete command,
 * so `session/list` / `session/delete` work on the files themselves.
 *
 * Layout (pi 1.8.0 docs/session-format.md, session-manager.js):
 *   - DEFAULT root: `<agent dir>/sessions/--<encoded cwd>--/<timestamp>_<id>.jsonl`
 *     — one directory per cwd.
 *   - A CUSTOM session dir (`PI_CODING_AGENT_SESSION_DIR` or the `sessionDir`
 *     setting) is FLAT: the files sit in it directly, whatever the cwd.
 * The cwd encoding strips the leading separator and replaces `/`, `\`, `:`
 * with `-`.
 *
 * The dir follows pi's precedence (main.js): `PI_CODING_AGENT_SESSION_DIR`,
 * else the merged settings' `sessionDir` — project settings (`.pi/settings.json`
 * in the cwd) override the agent dir's, a relative path resolves from the
 * working directory — else the default root, with `<agent dir>` =
 * `PI_CODING_AGENT_DIR` or `~/.pi/agent`. Rows are cached per file mtime, so
 * a listing never rescans an unchanged file.
 */

import { spawn } from "node:child_process";
import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  type Stats,
} from "node:fs";
import path from "node:path";
import { env as processEnv } from "node:process";

import { warn } from "../../utils.js";

/** One listed pi session. */
export interface PiSessionRow {
  sessionId: string;
  cwd: string;
  /** The session's name when it has one (latest `session_info` entry), else its first user message. */
  title?: string;
  /** File mtime, ISO 8601. */
  updatedAt: string;
  /** Absolute path of the `.jsonl` file. */
  file: string;
  mtimeMs: number;
}

/**
 * How much of a file's head and tail is scanned for the title. A name set at
 * the first prompt (the generated title) sits near the head, a later rename
 * near the tail; neither read grows with the file.
 */
const TITLE_WINDOW_BYTES = 64 * 1024;
/** How many head bytes are read for the session header line. */
const HEADER_READ_BYTES = 64 * 1024;

/**
 * Resolve an executable by name across PATH, POSIX-style: no PATHEXT, no
 * shell. Returns undefined when nothing matches — never throws.
 */
export function findExecutable(
  name: string,
  env: NodeJS.ProcessEnv = processEnv,
): string | undefined {
  const dirs = (env["PATH"] ?? "").split(path.delimiter);
  for (const dir of dirs) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    try {
      const stat = statSync(candidate);
      if (!stat.isFile()) continue;
      if (!isExecutable(stat)) continue;
      return candidate;
    } catch {
      continue;
    }
  }
  return undefined;
}

function isExecutable(stat: Stats): boolean {
  // Any of the three exec bits set is pi's own notion of "runnable" for the
  // current user in practice; a stricter owner/group/world check would
  // misjudge the common 0755 case on another user's bin dir.
  return (stat.mode & 0o111) !== 0;
}

/** The pi agent config directory: `PI_CODING_AGENT_DIR`, else `~/.pi/agent`. */
export function piAgentDir(env: NodeJS.ProcessEnv = processEnv): string {
  const override = env["PI_CODING_AGENT_DIR"];
  if (override) return expandTilde(override, env);
  const home = env["HOME"] || env["USERPROFILE"] || "~";
  return path.join(home, ".pi", "agent");
}

/** Where pi files one cwd's sessions. */
export interface PiSessionLocation {
  dir: string;
  /**
   * True under the default root, which nests one `--<encoded cwd>--`
   * directory per cwd; a custom session dir is flat.
   */
  nested: boolean;
}

function resolveCwd(cwd: string): string {
  // pi encodes the cwd of its own process (`process.cwd()`): resolved, and
  // with symlinks followed — a client's symlinked cwd names the same place.
  try {
    return realpathSync(cwd);
  } catch {
    return path.resolve(cwd);
  }
}

/** The per-cwd directory name: `--<cwd with [/\\:] → - and leading / stripped>--`. */
export function encodedCwdDir(cwd: string): string {
  const resolved = resolveCwd(cwd);
  return `--${resolved.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}

/**
 * The directories pi may have filed a cwd's sessions in, most specific
 * first. A PROJECT `sessionDir` is listed together with the rungs under it:
 * pi reads project settings only for a project it trusts, and this adapter
 * does not guess at the trust store. Without a cwd the project level is out
 * of reach, and a relative setting resolves from this process's working
 * directory — the one the probe child's sessions are filed under.
 */
export function sessionLocations(
  cwd: string | undefined,
  env: NodeJS.ProcessEnv = processEnv,
): PiSessionLocation[] {
  const base = cwd ?? process.cwd();
  const override = env["PI_CODING_AGENT_SESSION_DIR"];
  if (override) return [customLocation(expandTilde(override, env), base, cwd, env)];

  const project = cwd ? settingsSessionDir(path.join(cwd, ".pi", "settings.json")) : undefined;
  const global = settingsSessionDir(path.join(piAgentDir(env), "settings.json"));
  const out: PiSessionLocation[] = [];
  if (project) out.push(customLocation(project, base, cwd, env));
  if (global) out.push(customLocation(global, base, cwd, env));
  if (!global) out.push(defaultLocation(cwd, env));
  return out;
}

function defaultLocation(cwd: string | undefined, env: NodeJS.ProcessEnv): PiSessionLocation {
  const root = path.join(piAgentDir(env), "sessions");
  return { dir: cwd ? path.join(root, encodedCwdDir(cwd)) : root, nested: true };
}

function customLocation(
  value: string,
  base: string,
  cwd: string | undefined,
  env: NodeJS.ProcessEnv,
): PiSessionLocation {
  const expanded = expandTilde(value, env);
  const dir = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(base, expanded);
  // pi treats a custom dir that names the cwd's own default dir as the default.
  if (cwd && dir === defaultLocation(cwd, env).dir) return defaultLocation(cwd, env);
  return { dir, nested: false };
}

interface CacheEntry {
  mtimeMs: number;
  row: PiSessionRow | null; // null = unparsable/empty; cached negative too
}
const rowCache = new Map<string, CacheEntry>();

/**
 * Stat the original spelling: resolving "link/.." first can skip the link.
 * Windows aliases can also name one directory with different realpath strings.
 * A fallback path can match only another fallback path. A missing directory
 * must never make us discard a known identity on the other side.
 */
function directoryKey(cwd: string): string {
  try {
    const stat = statSync(cwd, { bigint: true });
    if (stat.isDirectory() && stat.dev > 0n && stat.ino > 0n) {
      return `dir:${stat.dev}:${stat.ino}`;
    }
  } catch {
    // A historical directory may have moved or become inaccessible.
  }
  return `path:${resolveCwd(cwd)}`;
}

/**
 * List pi sessions, newest file first. A custom store can serve several
 * workspaces, and even the default encoding maps both a/b and a-b to a-b.
 * Match the header cwd before the adapter computes page boundaries.
 */
export function listSessions(
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
  } = {},
): PiSessionRow[] {
  const { cwd, env = processEnv } = options;
  const rows = scanSessionFiles(cwd, env);
  if (cwd === undefined) return rows;

  const workspace = directoryKey(cwd);
  const matches = new Map<string, boolean>([[cwd, true]]);
  return rows.filter((row) => {
    if (!path.isAbsolute(row.cwd)) return false;
    let match = matches.get(row.cwd);
    if (match === undefined) {
      match = directoryKey(row.cwd) === workspace;
      matches.set(row.cwd, match);
    }
    return match;
  });
}

/** An id lookup still needs files whose recorded workspace has since moved. */
function scanSessionFiles(cwd: string | undefined, env: NodeJS.ProcessEnv): PiSessionRow[] {
  const rows: PiSessionRow[] = [];
  const scanned = new Set<string>();
  for (const location of sessionLocations(cwd, env)) {
    for (const dir of sessionDirs(location)) {
      if (scanned.has(dir)) continue;
      scanned.add(dir);
      let files: string[];
      try {
        files = readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
      } catch {
        continue;
      }
      for (const file of files) {
        const row = rowFor(path.join(dir, file), env);
        if (row) rows.push(row);
      }
    }
  }
  rows.sort((a, b) => b.mtimeMs - a.mtimeMs || b.file.localeCompare(a.file));
  return rows;
}

/** The directories holding session files: a nested root's `--<cwd>--` entries, else the directory itself. */
function sessionDirs(location: PiSessionLocation): string[] {
  if (!location.nested || isCwdDirName(path.basename(location.dir))) return [location.dir];
  try {
    return readdirSync(location.dir)
      .filter((entry) => isCwdDirName(entry))
      .map((entry) => path.join(location.dir, entry));
  } catch {
    return [];
  }
}

function isCwdDirName(name: string): boolean {
  return name.startsWith("--") && name.endsWith("--");
}

/**
 * Find a session file by pi session id. With a cwd, that cwd's directories
 * are scanned first; the id may still belong to another cwd (a session first
 * run elsewhere), so the cwd-less directories are scanned too.
 */
export function findSessionRow(
  sessionId: string,
  env: NodeJS.ProcessEnv = processEnv,
  cwd?: string,
): PiSessionRow | undefined {
  const scoped = scanSessionFiles(cwd, env);
  const hit = scoped.find((row) => row.sessionId === sessionId);
  if (hit || !cwd) return hit;
  return scanSessionFiles(undefined, env).find((row) => row.sessionId === sessionId);
}

/**
 * Delete a session file the way pi does: the `trash` CLI when it is on PATH,
 * else `fs.rm`. Missing file = already deleted (idempotent).
 */
export async function deleteSessionFile(
  file: string,
  env: NodeJS.ProcessEnv = processEnv,
): Promise<void> {
  if (!existsSync(file)) return;
  const trash = findExecutable("trash", env);
  if (trash) {
    const ok = await new Promise<boolean>((resolve) => {
      const child = spawn(trash, [file], { stdio: "ignore" });
      child.on("error", () => resolve(false));
      child.on("exit", (code) => resolve(code === 0));
    });
    if (ok) return;
    warn(`pi sessions: trash failed for ${file}, falling back to rm`);
  }
  try {
    rmSync(file, { force: true });
  } catch (e) {
    warn(`pi sessions: failed to delete ${file}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** Drop the cached row for a file (after deletion tests). */
export function forgetSessionForTest(file: string): void {
  rowCache.delete(file);
}

// ---------- internals ----------

function rowFor(file: string, env: NodeJS.ProcessEnv): PiSessionRow | null {
  let mtimeMs: number;
  try {
    mtimeMs = statSync(file).mtimeMs;
  } catch {
    return null;
  }
  const cached = rowCache.get(file);
  if (cached && cached.mtimeMs === mtimeMs) return cached.row;
  const row = readRow(file, mtimeMs, env);
  rowCache.set(file, { mtimeMs, row });
  if (rowCache.size > 4096) {
    // Bounded: drop the oldest half when a huge history is listed at once.
    const keys = [...rowCache.keys()].slice(0, 2048);
    for (const key of keys) rowCache.delete(key);
  }
  return row;
}

function readRow(file: string, mtimeMs: number, _env: NodeJS.ProcessEnv): PiSessionRow | null {
  const header = readHeader(file);
  if (!header || header["type"] !== "session" || typeof header["id"] !== "string") return null;
  return {
    sessionId: header["id"],
    cwd: typeof header["cwd"] === "string" ? header["cwd"] : "",
    title: readTitle(file) ?? undefined,
    updatedAt: new Date(mtimeMs).toISOString(),
    file,
    mtimeMs,
  };
}

/** First line of the file, parsed (bounded read). */
function readHeader(file: string): Record<string, unknown> | null {
  const line = readFirstLine(file);
  if (!line) return null;
  try {
    return JSON.parse(line) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function readFirstLine(file: string): string | null {
  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch {
    return null;
  }
  try {
    const buffer = Buffer.alloc(HEADER_READ_BYTES);
    const bytes = readSync(fd, buffer, 0, buffer.length, null);
    const text = buffer.subarray(0, bytes).toString("utf8");
    const nl = text.indexOf("\n");
    return (nl >= 0 ? text.slice(0, nl) : text).replace(/\r$/, "");
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/**
 * The session's title the way pi shows one: its name when it has one — the
 * LATEST `session_info` entry of the two windows, searching from the file's
 * end (an empty name clears it, as in pi) — else its first user message, cut to the first
 * non-empty line and 80 characters like the provisional title a new session
 * is announced with. A rename that sits in the middle of a file larger than
 * both windows is not seen: the head's name, else the first message, stands in.
 */
function readTitle(file: string): string | null {
  let size: number;
  try {
    size = statSync(file).size;
  } catch {
    return null;
  }
  const window = Math.min(size, TITLE_WINDOW_BYTES);
  const head = readRange(file, 0, window);
  const headEnd = size > window ? head.lastIndexOf("\n") + 1 : head.length;
  const headLines = head.toString("utf8", 0, headEnd).split("\n");
  let tailLines: string[] = [];
  if (size > window) {
    // Include the preceding byte to recognize a line starting exactly at the boundary.
    const start = size - window - 1;
    const tail = readRange(file, start, window + 1);
    const firstLF = tail.indexOf("\n");
    // Skip the leading fragment and only the complete lines consumed by the head.
    // Even a shorter tail can finish the head's last partial line at EOF.
    const from = Math.max(firstLF + 1, headEnd - start);
    if (firstLF >= 0 && from < tail.length) {
      tailLines = tail.toString("utf8", from).split("\n");
    }
  }
  // The latest name wins. An empty name clears it rather than reviving an older one.
  for (const line of [...headLines, ...tailLines].reverse()) {
    const name = sessionInfoName(line);
    if (name === undefined) continue;
    return name === "" ? firstMessageTitle(headLines) : name;
  }
  // No name: pi's own fallback for an unnamed session is its first message.
  return firstMessageTitle(headLines);
}

/** The first user message of the head window as a title. */
function firstMessageTitle(headLines: string[]): string | null {
  for (const line of headLines) {
    if (!line.includes('"message"') || !line.includes('"user"')) continue;
    try {
      const message = (JSON.parse(line) as { message?: { role?: unknown; content?: unknown } })
        .message;
      if (message?.role !== "user") continue;
      const title = firstLine(message.content);
      if (title) return title;
    } catch {
      continue;
    }
  }
  return null;
}

/** A `session_info` line's name; undefined for any other line or an unnamed one. */
function sessionInfoName(line: string): string | undefined {
  if (!line.includes('"session_info"')) return undefined;
  try {
    const entry = JSON.parse(line) as { type?: string; name?: unknown };
    return entry.type === "session_info" && typeof entry.name === "string" ? entry.name : undefined;
  } catch {
    return undefined;
  }
}

/** A user message's text (a string or text blocks) cut to its first non-empty line, 80 characters. */
function firstLine(content: unknown): string | null {
  const text =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content
            .flatMap((block) => {
              const item = (block ?? {}) as Record<string, unknown>;
              return item["type"] === "text" && typeof item["text"] === "string"
                ? [item["text"]]
                : [];
            })
            .join("\n")
        : "";
  const line = text
    .split(/\r\n|\r|\n/)
    .map((candidate) => candidate.trim())
    .find((candidate) => candidate.length > 0);
  return line ? line.slice(0, 80) : null;
}

/** Up to `length` bytes from `start`, keeping complete lines on a read error. */
function readRange(file: string, start: number, length: number): Buffer {
  let fd: number;
  let buffer: Buffer;
  try {
    buffer = Buffer.alloc(length);
    fd = openSync(file, "r");
  } catch {
    return Buffer.alloc(0);
  }
  let offset = 0;
  try {
    while (offset < length) {
      const bytes = readSync(fd, buffer, offset, length - offset, start + offset);
      if (bytes === 0) break;
      offset += bytes;
    }
  } catch {
    // Unlike EOF, a failed read cannot confirm an unterminated final record.
    offset = buffer.subarray(0, offset).lastIndexOf("\n") + 1;
  } finally {
    closeSync(fd);
  }
  return buffer.subarray(0, offset);
}

function expandTilde(value: string, env: NodeJS.ProcessEnv): string {
  if (value === "~") return env["HOME"] ?? value;
  if (value.startsWith("~/")) {
    return path.join(env["HOME"] ?? "", value.slice(2));
  }
  return value;
}

/** The `sessionDir` setting of one settings.json, when it names one. */
function settingsSessionDir(file: string): string | undefined {
  try {
    if (!existsSync(file)) return undefined;
    const settings = JSON.parse(readTextFile(file)) as { sessionDir?: unknown };
    return typeof settings["sessionDir"] === "string" && settings["sessionDir"]
      ? settings["sessionDir"]
      : undefined;
  } catch {
    return undefined; // an unreadable settings file names nothing
  }
}

/** Small settings.json read for the `sessionDir` setting. */
function readTextFile(file: string): string {
  const fd = openSync(file, "r");
  try {
    const size = statSync(file).size;
    const buffer = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const bytes = readSync(fd, buffer, offset, size - offset, offset);
      if (bytes === 0) break;
      offset += bytes;
    }
    return buffer.subarray(0, offset).toString("utf8");
  } finally {
    closeSync(fd);
  }
}
