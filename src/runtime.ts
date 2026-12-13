/**
 * Runtime launcher: which interpreter — or which executable — runs this
 * package's own processes, and how one launch hands over to it.
 *
 * Preference, for every long-lived process (bridge, hub, serve, TUI agent):
 *
 *   1. The executable compiled in place from this very dist (src/compiled.ts):
 *      one bundle serves every entry and nothing is resolved from disk at
 *      start. No launch waits for the build — the one that finds no
 *      executable yet starts a build in the background and runs as it always
 *      did; the next finds it.
 *   2. Bun >= 1.4 with `--smol`. Why 1.4 minimum: measured on this package,
 *      1.3.x had no memory benefit over Node (~84 MB vs 81 MB idle), while
 *      1.4.x runs the bridge in ~58 MB (47 MB with --smol) vs Node's 81 MB —
 *      decisive for users running many concurrent sessions.
 *   3. The current Node interpreter.
 *
 * A handover REPLACES the process that started it wherever the interpreter can
 * (`process.execve`: POSIX, Node >= 22.15, Bun) — the editor's child, its pid
 * and its stdio, simply becomes the runtime that holds the launch, and no
 * interpreter stays beside the bridge for its whole life (a parked Node first
 * hop cost ~53 MB per bridge). Only where it cannot (Windows, an older Node)
 * is the launch spawned and the first hop left beside it to mirror its exit.
 *
 * The zcode backend subprocess is NOT covered — `zcode.cjs` unconditionally
 * loads `node:sea`, which Bun does not implement, so backend resolution stays
 * on real Node (src/backend/resolve.ts).
 *
 * ZCODE_ACP_RUNTIME selects the interpreter: "node" forces Node
 * (troubleshooting escape hatch; it also switches the compiled executable
 * off), "bun" prefers Bun and warns when unavailable, unset/auto prefers Bun
 * silently when a >=1.4 install is found. ZCODE_ACP_COMPILE selects the
 * executable: "0" never builds or uses it, "1" builds it now and hands the
 * launch to it, unset builds in the background. Failures of a probe or a
 * build never block startup — the interpreted launch is always the fallback.
 */

import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import {
  buildBlocker,
  compileInPlace,
  defaultRun,
  findCompiled,
  forgetCompiled,
  noteBackgroundBuild,
} from "./compiled.js";
import type { BuildEnv, CacheEnv, RunFn } from "./compiled.js";
import { isStandalone, packageFile, standaloneInfo, standaloneIsStale } from "./standalone.js";
import { AGENT_INFO, log, warn, zcodeHomeDirFor } from "./utils.js";

/** Interpreter decision for spawning one of this package's JS entries. */
export interface RuntimeLaunch {
  command: string;
  /** Interpreter flags placed before the JS entry (e.g. ["--smol"] for Bun). */
  preArgs: string[];
}

/**
 * How to start one child: the full argv, plus an environment when the child
 * cannot simply inherit this process's.
 */
export interface ChildLaunch {
  command: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
}

/** The internal subcommand the detached build runs — handled before anything else in cli.ts. */
export const COMPILE_SUBCOMMAND = "__compile";

/** Minimum Bun version with the Rust-rewrite memory wins (see module doc). */
const MIN_BUN = { major: 1, minor: 4 };

