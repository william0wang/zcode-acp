/**
 * The in-place compiled executable (src/runtime.ts decides when a launch uses
 * it): `bun build --compile dist/cli.js`, built on the user's own machine for
 * the build it was taken from and reused by every later launch.
 *
 * Layout, under <zcode home>/v2/acp-compiled/:
 *   <key>/zcode-acp[.exe]   the executable
 *   <key>/build.json        what it was built from: fingerprint, package, Bun
 *   <key>.failed.json       the last build of that key failed, and with which Bun
 *   <key>.started.json      a background build of that key was started (mtime: when)
 * The key hashes the dist fingerprint, the package root and the platform, so
 * a rebuild, an upgrade, a second install and another architecture never
 * share one entry.
 *
 * Nothing here can break a launch. Every refusal and every failure answers
 * null, and the caller then runs the dist the way it always did. A failed
 * build is remembered so a broken toolchain is not re-probed on every launch;
 * it is retried when the Bun changes or the mark ages out.
 */

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";

import { readCodeFingerprint } from "./remote/code-fingerprint.js";
import { log, warn } from "./utils.js";

/** Where a build looks for its dist and keeps its output. Cheap to build: nothing is probed. */
export interface CacheEnv {
  /** This package's dist/ (cli.js and code-fingerprint.json live here). */
  distDir: string;
  /** Directory of the whole cache. */
  cacheRoot: string;
  platform: string;
  exeName: string;
}

/** Everything a build additionally needs; the Bun probe is the costly part. */
export interface BuildEnv extends CacheEnv {
  /** The Bun that compiles, or null when none qualifies. */
  bun: { path: string; version: string } | null;
  /** What a healthy executable prints for `--version`. */
  version: string;
  /** A real interpreter, baked into the executable for the launches it cannot serve itself. */
  launcher: { command: string; preArgs: string[] };
  /** Environment the build's children run in. */
  env: NodeJS.ProcessEnv;
  /** Runs one child to completion. */
  run: RunFn;
}

export interface RunResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

export interface RunOptions {
  timeoutMs: number;
  env?: NodeJS.ProcessEnv;
  /** What the child reads on stdin before it closes. */
  input?: string;
  cwd?: string;
}

export type RunFn = (command: string, args: readonly string[], opts: RunOptions) => RunResult;

export const defaultRun: RunFn = (command, args, opts) => {
  const res = spawnSync(command, args, {
    encoding: "utf8",
    timeout: opts.timeoutMs,
    env: opts.env,
    input: opts.input,
    cwd: opts.cwd,
    maxBuffer: 16 * 1024 * 1024,
    stdio: [opts.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
  });
  return {
    status: res.status,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
    ...(res.error ? { error: res.error } : {}),
  };
};

export interface BuildRecord {
  key: string;
  fingerprint: string;
  /** The package the executable was compiled from. */
  sourceRoot: string;
  version: string;
  /** The Bun that built it. */
  bun: string;
  builtAt: number;
}

interface FailedMark {
  key: string;
  fingerprint: string;
  sourceRoot: string;
  /** The Bun that failed. */
  bun: string;
  reason: string;
  at: number;
}

/** Flag sets tried in order: bytecode moves parsing to build time but rejects some sources, so a plain build backs it up. */
const RECIPES: readonly (readonly string[])[] = [["--minify", "--sourcemap", "--bytecode"], []];

/** Upper bounds for the two children a build runs (measured: ~1 s and ~0.2 s warm on an Apple-silicon Mac). */
const BUILD_TIMEOUT_MS = 120_000;
const SMOKE_TIMEOUT_MS = 30_000;

/** A failed build is not retried for this long with the same Bun; a later Bun, or time, clears it. */
const FAILED_RETRY_AFTER_MS = 24 * 60 * 60 * 1000;

/** An entry directory younger than this may be another build mid-install — never swept. */
const KEEP_YOUNG_MS = 10 * 60 * 1000;

/** How long after one launch started the background build of a dist no other launch starts it again. */
const BACKGROUND_BUILD_TTL_MS = 60_000;

/** An entry directory, or one of the two records kept beside the entries. */
const CACHE_NAME = /^[0-9a-f]{32}(\.(failed|started)\.json)?$/;

/** The request every editor opens a bridge with, followed by end-of-input. */
const HANDSHAKE = `${JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: 1, clientCapabilities: {} },
})}\n`;

/** Whether `out` carries the handshake's answer: a result for the request sent. */
function handshakeAnswered(out: string): boolean {
  return out.split("\n").some((line) => {
    try {
      const msg = JSON.parse(line) as { id?: unknown; result?: unknown };
      return msg.id === 1 && typeof msg.result === "object" && msg.result !== null;
    } catch {
      return false;
    }
  });
}

/**
 * Why the fresh executable at `tmp` cannot serve a launch, or null. The
 * version line proves the build-time constant parsed and main ran; this
 * proves the rest — `server` loads the bridge's whole module graph, with
 * every dependency the bundle could or could not follow. A build that fails
 * only here would take every editor launch down with it, because the handover
 * mirrors the child's fate.
 *
 * The bridge under test gets an empty home and nothing else of the user's: it
 * must register with no hub, read no config and touch no store.
 */
function serveFailure(env: BuildEnv, tmp: string): string | null {
  const home = mkdtempSync(path.join(tmpdir(), "zcode-acp-smoke-"));
  try {
    const smoke = env.run(tmp, ["server"], {
      timeoutMs: SMOKE_TIMEOUT_MS,
      cwd: home,
      env: {
        PATH: env.env.PATH ?? "",
        HOME: home,
        ZCODE_HOME: path.join(home, ".zcode"),
        XDG_CONFIG_HOME: path.join(home, "xdg"),
      },
      input: HANDSHAKE,
    });
    if (smoke.error || smoke.status !== 0) {
      return `the new executable did not serve an ACP handshake ${describe(smoke)}`;
    }
    return handshakeAnswered(smoke.stdout)
      ? null
      : "the new executable answered no ACP initialize request";
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

/** Why a build would not run, or null when it would. */
export type BuildBlocker = "no-fingerprint" | "windows" | "no-bun" | "failed-recently";

/** The cache key of one dist: its fingerprint, the package it belongs to, and the platform it runs on. */
export function compiledKey(
  env: Pick<CacheEnv, "distDir" | "platform">,
  fingerprint: string,
): string {
  return createHash("sha256")
    .update(
      `${fingerprint}\n${path.resolve(env.distDir, "..")}\n${env.platform}\n${process.arch}\n`,
    )
    .digest("hex")
    .slice(0, 32);
}

interface Layout {
  dir: string;
  binary: string;
  record: string;
  failed: string;
}

function layout(env: CacheEnv, key: string): Layout {
  const dir = path.join(env.cacheRoot, key);
  return {
    dir,
    binary: path.join(dir, env.exeName),
    record: path.join(dir, "build.json"),
    failed: path.join(env.cacheRoot, `${key}.failed.json`),
  };
}

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

function writeJson(file: string, value: unknown): void {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(tmp, file);
}

function describe(res: RunResult): string {
  if (res.error) return `failed (${res.error.message})`;
  const tail = res.stderr.trim().split("\n").at(-1)?.trim() ?? "";
  return `${res.status === null ? "was killed" : `exited ${res.status}`}${tail ? `: ${tail.slice(0, 300)}` : ""}`;
}

/**
 * Whether `entry` still names what it was made for: the package is installed
 * and its dist carries the fingerprint the entry was built from (or failed
 * with). A dist without a fingerprint file counts as moved on — nothing will
 * look the entry up again.
 */
function sourceIsCurrent(entry: { sourceRoot?: unknown; fingerprint?: unknown }): boolean {
  if (typeof entry.sourceRoot !== "string" || typeof entry.fingerprint !== "string") return false;
  return readCodeFingerprint(path.join(entry.sourceRoot, "dist")) === entry.fingerprint;
}

/**
 * The executable built from this dist, when one is installed and still
 * matches it. A lookup alone — nothing is built, started or written.
 */
export function findCompiled(env: CacheEnv): string | null {
  const fingerprint = readCodeFingerprint(env.distDir);
  if (!fingerprint) return null;
  const at = layout(env, compiledKey(env, fingerprint));
  const record = readJson<BuildRecord>(at.record);
  if (!record || record.key !== path.basename(at.dir) || record.fingerprint !== fingerprint) {
    return null;
  }
  return existsSync(at.binary) ? at.binary : null;
}

function failedRecently(at: Layout, key: string, bunVersion: string): FailedMark | null {
  const mark = readJson<FailedMark>(at.failed);
  if (!mark || mark.key !== key || typeof mark.bun !== "string") return null;
  return mark.bun === bunVersion && Date.now() - mark.at < FAILED_RETRY_AFTER_MS ? mark : null;
}

/**
 * Why a build of this dist would not run, or null when it would. `force`
 * ignores a failure on record (ZCODE_ACP_COMPILE=1: rebuild now) — nothing
 * else: Windows is not built for, whatever it finds (a running executable
 * cannot be replaced there, and none of the launch path was ever tried on it).
 */
export function buildBlocker(
  env: BuildEnv,
  options: { force?: boolean } = {},
): BuildBlocker | null {
  const fingerprint = readCodeFingerprint(env.distDir);
  if (!fingerprint) return "no-fingerprint";
  if (env.platform === "win32") return "windows";
  if (!env.bun) return "no-bun";
  if (options.force) return null;
  const key = compiledKey(env, fingerprint);
  return failedRecently(layout(env, key), key, env.bun.version) ? "failed-recently" : null;
}

/** Said after a failed attempt: the optimized build is backed by a plain one. */
const retryNote = (flags: readonly string[]): string =>
  flags.length > 0 ? " — retrying without --minify/--sourcemap/--bytecode" : "";

/** Partials of builds that were killed (their pid went with them); a fresh one may be another build in flight. */
function dropStalePartials(dir: string, own: string): void {
  try {
    for (const name of readdirSync(dir)) {
      if (!name.startsWith(".building-")) continue;
      const partial = path.join(dir, name);
      if (partial !== own && Date.now() - statSync(partial).mtimeMs > KEEP_YOUNG_MS) {
        rmSync(partial, { force: true });
      }
    }
  } catch {
    // best-effort
  }
}

/**
 * Move a verified build into place, start it once there, and land the record
 * last, so a half-installed entry is never picked up. The start at the final
 * path is macOS's one-time assessment of a new executable (about a second, per
 * PATH — the rename voids the one the build path just paid): paid here, where
 * nobody waits on a handshake, it is not paid by the first launch after the
 * build, nor by the hub's restart onto it.
 */
function install(tmp: string, at: Layout, record: BuildRecord, warm: () => void): boolean {
  try {
    try {
      renameSync(tmp, at.binary);
    } catch {
      // Windows keeps a running executable locked: drop the stale one and retry once.
      rmSync(at.binary, { force: true });
      renameSync(tmp, at.binary);
    }
    try {
      warm();
    } catch {
      // The same file served the same start at its build path; one that fails
      // here is the next launch's to report and drop.
    }
    writeJson(at.record, record);
    return true;
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    warn(`compile: cannot install ${at.binary} (${reason}) — the dist keeps serving`);
    rmSync(tmp, { force: true });
    return false;
  }
}

/**
 * Drop what no launch will use again: executables and failure marks whose
 * source moved on (a rebuild, an upgrade, an uninstalled package), started
 * records, and leftovers of builds that were killed. Best-effort — where the
 * platform refuses to unlink a running executable it is merely left for the
 * next sweep. Returns how many went.
 *
 * Only what this cache laid out is ever removed, and every part of it is
 * named by a key: anything else in the directory stays.
 */
export function sweepCompiledCache(env: CacheEnv, keepKey: string): number {
  let names: string[];
  try {
    names = readdirSync(env.cacheRoot);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of names) {
    if (!CACHE_NAME.test(name)) continue;
    const full = path.join(env.cacheRoot, name);
    try {
      const stat = statSync(full);
      if (name.endsWith(".started.json")) {
        if (Date.now() - stat.mtimeMs > KEEP_YOUNG_MS) {
          rmSync(full, { force: true });
          removed += 1;
        }
        continue;
      }
      if (name.endsWith(".failed.json")) {
        if (!sourceIsCurrent(readJson<FailedMark>(full) ?? {})) {
          rmSync(full, { force: true });
          removed += 1;
        }
        continue;
      }
      if (name === keepKey) continue;
      if (!stat.isDirectory()) continue;
      const record = readJson<BuildRecord>(path.join(full, "build.json"));
      const complete = record !== null && record.key === name && sourceIsCurrent(record);
      // Without a current record the directory is an interrupted install —
      // unless it is too young to be one.
      if (!complete && Date.now() - stat.mtimeMs > KEEP_YOUNG_MS) {
        rmSync(full, { recursive: true, force: true });
        removed += 1;
      }
    } catch {
      // best-effort
    }
  }
  return removed;
}

/**
 * Record that a background build of this dist starts now, and answer whether
 * this caller is the one to run it: editors open several bridges at once, and
 * each launch that finds no executable would start the same build (about one
 * second and 700 MB each). The record's exclusive create is the whole
 * decision and its age is all that is read — a build that was killed costs
 * the launches of one minute their background build, and nothing else.
 */
export function noteBackgroundBuild(env: CacheEnv): boolean {
  const fingerprint = readCodeFingerprint(env.distDir);
  if (!fingerprint) return false;
  const key = compiledKey(env, fingerprint);
  const record = path.join(env.cacheRoot, `${key}.started.json`);
  try {
    mkdirSync(env.cacheRoot, { recursive: true });
    writeFileSync(record, `${JSON.stringify({ key, pid: process.pid, at: Date.now() })}\n`, {
      flag: "wx",
    });
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") return false;
  }
  try {
    if (Date.now() - statSync(record).mtimeMs <= BACKGROUND_BUILD_TTL_MS) return false;
    const now = new Date();
    utimesSync(record, now, now);
    return true;
  } catch {
    return false;
  }
}

/**
 * Drop the executable at `binary`: it is on record but could not be started.
 * The failure is marked like a failed build, so the next launches run the
 * dist instead of rebuilding — and failing the same way — on every start.
 * Only a directory this cache laid out is ever removed.
 */
export function forgetCompiled(binary: string, reason: string): void {
  const dir = path.dirname(binary);
  try {
    const record = readJson<BuildRecord>(path.join(dir, "build.json"));
    const exeName = process.platform === "win32" ? "zcode-acp.exe" : "zcode-acp";
    if (!record || record.key !== path.basename(dir) || path.join(dir, exeName) !== binary) return;
    rmSync(dir, { recursive: true, force: true });
    writeJson(path.join(path.dirname(dir), `${record.key}.failed.json`), {
      key: record.key,
      fingerprint: record.fingerprint,
      sourceRoot: record.sourceRoot,
      bun: record.bun,
      reason: `the built executable could not be started (${reason})`,
      at: Date.now(),
    } satisfies FailedMark);
    warn(`compile: dropped ${binary} (${reason}) — the dist serves until the next build`);
  } catch {
    // best-effort
  }
}

/**
 * Build the executable of this dist, synchronously, and return its path — or
 * null, having said why on stderr (every failure leaves the launch to the
 * caller's interpreted path). A build that fails is put on record so the next
 * launch does not repeat it; `force` builds regardless of that record.
 */
export function compileInPlace(env: BuildEnv, options: { force?: boolean } = {}): string | null {
  const fingerprint = readCodeFingerprint(env.distDir);
  const blocker = buildBlocker(env, options);
  if (!fingerprint || blocker) {
    log(`compile: nothing to do (${blocker ?? "no-fingerprint"})`);
    return null;
  }
  // Several callers arrive here for a dist whose executable another build
  // installed meanwhile — a stale executable handing a launch back, the hub
  // poke of a rebuild that changed nothing — and building again would only
  // cost them the seconds (the hub's clients are offline for exactly those
  // of its restart).
  const installed = options.force ? null : findCompiled(env);
  if (installed) {
    log(`compile: nothing to do (${installed} is current)`);
    return installed;
  }
  const bun = env.bun!;
  const key = compiledKey(env, fingerprint);
  const at = layout(env, key);
  const cliJs = path.join(env.distDir, "cli.js");
  if (!existsSync(cliJs)) {
    warn(`compile: ${cliJs} is missing — the dist is incomplete, nothing compiled`);
    return null;
  }
  try {
    mkdirSync(at.dir, { recursive: true });
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    warn(`compile: cannot create ${at.dir} (${reason}) — nothing compiled`);
    return null;
  }
  const tmp = path.join(at.dir, `.building-${process.pid}${path.extname(env.exeName)}`);
  dropStalePartials(at.dir, tmp);
  const childEnv = { ...env.env };
  // The executable under test must act as itself, not as a Bun CLI.
  delete childEnv.BUN_BE_BUN;
  // A JSON text wrapped as a JS string literal: the one build-time constant
  // (src/standalone.ts reads it).
  const define = `--define=__ZCODE_ACP_STANDALONE__=${JSON.stringify(
    JSON.stringify({
      sourceRoot: path.resolve(env.distDir, ".."),
      fingerprint,
      version: env.version,
      launcher: env.launcher,
    }),
  )}`;
  let failure = "no build ran";
  for (const flags of RECIPES) {
    const started = Date.now();
    const built = env.run(
      bun.path,
      [
        "build",
        "--compile",
        ...flags,
        "--compile-exec-argv=--smol",
        define,
        "--outfile",
        tmp,
        cliJs,
      ],
      {
        timeoutMs: BUILD_TIMEOUT_MS,
        env: childEnv,
        // The package's own directory, never the project the launch came from: nothing a project holds (.env, bunfig.toml, tsconfig paths) may reach the build.
        cwd: path.resolve(env.distDir, ".."),
      },
    );
    // --sourcemap embeds the map in the executable (stack traces name the
    // dist files) AND drops a copy next to the output; only the first is
    // wanted — the copy would outlive the build as a stale partial.
    rmSync(`${tmp}.map`, { force: true });
    if (built.error || built.status !== 0 || !existsSync(tmp)) {
      failure = `bun build ${describe(built)}`;
      log(`compile: ${failure}${retryNote(flags)}`);
      continue;
    }
    // The only trust put in a fresh build before a launch is handed to it: it
    // must come up as THIS build, and it must serve the launch an editor
    // starts with. A version line proves the whole build chain — an
    // executable whose constant did not parse never reaches main (it sees no
    // entry of its own and exits 0 silently); the handshake proves the rest.
    const refuse = (why: string): void => {
      failure = why;
      log(`compile: ${failure}${retryNote(flags)}`);
      rmSync(tmp, { force: true });
    };
    const smoke = env.run(tmp, ["--version"], { timeoutMs: SMOKE_TIMEOUT_MS, env: childEnv });
    if (smoke.error || smoke.status !== 0 || smoke.stdout.trim() !== env.version) {
      refuse(`the new executable did not answer --version with ${env.version} ${describe(smoke)}`);
      continue;
    }
    const unserved = serveFailure(env, tmp);
    if (unserved) {
      refuse(unserved);
      continue;
    }
    if (
      !install(
        tmp,
        at,
        {
          key,
          fingerprint,
          sourceRoot: path.resolve(env.distDir, ".."),
          version: env.version,
          bun: bun.version,
          builtAt: started,
        },
        // in place: nothing of the user's is read, --version returns before main
        () => {
          env.run(at.binary, ["--version"], { timeoutMs: SMOKE_TIMEOUT_MS, env: childEnv });
        },
      )
    ) {
      return null;
    }
    log(`compile: built ${at.binary} with bun ${bun.version} in ${Date.now() - started} ms`);
    rmSync(at.failed, { force: true });
    sweepCompiledCache(env, key);
    return at.binary;
  }
  try {
    writeJson(at.failed, {
      key,
      fingerprint,
      sourceRoot: path.resolve(env.distDir, ".."),
      bun: bun.version,
      reason: failure,
      at: Date.now(),
    } satisfies FailedMark);
  } catch {
    // the mark is an optimization; without it the next launch simply retries
  }
  warn(`compile: no executable for this build — the dist keeps serving as before (${failure})`);
  return null;
}