/** `which bin` — resolve a binary on PATH without external deps. */
function whichSync(bin: string): string | null {
  try {
    const out = execFileSync("which", [bin], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}

/** Well-known Bun install locations, tried around the PATH lookup. */
function bunCandidates(): string[] {
  const cands = [
    path.join(homedir(), ".bun", "bin", "bun"), // official installer default
    "/opt/homebrew/bin/bun",
    "/usr/local/bin/bun",
  ];
  const onPath = whichSync("bun");
  if (onPath) cands.unshift(onPath);
  return cands.filter((c, i, a) => c && a.indexOf(c) === i);
}

/** Parse "1.4.2" → [1, 4, 2]; null when unparseable. */
export function parseBunVersion(out: string): [number, number, number] | null {
  const m = out.trim().match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/** True when the parsed version meets MIN_BUN. Pure — exported for tests. */
export function bunVersionOk(v: [number, number, number] | null): boolean {
  if (!v) return false;
  return v[0] > MIN_BUN.major || (v[0] === MIN_BUN.major && v[1] >= MIN_BUN.minor);
}

/** Find a >=MIN_BUN bun binary, or null. Result cached for the process. */
let bunCache: { path: string; version: string } | null | undefined;

function detectBunEntry(): { path: string; version: string } | null {
  if (bunCache !== undefined) return bunCache;
  bunCache = null;
  for (const cand of bunCandidates()) {
    if (!existsSync(cand)) continue;
    try {
      const out = execFileSync(cand, ["--version"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 3000,
      });
      if (bunVersionOk(parseBunVersion(out))) {
        bunCache = { path: cand, version: out.trim() };
        startedHere.add(cand);
        break;
      }
      log(
        `runtime: bun at ${cand} is ${out.trim()} (< ${MIN_BUN.major}.${MIN_BUN.minor}) — staying on node`,
      );
    } catch (e) {
      log(`runtime: bun probe failed at ${cand} (${e instanceof Error ? e.message : String(e)})`);
    }
  }
  return bunCache;
}

export function detectBun(): string | null {
  return detectBunEntry()?.path ?? null;
}

/** Reset every per-process memo and test seam. */
export function resetRuntimeCache(): void {
  bunCache = undefined;
  plainMemo = undefined;
  distDirOverride = undefined;
  execChild = replaceOrMirror;
  replaceSelf = canReplaceSelf();
  startedHere.clear();
  buildBeforeHandBack = compileInChild;
  startBuild = scheduleCompile;
}

let distDirOverride: string | undefined;

/** Point the compile path at another dist (tests build a fake one). */
export function useDistDirForTests(distDir: string | undefined): void {
  distDirOverride = distDir;
}

/**
 * ZCODE_ACP_COMPILE: "0" never builds or uses the executable (the way back to
 * the interpreted launch), "1" builds it now and hands the launch to it,
 * anything else builds in the background. ZCODE_ACP_RUNTIME=node implies "0".
 */
function compilePolicy(env: NodeJS.ProcessEnv = process.env): "off" | "force" | "auto" {
  if ((env.ZCODE_ACP_RUNTIME ?? "").trim().toLowerCase() === "node") return "off";
  const raw = (env.ZCODE_ACP_COMPILE ?? "").trim().toLowerCase();
  if (/^(0|off|false|no)$/.test(raw)) return "off";
  return /^(1|force)$/.test(raw) ? "force" : "auto";
}

/** This package's dist/ — the directory this module was loaded from. */
function ownDistDir(): string {
  return distDirOverride ?? fileURLToPath(new URL(".", import.meta.url));
}

function cacheEnv(env: NodeJS.ProcessEnv): CacheEnv {
  return {
    distDir: ownDistDir(),
    // Absolute: a relative ZCODE_HOME must not put a relative path on a launch
    // line — the hub starts serve bridges in the workspace's directory, where
    // that path would name nothing.
    cacheRoot: path.resolve(zcodeHomeDirFor(env), "v2", "acp-compiled"),
    platform: process.platform,
    exeName: process.platform === "win32" ? "zcode-acp.exe" : "zcode-acp",
  };
}

function buildEnv(env: NodeJS.ProcessEnv, run: RunFn = defaultRun): BuildEnv {
  return {
    ...cacheEnv(env),
    bun: detectBunEntry(),
    version: AGENT_INFO.version,
    // The interpreter of this very launch: what the executable falls back to
    // when it needs a real one.
    launcher: { command: process.execPath, preArgs: process.versions.bun ? ["--smol"] : [] },
    env,
    run,
  };
}

/**
 * The executable compiled from the dist this process runs from, when a
 * launch may use it. A lookup alone: null when none is installed, when the
 * policy keeps launches interpreted — and never inside an executable, which
 * IS the runtime already.
 */
export function compiledExecutable(): string | null {
  if (isStandalone()) return process.execPath;
  if (compilePolicy() === "off") return null;
  return findCompiled(cacheEnv(process.env));
}

/**
 * The arguments the compiled executable takes in place of a dist entry: one
 * bundle serves every entry, and the CLI dispatch of `dist/cli.js` — the
 * entry it was built from — tells them apart. null for a file the executable
 * cannot stand in for.
 */
export function entryArgsOf(entry: string): string[] | null {
  const normalized = entry.replace(/\\/g, "/");
  const name = normalized.slice(normalized.lastIndexOf("/") + 1);
  // npm bin symlinks keep their invoked name in argv[1].
  if (name === "zcode-acp-server") return ["server"];
  if (name === "zcode-acp" || name === "cli.js") return [];
  if (normalized.endsWith("/dist/index.js")) return ["server"];
  if (normalized.endsWith("/bin/hub.js")) return ["hub"];
  return null;
}

/**
 * The interpreter decision for an ordinary launch. When already running
 * under Bun, reuses it (execPath) — no nested re-resolution.
 */
function resolveRuntime(): RuntimeLaunch {
  if (process.versions.bun) return { command: process.execPath, preArgs: ["--smol"] };
  const policy = (process.env.ZCODE_ACP_RUNTIME ?? "").trim().toLowerCase();
  if (policy === "node") return { command: process.execPath, preArgs: [] };
  const bun = detectBun();
  if (bun) return { command: bun, preArgs: ["--smol"] };
  if (policy === "bun") {
    warn(
      "runtime: ZCODE_ACP_RUNTIME=bun but no bun >= " +
        `${MIN_BUN.major}.${MIN_BUN.minor} found — falling back to node`,
    );
  }
  return { command: process.execPath, preArgs: [] };
}

/** `which node` — what an executable turns to when it holds no interpreter of its own. */
function findNode(): string | null {
  return whichSync("node");
}

let plainMemo: RuntimeLaunch | null | undefined;

/**
 * A real interpreter for the files that must be read from disk even inside
 * an executable (Martty's wrapper, the pi adapter, the OS-keyring read, a
 * dist entry it hands a launch to). The choice an ordinary launch makes: a
 * Bun >= 1.4 on this machine, else the interpreter that started the
 * executable's first launch while it is still installed, else a Node on the
 * PATH — uninstalling Bun must not strand the executable's helpers on a
 * machine that still has a Node. ZCODE_ACP_RUNTIME=node puts that Node first,
 * as it does for an ordinary launch. null when none is left.
 */
export function plainRuntime(): RuntimeLaunch | null {
  if (!isStandalone()) return resolveRuntime();
  if (plainMemo !== undefined) return plainMemo;
  const of = (command: string | null, preArgs: string[]): RuntimeLaunch | null =>
    command ? { command, preArgs } : null;
  const baked = standaloneInfo()?.launcher;
  const bun = of(detectBun(), ["--smol"]);
  const launcher = of(
    baked && existsSync(baked.command) ? baked.command : null,
    baked?.preArgs ?? [],
  );
  const node = of(findNode(), []);
  const wantsNode = (process.env.ZCODE_ACP_RUNTIME ?? "").trim().toLowerCase() === "node";
  plainMemo = wantsNode ? (node ?? bun ?? launcher) : (bun ?? launcher ?? node);
  return plainMemo;
}

/**
 * How this process starts `jsFile`, a file of this package, right now.
 *
 * An entry — dist/cli.js, dist/index.js, dist/bin/hub.js, or a bin symlink to
 * the first — goes to the compiled executable when this process may use one,
 * with the arguments of {@link entryArgsOf}; otherwise under the interpreter
 * of {@link resolveRuntime}, flags and file on the argv. Any other file is
 * read from disk under a real interpreter.
 */
export function packageLaunch(jsFile: string, ...rest: string[]): ChildLaunch {
  const entry = entryArgsOf(jsFile);
  if (isStandalone()) {
    // Its own path only while the dist it was built from has not moved on:
    // the next build then sweeps that entry — under processes still running
    // from it (a hub, a serve bridge). Those keep running, the bundle needs
    // no disk, and launch through the dist from then on, as the hand-back does.
    if (!entry) return diskFileLaunch(jsFile, rest);
    return standaloneIsStale()
      ? diskCliLaunch(...entry, ...rest)
      : { command: process.execPath, args: [...entry, ...rest] };
  }
  const executable = entry ? compiledExecutable() : null;
  if (entry && executable) return { command: executable, args: [...entry, ...rest] };
  const rt = resolveRuntime();
  return { command: rt.command, args: [...rt.preArgs, jsFile, ...rest] };
}

/**
 * A file of this package that is NOT an entry the executable can stand in
 * for (Martty's Node wrapper, the pi adapter): it is read from disk under a
 * real interpreter. An ordinary run uses this process's own, with no flags;
 * an executable has none and answers {@link plainRuntime} — null when the
 * machine holds no interpreter left, and the caller must say so.
 */
export function ownInterpreterLaunch(jsFile: string, ...rest: string[]): ChildLaunch | null {
  if (!isStandalone()) return { command: process.execPath, args: [jsFile, ...rest] };
  const plain = plainRuntime();
  return plain ? { command: plain.command, args: [...plain.preArgs, jsFile, ...rest] } : null;
}

function diskFileLaunch(jsFile: string, rest: string[]): ChildLaunch {
  const plain = plainRuntime();
  return plain
    ? { command: plain.command, args: [...plain.preArgs, jsFile, ...rest] }
    : actAsBunLaunch(jsFile, rest);
}

/** The executable as a Bun for one child that has no interpreter left to run it. */
function actAsBunLaunch(jsFile: string, rest: string[]): ChildLaunch {
  return {
    command: process.execPath,
    args: ["--smol", jsFile, ...rest],
    env: { ...process.env, BUN_BE_BUN: "1" },
  };
}

/**
 * A file of this package FROM DISK, under a real interpreter — never the
 * executable, whatever this process is: for whatever must not ride on the
 * executable's place in the cache (a newer build sweeps it). An ordinary run
 * takes the interpreter of an ordinary launch; inside an executable see
 * {@link diskCliLaunch}.
 */
export function distFileLaunch(jsFile: string, ...rest: string[]): ChildLaunch {
  if (!isStandalone()) {
    const rt = resolveRuntime();
    return { command: rt.command, args: [...rt.preArgs, jsFile, ...rest] };
  }
  return diskFileLaunch(jsFile, rest);
}

/**
 * The CLI entry of this package from disk ({@link distFileLaunch}): the hub's
 * terminal script, the launch a stale executable hands back, and the hub's
 * launchd job when it runs inside an executable. The dist entry then decides
 * the runtime itself, exactly as an editor's launch would.
 *
 * Inside an executable with no interpreter left, the last resort is the
 * executable acting as Bun for that one child (`BUN_BE_BUN=1` in `env`). The
 * dist entry deletes the variable before anything else runs, so it never
 * reaches a grandchild — which is why this one always names the CLI entry.
 */
/** The dist's CLI entry, read from disk — where an executable hands a launch back to. */
function distCliJs(): string {
  return packageFile("dist/cli.js", fileURLToPath(new URL("./cli.js", import.meta.url)));
}

export function diskCliLaunch(...args: string[]): ChildLaunch {
  return distFileLaunch(distCliJs(), ...args);
}

/**
 * `<interpreter> -e <script>`: an inline script is not a package file. An
 * executable runs one only when it is told to be Bun — as itself it reads
 * the tokens as its own command line and exits, and the backend watchdog
 * would silently never start.
 */
export function inlineScriptLaunch(args: readonly string[]): ChildLaunch {
  if (!isStandalone()) return { command: process.execPath, args: [...args] };
  // Once the dist moved on a real interpreter runs the script: the
  // executable's own path is the next build's to sweep (see packageLaunch).
  const plain = standaloneIsStale() ? plainRuntime() : null;
  if (plain) return { command: plain.command, args: [...plain.preArgs, ...args] };
  return { command: process.execPath, args: [...args], env: { ...process.env, BUN_BE_BUN: "1" } };
}

/**
 * Build the executable of this dist now, in this process — the `__compile`
 * child's whole job. null inside an executable, and when ZCODE_ACP_COMPILE
 * switches the executable off: an explicit `__compile` obeys the switch too.
 */
export function compileThisBuild(): string | null {
  if (isStandalone() || compilePolicy() === "off") return null;
  return compileInPlace(buildEnv(process.env));
}

/**
 * Start the build of this dist as a detached child and return at once: no
 * launch ever waits for it. A no-op when a build could not succeed, and when
 * another launch started one within the last minute — editors open several
 * bridges at once, and each would start the same build.
 */
export function scheduleCompile(): void {
  try {
    const env = buildEnv(process.env);
    if (buildBlocker(env) || !noteBackgroundBuild(env)) return;
    const child = spawn(
      process.execPath,
      [
        ...(process.versions.bun ? ["--smol"] : []),
        path.join(env.distDir, "cli.js"),
        COMPILE_SUBCOMMAND,
      ],
      { detached: true, stdio: "ignore", windowsHide: true },
    );
    // A spawn failure must not crash the launch it was meant to speed up.
    child.once("error", () => undefined);
    child.unref();
    log("runtime: started a background build of the compiled executable");
  } catch {
    // best-effort — the interpreted launch is the fallback
  }
}

let startBuild: () => void = scheduleCompile;

/** Test seam: observe the background build instead of starting a real one. */
export function setScheduleCompileForTests(fn: (() => void) | null): void {
  startBuild = fn ?? scheduleCompile;
}

/** How long a stale executable waits for the dist's build before it hands the launch over anyway. */
const HANDBACK_BUILD_WAIT_MS = 30_000;

/**
 * The dist's CLI builds the executable of this dist in a child, and this
 * process waits — bounded: a build that does not finish in time is killed and
 * the caller proceeds without it. For the two that must not hang on a build:
 * a stale executable handing a launch back, and the build's hub-upgrade poke
 * (it runs inside `npm install`). An in-process build would be bounded only
 * by its own per-step timeouts, minutes apart.
 *
 * The build is the dist's own `__compile`, never a stale executable's build
 * logic: a launcher older than the dist it would build could bake a constant
 * the new code no longer reads. stderr is inherited — the build says on it
 * why it failed, and the interpreted path then serves as before.
 */
export function compileInChild(timeoutMs: number = HANDBACK_BUILD_WAIT_MS): void {
  try {
    const launch = diskCliLaunch(COMPILE_SUBCOMMAND);
    const res = spawnSync(launch.command, launch.args, {
      stdio: ["ignore", "ignore", "inherit"],
      env: launch.env,
      timeout: timeoutMs,
    });
    if (res.error) {
      log(
        `runtime: the dist's build did not finish (${res.error.message}) — proceeding without it`,
      );
    }
  } catch (e) {
    log(
      `runtime: the dist's build could not start (${e instanceof Error ? e.message : String(e)})`,
    );
  }
}

let buildBeforeHandBack: () => void = compileInChild;

/** Test seam: replace the dist build a stale executable waits for. */
export function setHandBackBuildForTests(fn: (() => void) | null): void {
  buildBeforeHandBack = fn ?? compileInChild;
}

/**
 * Spawn errors that mean the executable FILE cannot be used — the only ones
 * that drop it from the cache. Any other (EAGAIN, ENOMEM, a full process
 * table) is the moment's, says nothing about the executable, and a drop
 * would keep every launch interpreted for a day.
 */
const UNUSABLE_EXECUTABLE: ReadonlySet<string> = new Set([
  "ENOENT",
  "EACCES",
  "EPERM",
  "ENOEXEC",
  "ENOTEXEC",
]);

/**
 * Gives the launch to the runtime that should hold it — this process replaced
 * with it, or a child beside it — and resolves true once it took the launch;
 * false when it could not be started.
 */
type ExecFn = (launch: ChildLaunch, onSpawnError: (e: Error) => void) => Promise<boolean>;

/**
 * Replace THIS process with the launch — `process.execve`: the same pid, the
 * stdio it was started with, its own exit code and signals, and nothing of
 * the interpreter left over. Never returns.
 */
type ReplaceFn = (launch: ChildLaunch) => never;

function replaceWithExecve(launch: ChildLaunch): never {
  process.execve?.(
    launch.command,
    [launch.command, ...launch.args],
    launch.env ?? { ...process.env },
  );
  // Unreachable: a replace function is only picked where process.execve exists.
  throw new Error("this process cannot replace itself with the launch");
}

/** POSIX only, Node >= 22.15: null where this process cannot replace itself. */
function canReplaceSelf(): ReplaceFn | null {
  return typeof process.execve === "function" ? replaceWithExecve : null;
}

let replaceSelf: ReplaceFn | null = canReplaceSelf();

/**
 * Test seam: a stand-in for the replacement — it records the launch and
 * throws, as a real one never returns. null = this process cannot replace
 * itself (Windows, a Node older than 22.15); resetRuntimeCache() picks the
 * real one again.
 */
export function setReplaceSelfForTests(fn: ReplaceFn | null): void {
  replaceSelf = fn;
}

/** How long the trial start below may take: past it the program has started all the same. */
const TRIAL_TIMEOUT_MS = 5_000;

/** The programs a successful Bun probe started in this process already. */
const startedHere = new Set<string>();

/**
 * The error a child met starting the launch — or null once one started it
 * cleanly: the launch's own program runs once, `--version` for its arguments
 * and every stdio stream ignored. Each program named here (the executable,
 * Bun, Node) answers that at once and touches nothing.
 *
 * The proof is what keeps the replacement safe. A failed `process.execve` is
 * no exception in Node — the process ABORTS (exit 134; measured on 22.23 /
 * 22.24 / 24.24, while Bun throws) — so a damaged executable would take every
 * launch down with it. A refusal here is the one the spawned handover always
 * met, and falls back the same way.
 */
function refusedByTrial(launch: ChildLaunch): Error | null {
  if (startedHere.has(launch.command)) return null;
  try {
    const res = spawnSync(launch.command, ["--version"], {
      stdio: "ignore",
      env: { ...(launch.env ?? process.env), BUN_BE_BUN: "1" },
      timeout: TRIAL_TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
    const error = res.error as NodeJS.ErrnoException | undefined;
    if (error?.code === "ETIMEDOUT") return null;
    if (error) return error;
    // Started, but not the clean run every runtime here gives for --version:
    // no verdict on the file, and not this launch's to try.
    return res.status === 0 ? null : new Error(`--version exited with ${res.status ?? res.signal}`);
  } catch (e) {
    return e instanceof Error ? e : new Error(String(e));
  }
}

let execChild: ExecFn = replaceOrMirror;

/** Test seam: observe the handover instead of giving the launch to it. */
export function setHandOverExecForTests(fn: ExecFn | null): void {
  execChild = fn ?? replaceOrMirror;
}

function replaceOrMirror(launch: ChildLaunch, onSpawnError: (e: Error) => void): Promise<boolean> {
  let settled!: (handed: boolean) => void;
  const outcome = new Promise<boolean>((resolve) => {
    settled = resolve;
  });
  let done = false;
  const refused = (e: Error): void => {
    if (done) return;
    done = true;
    warn(`runtime: could not start ${launch.command} (${e.message}) — falling back`);
    onSpawnError(e);
    settled(false);
  };
  // The switch that makes an executable the Bun CLI is set for ONE child (the
  // executable acting as Bun); inherited by a handover it turns the bridge's
  // own arguments into a Bun command line. A launch that names no environment
  // of its own therefore inherits this process's without it — while a launch
  // that names it keeps it, being that very child.
  if (!launch.env && "BUN_BE_BUN" in process.env) {
    const env = { ...process.env };
    delete env.BUN_BE_BUN;
    launch = { ...launch, env };
  }
  log(`runtime: handing over to ${launch.command}`);
  if (replaceSelf) {
    const refusal = refusedByTrial(launch);
    if (refusal) {
      refused(refusal);
      return outcome;
    }
    // The proof took time, and a build that landed in it sweeps the file an
    // older executable names: nothing brings that path back, and a
    // replacement that finds no file aborts the process instead of failing.
    if (!existsSync(launch.command)) {
      refused(new Error("its file was removed while this launch was starting"));
      return outcome;
    }
    try {
      replaceSelf(launch);
    } catch (e) {
      // Bun throws when the exec itself fails; Node never gets here — see
      // refusedByTrial.
      refused(e instanceof Error ? e : new Error(String(e)));
      return outcome;
    }
  }
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(launch.command, launch.args, { stdio: "inherit", env: launch.env });
  } catch (e) {
    // Node reports only EACCES / EAGAIN / EMFILE / ENFILE / ENOENT as an
    // 'error' event; every other exec failure — EPERM, and the ENOEXEC of a
    // damaged executable — is THROWN here, and an uncaught throw would take
    // the launch down instead of leaving it to the interpreted path.
    refused(e instanceof Error ? e : new Error(String(e)));
    return outcome;
  }
  child.once("error", refused);
  child.once("close", (code, signal) => {
    if (done) return;
    done = true;
    settled(true);
    if (signal) process.kill(process.pid, signal);
    else process.exit(code ?? 1);
  });
  return outcome;
}

/**
 * Whether a launch of `entryJs` reads arguments of its own. The
 * `zcode-acp-server` alias and `dist/index.js` do not (cli.ts,
 * resolveInvocation; index.ts reads none): each is the stdio server
 * whatever follows it — interpreted, under Bun and in the executable alike.
 */
function readsArguments(entryJs: string): boolean {
  const normalized = entryJs.replace(/\\/g, "/");
  const name = normalized.slice(normalized.lastIndexOf("/") + 1);
  return name !== "zcode-acp-server" && !normalized.endsWith("/dist/index.js");
}

/**
 * Startup handover: give this launch to the runtime that should hold it.
 * Resolves false when the caller keeps running in-process. A taken launch
 * does not come back: this process is replaced with the runtime that holds
 * it — where it cannot be, it stays beside the child and exits with it (see
 * replaceOrMirror) — so `true` is only ever seen by a stand-in.
 *
 * Inside an executable that is all there is: it runs the launch itself,
 * unless the dist it was built from has moved on. It then has the DIST build
 * the executable of the day first — `compileInChild` — and hands the launch
 * to the dist entry, which finds that executable and takes it. It hands the
 * launch to that entry the same way when the switch turns the executable off
 * (without building): a hub running inside one names it for the bridges it
 * starts, past the dist entry that would have read the switch.
 *
 * From a dist entry the order is the compiled executable, then `bun --smol`,
 * then here. Normally the executable is already there: the update flow builds
 * it before anything launches on a new dist (`hub-upgrade-notify`). It is
 * built on the spot only when ZCODE_ACP_COMPILE=1 asks for it; a launch that
 * still finds none — the fallback — starts a build in the background for the
 * NEXT launch and runs the way it always did. Only
 * a launch already on Bun starts nothing: the executable is the same runtime
 * one hop later, so building it for that hop alone would buy nothing. It is
 * still taken when it exists, which is what carries a launch handed back by a
 * stale executable (a hub restarting onto a rebuild) onto the executable of
 * the day.
 */
export async function handOver(entryJs: string, argv: readonly string[]): Promise<boolean> {
  if (isStandalone()) {
    const stale = standaloneIsStale();
    const off = compilePolicy() === "off";
    // A dist that is gone is not handed to: an uninstalled package must not
    // take its last executable with it, switch or not.
    if (!stale && (!off || !existsSync(distCliJs()))) return false;
    // The switch is honored here too: off means no build, wherever it starts.
    if (stale && !off) buildBeforeHandBack();
    const launch = diskCliLaunch(...argv);
    log(
      stale
        ? "runtime: this executable is older than the dist on disk — handing the launch back to it"
        : "runtime: the compiled executable is switched off — handing the launch to the dist entry",
    );
    return execChild(launch, () => undefined);
  }
  const entry = entryArgsOf(entryJs);
  const policy = compilePolicy();
  if (policy !== "off") {
    if (entry) {
      const executable =
        policy === "force"
          ? compileInPlace(buildEnv(process.env), { force: true })
          : compiledExecutable();
      if (executable) {
        const args = [...entry, ...(readsArguments(entryJs) ? argv : [])];
        const handed = await execChild({ command: executable, args }, (e) => {
          if (UNUSABLE_EXECUTABLE.has((e as NodeJS.ErrnoException).code ?? "")) {
            forgetCompiled(executable, e.message);
          }
        });
        if (handed) return true;
      }
    }
    if (policy === "auto" && !process.versions.bun) startBuild();
  }
  return handToBun(entryJs, argv);
}

/**
 * Hand this process over to Bun when eligible: the same entry under
 * `bun --smol`, on this process's stdio. Loop-safe by construction — under
 * Bun `process.versions.bun` is set and detectBun is skipped, so what starts
 * never hands over again. Resolves false when the caller should keep running
 * in-process — Bun is unavailable, Node was forced via
 * ZCODE_ACP_RUNTIME=node, or the launch could not be started (nothing has
 * been written to stdio yet, so the fallback is safe).
 */
async function handToBun(entryJs: string, argv: readonly string[]): Promise<boolean> {
  if (process.versions.bun) return false;
  if ((process.env.ZCODE_ACP_RUNTIME ?? "").trim().toLowerCase() === "node") return false;
  const bun = detectBun();
  if (!bun) return false;
  log(`runtime: handing over to ${bun} --smol for ${entryJs}`);
  return execChild({ command: bun, args: ["--smol", entryJs, ...argv] }, () => undefined);
}
