/**
 * Resolve the argv to launch the ZCode app-server subprocess.
 *
 * The ZCode CLI is a Node `.cjs` that relies on a `#!/usr/bin/env node` shebang.
 * Processes launched by GUI launchd (no shell profile) have no `node` on PATH,
 * so the shebang fails. We sidestep it by constructing `[node, zcode.cjs,
 * "app-server", "--stdio"]` with an explicit, sqlite-capable Node binary.
 */

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import { resolveOfficialZCodeBaseUrl } from "../config/official-mcp-auth.js";
import { isStandalone, standaloneInfo } from "../standalone.js";
import { log, warn, zcodeHomeDir, zcodePersonalProviderPath } from "../utils.js";

/**
 * `which bin` — resolve a binary on PATH without external deps.
 *
 * Windows has no `which` (and GUI-launched processes have a stripped PATH):
 * scan the PATH entries ourselves, honoring PATHEXT so `zcode` finds
 * `zcode.cmd` / `zcode.exe`. The env defaults to this process's own; a child's
 * PATH is passed to answer what THAT child would run.
 */
export function windowsPathWhich(bin: string, env: NodeJS.ProcessEnv = process.env): string | null {
  return findOnWindowsPath(bin, env, windowsPathExtensions(env))?.entry ?? null;
}

function windowsPathExtensions(env: NodeJS.ProcessEnv): string[] {
  return (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .map((e) => e.toLowerCase())
    .filter(Boolean);
}

function findOnWindowsPath(
  bin: string,
  env: NodeJS.ProcessEnv,
  extensions: readonly string[],
  requireDriveQualified = false,
): { entry: string; driveQualifiedPrefix: boolean } | null {
  const nameOnPath = bin.toLowerCase();
  const names = [nameOnPath, ...extensions.map((extension) => nameOnPath + extension)];
  let driveQualifiedPrefix = true;
  for (const dir of (env.PATH ?? "").split(";")) {
    if (!dir) continue;
    driveQualifiedPrefix &&= driveQualified(dir);
    // The version gate cannot know what wins past a directory it won't touch.
    if (requireDriveQualified && !driveQualifiedPrefix) return null;
    for (const name of names) {
      try {
        const full = path.join(dir, name);
        if (existsSync(full)) return { entry: full, driveQualifiedPrefix };
      } catch {
        // unreadable PATH entry — skip
      }
    }
  }
  return null;
}

/** `which bin` — resolve a binary on PATH without external deps. */
function whichSync(bin: string): string | null {
  if (process.platform === "win32") return windowsPathWhich(bin);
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

/** The RAW-spelling JS-entry test: true only when the value's own name ends
 * in a JS extension. The bundle gates and `builtinProviderEnv` apply it — the
 * gates must describe the runtime that will actually run, and a PATH install
 * boots on the CLI's own provider-table lookup — so neither may validate a
 * value by what it links to. The launcher starts from it and additionally
 * follows a link (`launchesThroughNode`). */
export function isRawJsEntry(bin: string): boolean {
  return /\.(cjs|mjs|js)$/.test(bin);
}

/** Whether a resolved bin is a JS entry — by its own name or, for a symlink
 * like npm's extension-less bin link, by its target's. Anything else is a
 * native launcher or wrapper that runs on its own shebang. */
function isJsEntry(bin: string): boolean {
  if (isRawJsEntry(bin)) return true;
  try {
    return isRawJsEntry(realpathSync(bin));
  } catch {
    return false;
  }
}

/** Whether `resolveZcodeCommandOnce` runs `bin` through an explicit Node: a
 * JS entry by its own name, or by its link target's — the link is followed
 * for an ABSOLUTE path alone. A bare or relative name would be resolved
 * against the bridge's working directory here but against PATH at spawn, so
 * a workspace could supply a link of its own and turn a failed `zcode`
 * lookup into `node <workspace file>`. Exported for testing. */
export function launchesThroughNode(bin: string): boolean {
  return isRawJsEntry(bin) || (path.isAbsolute(bin) && isJsEntry(bin));
}

/** Glob the Zed-bundled node directories, newest version first. */
function zedBundledNodes(): string[] {
  const base = path.join(os.homedir(), "Library/Application Support/Zed/node");
  if (!existsSync(base)) return [];
  let entries: string[] = [];
  try {
    entries = readdirSync(base);
  } catch {
    return [];
  }
  return entries
    .filter((d) => d.startsWith("node-v"))
    .sort()
    .reverse()
    .map((d) => path.join(base, d, "bin", "node"));
}

/**
 * Candidate Node binaries in priority order. Deduped, order-preserving.
 * Falls back to the Zed-bundled Node glob as a last resort.
 *
 * The bridge's own executable is a candidate on every platform (skipped under
 * Electron, where execPath is the Electron binary, and inside a compiled
 * executable, where it is the executable). On Windows it leads:
 * `which node` is unavailable and the POSIX hardcodes don't exist, and a
 * GUI-launched bridge is exactly the no-PATH case the candidates exist for.
 * Elsewhere it follows the PATH `node`: that one can be older than the Node
 * running this bridge (a daemon's birth PATH outliving a version switch), and
 * the shebang fallback would then launch the CLI on exactly the Node the
 * probe just refused.
 */
export function candidateNodeBinaries(): string[] {
  const cands: string[] = [];
  const envNode = process.env.ZCODE_NODE;
  if (envNode) cands.push(envNode);
  // Under Electron that is the Electron binary; inside a compiled executable
  // it is the executable itself — neither is a Node. There the interpreter its
  // first launch ran on stands in: the one Node this package was started with
  // that a GUI launch's PATH may not name (uninstalling Bun after the build
  // must not strand the backend). A Bun for one is refused by the probe below.
  const ownExecutable = (process.versions as { electron?: string }).electron
    ? null
    : isStandalone()
      ? (standaloneInfo()?.launcher.command ?? null)
      : process.execPath;
  if (process.platform === "win32") {
    if (ownExecutable) cands.push(ownExecutable);
    const programFiles = process.env.ProgramFiles ?? "C:\\Program Files";
    cands.push(path.join(programFiles, "nodejs", "node.exe"));
  } else {
    cands.push("/opt/homebrew/bin/node", "/usr/local/bin/node");
  }
  const whichNode = whichSync("node");
  if (whichNode) cands.push(whichNode);
  if (ownExecutable && process.platform !== "win32") cands.push(ownExecutable);
  cands.push(...zedBundledNodes());
  const seen = new Set<string>();
  return cands.filter((c) => {
    if (!c || seen.has(c)) return false;
    seen.add(c);
    return true;
  });
}

/**
 * Verify a Node binary can run the backend. Three things are probed:
 *
 * - `node:sqlite` (ZCode depends on it; Node < 22 lacks the module and would
 *   crash). Uses `new DatabaseSync(...)` because a bare reference would
 *   mis-detect support.
 * - `DatabaseSync#isTransaction` on the opened database. The CLI's migration
 *   runner reads it unconditionally (`sqlite-migrations/runner.ts`: "Migration
 *   transaction ownership mismatch"), so a Node that merely lacks the property
 *   passes an "opens sqlite" probe and then dies during boot ("SQLite
 *   migration initialization failed" — Node 22.14, #509). The property is a
 *   boolean since Node 22.16 / 24.0, which makes those the floor.
 * - `node:sea` (the 4.0 CLI statically imports it in core —
 *   apps/zcode-cli/packages/core/src/environment.ts:1 — so non-Node runtimes
 *   die at module load with "No such built-in module"; bun 1.4.3/1.4.5
 *   implement node:sqlite but not node:sea, observed 2026-11-24, and bun's
 *   node shim sits first on PATH under mise).
 *
 * Memoized per binary: a binary's module set cannot change within one bridge
 * process, and the catalog probe re-resolves its command on every session/new
 * flight.
 */
export type BackendRuntimeVerdict =
  | "ok"
  /** No `node:sqlite`: Node < 22. */
  | "no-sqlite"
  /** No `DatabaseSync#isTransaction`: Node < 22.16. */
  | "no-is-transaction"
  /** No `node:sea`: not a Node runtime (bun's node shim). */
  | "no-sea"
  /** Missing, timed out, or exited without naming a reason. */
  | "failed";

/** Writes its verdict — its last line on stderr — before exiting 1, so the
 * caller can say why. */
const RUNTIME_PROBE_SCRIPT =
  "let v='ok';" +
  "try{if(typeof new (require('node:sqlite').DatabaseSync)(':memory:').isTransaction!=='boolean')" +
  "v='no-is-transaction'}catch{v='no-sqlite'}" +
  "if(v==='ok'){try{require('node:sea')}catch{v='no-sea'}}" +
  "if(v!=='ok'){process.stderr.write(v+'\\n');process.exit(1)}";

const RUNTIME_PROBE_REASONS = new Set(["no-sqlite", "no-is-transaction", "no-sea"]);

const RUNTIME_VERDICT_EXPLAIN: Record<Exclude<BackendRuntimeVerdict, "ok">, string> = {
  "no-sqlite": "too old (no node:sqlite)",
  "no-is-transaction": "too old (no DatabaseSync#isTransaction, added in Node 22.16)",
  "no-sea": "not a Node runtime (no node:sea)",
  failed: "cannot be probed",
};

const backendRuntimeSupportMemo = new Map<string, BackendRuntimeVerdict>();
let probeResolutionMemo: { key: string; argv: string[] } | null = null;
let lastRuntimeWarning: string | null = null;

/** Test hook — clear the per-process resolve memos between cases. */
export function resetResolveMemosForTests(): void {
  backendRuntimeSupportMemo.clear();
  probeResolutionMemo = null;
  lastRuntimeWarning = null;
  releaseStamps.clear();
  newestTablePick = null;
  asarVersionMemo = null;
  discoveredBinMemo = null;
  registryCache = null;
}

function probeBackendRuntime(nodeBin: string, env?: NodeJS.ProcessEnv): BackendRuntimeVerdict {
  if (!nodeBin || !existsSync(nodeBin)) return "failed";
  const memoKey = `${nodeBin}\0${env ? "sanitized" : "inherit"}`;
  const memo = backendRuntimeSupportMemo.get(memoKey);
  if (memo !== undefined) return memo;
  let verdict: BackendRuntimeVerdict = "ok";
  try {
    execFileSync(nodeBin, ["-e", RUNTIME_PROBE_SCRIPT], {
      stdio: ["ignore", "ignore", "pipe"],
      timeout: 5000,
      env,
      encoding: "utf8",
    });
  } catch (err) {
    // The verdict is the script's last line: a Node may warn first (node:sqlite
    // was experimental — and said so on load — before 22.13).
    const said = (err as { stderr?: string }).stderr?.trim().split("\n").at(-1) ?? "";
    verdict = RUNTIME_PROBE_REASONS.has(said) ? (said as BackendRuntimeVerdict) : "failed";
  }
  backendRuntimeSupportMemo.set(memoKey, verdict);
  return verdict;
}

/** Exported for testing. */
export function nodeSupportsBackendRuntime(nodeBin: string, env?: NodeJS.ProcessEnv): boolean {
  return probeBackendRuntime(nodeBin, env) === "ok";
}

/** `  <version>  <path> — <why>`, one line per Node that was examined. */
function describeRuntime(nodeBin: string, verdict: Exclude<BackendRuntimeVerdict, "ok">): string {
  let ver = "?";
  try {
    ver = execFileSync(nodeBin, ["--version"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
    }).trim();
  } catch {
    // keep "?"
  }
  return `  ${ver.padEnd(10)}${nodeBin} — ${RUNTIME_VERDICT_EXPLAIN[verdict]}`;
}

/** The program a script's shebang hands it to: `env node` names a program
 * resolved on PATH, an absolute path is taken as is. null when the file has no
 * shebang of either shape — nothing is known about how it would run. */
function shebangProgram(entry: string): string | null {
  let first: string;
  try {
    const fd = openSync(entry, "r");
    try {
      const buf = Buffer.alloc(256);
      first = buf
        .subarray(0, readSync(fd, buf, 0, buf.length, 0))
        .toString("utf8")
        .split("\n", 1)[0]!;
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
  const match = /^#!\s*(\S+)(?:\s+(.*))?$/u.exec(first);
  if (!match) return null;
  const [, interpreter, rest] = match;
  if (path.basename(interpreter) !== "env") return interpreter;
  // Skip env's own options (-i, -S): the first bare word is the program.
  return (rest ?? "").split(/\s+/).find((word) => word && !word.startsWith("-")) ?? null;
}

/**
 * The first executable called `program` on `env`'s PATH — what `env <program>`
 * runs (POSIX only; Windows entries have no shebang to resolve).
 */
function programOnPath(program: string, env: NodeJS.ProcessEnv): string | null {
  if (program.includes("/")) return program;
  for (const dir of (env.PATH ?? "").split(":")) {
    if (!dir) continue;
    const full = path.join(dir, program);
    try {
      accessSync(full, constants.X_OK);
      return full;
    } catch {
      // not here — next entry
    }
  }
  return null;
}

/**
 * Why the fallback for the JS `entry` cannot run the backend, or null when
 * nothing speaks against the launch.
 *
 * `resolveZcodeCommand` answers a bare JS entry only once no candidate passed
 * the runtime probe, so every Node it knows has been refused by then. What
 * happens next is the reason to raise it here instead: on POSIX the entry runs
 * on whichever program its shebang names (a link's target included), found on
 * the LAUNCH env's PATH — a Node the resolver's candidates never saw, and a
 * sound one keeps this silent; on Windows a JS entry cannot start by itself at
 * all. Left alone the backend dies elsewhere with a message that names neither
 * the cause nor the fix (the CLI's "SQLite migration initialization failed" on
 * Node 22.14, #509; a spawn error on Windows).
 */
export function backendRuntimeProblem(entry: string, env: NodeJS.ProcessEnv): string | null {
  if (!launchesThroughNode(entry)) return null;
  const onWindows = process.platform === "win32";
  // A shebang-less file is left to the spawn error: nothing is known about
  // how it was meant to run.
  const program = onWindows ? null : shebangProgram(entry);
  if (!onWindows && program === null) return null;
  const launcher = program ? programOnPath(program, env) : null;
  if (launcher && probeBackendRuntime(launcher) === "ok") return null;
  const examined = new Map<string, Exclude<BackendRuntimeVerdict, "ok">>();
  for (const nodeBin of [...candidateNodeBinaries(), ...(launcher ? [launcher] : [])]) {
    if (!existsSync(nodeBin)) continue;
    const verdict = probeBackendRuntime(nodeBin);
    if (verdict !== "ok") examined.set(nodeBin, verdict);
  }
  const lines = [...examined].map(([nodeBin, verdict]) => describeRuntime(nodeBin, verdict));
  const cause = onWindows
    ? ""
    : launcher
      ? ` (its shebang would run ${launcher})`
      : ` (no ${program} on the backend's PATH)`;
  const message = [
    `ZCode's CLI needs Node 22.16 or later, and no Node on this machine can run it${cause}`,
    ...(lines.length > 0 ? lines : ["  (none found on PATH)"]),
    "Upgrade Node (https://nodejs.org — the 22 LTS line or 24), or point ZCODE_NODE at such a binary.",
  ].join("\n");
  // The spawn path re-resolves on every attempt: say it once per situation.
  if (message !== lastRuntimeWarning) warn(message);
  lastRuntimeWarning = message;
  return message;
}

/** Whether a Windows path is DRIVE-QUALIFIED (drive letter, then a root
 * separator) — the only shape safe to existsSync or exec at initialize time:
 * `path.isAbsolute` also accepts current-drive-rooted (`\Windows`) and UNC
 * (`\\server\share`, `//server/share`) values, which would put the lookup on
 * another drive or a network share where nothing bounds it. */
export function driveQualified(p: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(p);
}

/**
 * Parse `reg query` output for ZCode uninstallation entries to find InstallLocation.
 * Exported for testing.
 */
export function parseRegUninstallLocations(output: string): string[] {
  const locations: string[] = [];
  const sections = output.split(/\r?\n(?=HKEY_)/);
  for (const sec of sections) {
    if (!/DisplayName\s+REG_SZ\s+.*ZCode/i.test(sec)) continue;
    const match = sec.match(/InstallLocation\s+REG_SZ\s+(.*)/i);
    if (match && match[1]) {
      const loc = match[1].trim();
      if (loc) locations.push(loc);
    }
  }
  return locations;
}

/** The Registry query result, cached for a SHORT window: the gates and the
 * launcher can each reach the tier repeatedly within one flight burst, and
 * three 3s-capped subprocesses per call would sit on the initialize path
 * every time. A TTL — not a process-long memo — keeps an install that
 * arrives mid-process visible (the same miss-visibility policy the tier
 * scans follow), while bounding the worst-case repeat cost. */
const REGISTRY_TTL_MS = 30_000;
let registryCache: { at: number; locations: string[] } | null = null;

/**
 * Query the Windows Registry for ZCode installation locations.
 * Checks both HKCU and HKLM Uninstall keys (including 32-bit Wow6432Node).
 * Result cached for REGISTRY_TTL_MS.
 */
export function windowsRegistryZcodeLocations(): string[] {
  if (process.platform !== "win32") return [];
  if (registryCache && Date.now() - registryCache.at < REGISTRY_TTL_MS) {
    return registryCache.locations;
  }
  const roots = [
    "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
    "HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
    "HKLM\\Software\\Wow6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
  ];
  // The system reg.exe by ABSOLUTE path: a bare "reg" is resolved through the
  // Windows subprocess search path, so a PATH-borne impostor would answer the
  // query (the lookup now runs from the bundle gates at initialize, not only
  // from backend resolution). SystemRoot must be present and DRIVE-QUALIFIED —
  // `path.isAbsolute` also accepts current-drive-rooted (`\Windows`) and UNC
  // (`\\server\share`) values, which would launch reg.exe from another drive
  // or a network share, and when the variable is absent there is no trusted
  // source for the Windows directory to guess from (C:\Windows is not
  // necessarily the running installation) — skip Registry discovery entirely.
  // (Residual, accepted: a drive-qualified SystemRoot pointing outside the
  // real Windows directory is indistinguishable without an OS API, and this
  // process's env is already trusted for `which`, PATH and NODE_OPTIONS.)
  const systemRoot = process.env.SystemRoot;
  if (systemRoot === undefined || !driveQualified(systemRoot)) return [];
  const reg = path.join(systemRoot, "System32", "reg.exe");
  const locations: string[] = [];
  for (const root of roots) {
    try {
      const out = execFileSync(reg, ["query", root, "/s", "/f", "ZCode", "/d"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 3000,
        windowsHide: true,
      });
      locations.push(...parseRegUninstallLocations(out));
    } catch {
      // Key absent, query failed, or timed out — ignore silently.
    }
  }
  registryCache = { at: Date.now(), locations };
  return locations;
}

/** `os.homedir()` without the throw: on Unix, no HOME and no passwd entry
 * for the UID makes it throw — discovery must degrade to an empty tier, not
 * fail initialization before the fixed paths are even checked. */
function safeHomeDir(): string | null {
  try {
    return os.homedir() || null;
  } catch {
    return null;
  }
}

/**
 * The desktop-app bundle locations the deferred catalog probe may EXECUTE
 * from — exactly the fixed layouts main's bundle gate already trusted
 * (mirrors the per-platform table in README), platform-strict so the bundle
 * gates can consume the list as-is. This is the probe's execution allow-list
 * and the entry selection's registry-free first tier in one: everything the
 * resolver knows BEYOND these (the machine-wide Program Files tree, the
 * user-level macOS Applications folder, the Registry InstallLocations) is
 * DISCOVERY-ONLY — it feeds `bundledZcodeCandidates()` and the version
 * gates, never the probe, so this change widens what the gates READ without
 * widening one byte what the probe RUNS. An EMPTY `LOCALAPPDATA` yields NO
 * probe tier (main's `??` semantics): the home-relative fallback lives in
 * the machine tier below, so a shell-exported empty variable can never make
 * the user-writable home location probe-eligible.
 */
export function bundledZcodeProbeCandidates(): string[] {
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA ?? "";
    // Drive-qualified only (see `driveQualified`): an empty or relative value
    // would look under the bridge's working directory, a UNC value would put
    // an existsSync to a share on the initialize-time scan — and the later
    // realpath identity checks compare against this same configured root,
    // which is not what establishes trust in it.
    if (!driveQualified(localAppData)) return [];
    return [path.join(localAppData, "Programs", "ZCode", "resources", "glm", "zcode.cjs")];
  }
  if (process.platform === "darwin") {
    return ["/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs"];
  }
  if (process.platform === "linux") {
    // Linux, in the bundle gate's order (desktopBundleEntryPaths): the
    // version the gates read is the bundle this resolver launches.
    return [
      "/opt/ZCode/resources/glm/zcode.cjs",
      "/usr/share/zcode/resources/glm/zcode.cjs",
      "/usr/lib/zcode/glm/zcode.cjs",
    ];
  }
  // Any other platform has no published layout: the gates answer unavailable.
  return [];
}

/**
 * Discovery-only additions that still need no Registry consult: the
 * machine-wide Program Files tree on Windows (a stripped env falls back to
 * the standard root; a value that is not drive-qualified — relative, UNC —
 * is skipped, the gate scan must never existsSync a share at initialize),
 * the user-level Applications folder on macOS, and — when `LOCALAPPDATA` is
 * empty or unset — the home-relative standard install location, which stays
 * DISCOVERY-ONLY here so an exported-empty variable cannot widen the probe's
 * execution surface (see `bundledZcodeProbeCandidates`).
 */
export function bundledZcodeMachineCandidates(): string[] {
  if (process.platform === "win32") {
    const candidates: string[] = [];
    const programFiles = process.env.ProgramFiles || "C:\\Program Files";
    if (driveQualified(programFiles)) {
      candidates.push(path.join(programFiles, "ZCode", "resources", "glm", "zcode.cjs"));
    }
    if (!process.env.LOCALAPPDATA) {
      const home = safeHomeDir();
      const localAppData = home ? path.join(home, "AppData", "Local") : "";
      if (driveQualified(localAppData)) {
        candidates.push(
          path.join(localAppData, "Programs", "ZCode", "resources", "glm", "zcode.cjs"),
        );
      }
    }
    return candidates;
  }
  if (process.platform === "darwin") {
    // os.homedir() can answer a RELATIVE value (HOME pointing into a
    // workspace): the candidate would then put the entry check and the
    // Info.plist read under the bridge's working directory, letting a
    // workspace tree determine the advertised version. An absolute home is
    // required — the same gate the Windows tiers apply to their roots.
    const home = safeHomeDir();
    if (!home || !path.isAbsolute(home)) return [];
    return [path.join(home, "Applications/ZCode.app/Contents/Resources/glm/zcode.cjs")];
  }
  return [];
}

/**
 * The Windows Registry InstallLocations, as entry paths. Local
 * drive-qualified directories only: a UNC or drive-relative InstallLocation
 * would put an existsSync to a network share on the initialize-time gate
 * scan, where nothing bounds it (the 3s timeout covers reg.exe alone).
 */
export function bundledZcodeRegistryCandidates(): string[] {
  if (process.platform !== "win32") return [];
  const candidates: string[] = [];
  for (const installLoc of windowsRegistryZcodeLocations()) {
    if (!driveQualified(installLoc)) continue;
    candidates.push(path.join(installLoc, "resources", "glm", "zcode.cjs"));
  }
  return candidates;
}

/**
 * Well-known desktop-app bundle locations of the shipped `zcode.cjs`, in
 * scan order: the probe-eligible fixed layouts, the registry-free
 * discovery-only additions, then the Registry tier. The app never adds the
 * CLI itself to PATH — on Linux its packages put the DESKTOP LAUNCHER there
 * under the same name, which `discoverZcodeBin` skips — so a bare terminal
 * launch of the REPL/editor bridge finds the CLI here.
 */
export function bundledZcodeCandidates(): string[] {
  const candidates = [
    ...bundledZcodeProbeCandidates(),
    ...bundledZcodeMachineCandidates(),
    ...bundledZcodeRegistryCandidates(),
  ];
  // Exact NORMALIZED paths only — no case folding: the tiered scans try the
  // original spellings, so a folded duplicate could make this list disagree
  // with what discovery selects (a stale HKCU entry folded onto a valid HKLM
  // one that differs only in case would drop the valid spelling from the
  // list). On a case-sensitive platform /opt/ZCode and /opt/zcode are
  // different directories; on Windows a case-variant duplicate is the same
  // file, and an extra scan hit is all it costs.
  const seen = new Set<string>();
  return candidates.filter((c) => {
    const norm = path.normalize(c);
    if (seen.has(norm)) return false;
    seen.add(norm);
    return true;
  });
}

/** The CLI `discoverZcodeBin` found, kept for this process (see its doc). */
let discoveredBinMemo: {
  key: string;
  bin: string;
  /** Set only for Windows PATH hits; true if every directory checked was drive-qualified. */
  driveQualifiedPrefix?: boolean;
} | null = null;

function zcodeDiscoveryKey(): string {
  return `${process.platform}\0${process.env.PATH ?? ""}`;
}

type WindowsVersionDiscovery =
  | { source: "published"; entry: string }
  | { source: "path"; entry: string | null; pending: boolean };

/** Observe the launcher choice for desktop version checks. Before discovery
 * has chosen a bin, the answer is provisional and the launcher still makes
 * its normal choice. Once chosen, keep that choice and honor the same
 * drive-qualified PATH boundary as the provisional lookup. */
export function readWindowsZcodeForVersion(): WindowsVersionDiscovery | null {
  if (process.platform !== "win32" || process.env.ZCODE_BIN !== undefined) return null;
  const extensions = windowsPathExtensions(process.env);
  if (!extensions.includes(".cjs")) return null;

  if (discoveredBinMemo?.key === zcodeDiscoveryKey()) {
    const { bin, driveQualifiedPrefix } = discoveredBinMemo;
    if (driveQualifiedPrefix === undefined) return { source: "published", entry: bin };
    return { source: "path", entry: driveQualifiedPrefix ? bin : null, pending: false };
  }
  const hit = findOnWindowsPath("zcode", process.env, extensions, true);
  return { source: "path", entry: hit?.entry ?? null, pending: true };
}

/**
 * Resolution chain for the zcode CLI when ZCODE_BIN is unset: PATH first
 * (absolute path so the spawn no longer depends on the child's PATH), then
 * the desktop-app bundle locations. `null` when nothing is found — the caller
 * falls back to the bare name and lets spawn surface the failure.
 *
 * Linux is the exception to PATH-first. Its packages put the DESKTOP launcher
 * on PATH as `zcode` — an after-install symlink (`/usr/bin/zcode` →
 * `/opt/ZCode/zcode`, the Electron binary) in the official deb/pacman/rpm
 * packages, a shell wrapper that execs Electron in Arch's zcode-bin. Spawning
 * that with `app-server --stdio` starts the GUI (the desktop main handles only
 * deep links and `--open-workspace`), and it is no JS entry, so no provider
 * table is injected either. Only a JS entry on PATH is a CLI install; anything
 * else yields to the bundled zcode.cjs and is used as-is only when no bundle
 * exists (the native CLI case).
 *
 * Memoized per process once something is FOUND: `builtinProviderEnv` reaches
 * this on every provider-table lookup (hundreds per session/new), and each
 * lookup spawned `which`: about 0.56 ms, three quarters of the lookup once
 * the app.asar read is memoized (observed 2026-11-28). A miss is NOT
 * memoized, so a machine that had no zcode still notices its first install; a
 * different zcode appearing after a find is served by the next bridge
 * restart, the same trade as the catalog-probe memo in `resolveZcodeCommand`.
 */
function discoverZcodeBin(): string | null {
  const key = zcodeDiscoveryKey();
  if (discoveredBinMemo?.key === key) return discoveredBinMemo.bin;
  const windows = process.platform === "win32";
  const hit = windows
    ? findOnWindowsPath("zcode", process.env, windowsPathExtensions(process.env))
    : null;
  const bin = hit?.entry ?? discoverZcodeBinOnce(windows ? null : whichSync("zcode"));
  if (bin) discoveredBinMemo = { key, bin, driveQualifiedPrefix: hit?.driveQualifiedPrefix };
  return bin;
}

/** Whether a path names a REGULAR file — the only shape Node can launch as
 * the bundle entry. A directory named `zcode.cjs` must not win a tier scan
 * (its sibling metadata could enable the gates for an entry that cannot be
 * launched, and it would mask valid candidates in later tiers). */
export function isRegularFileSync(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function discoverZcodeBinOnce(onPath: string | null): string | null {
  if (onPath && (process.platform !== "linux" || isJsEntry(onPath))) return onPath;
  // Tiered first-match scan, mirroring the gates' selection: the fixed and
  // machine-wide tiers answer without the Registry, so a standard install
  // never pays the three synchronous queries; only a total miss consults
  // the Registry tier (list callers keep the eager aggregate). Exact
  // normalized paths are tracked across the tiers so a repeated spelling
  // (an uninstall record naming a fixed layout) is statted once.
  const seen = new Set<string>();
  for (const tier of [
    bundledZcodeProbeCandidates(),
    bundledZcodeMachineCandidates(),
    bundledZcodeRegistryCandidates(),
  ]) {
    for (const c of tier) {
      const norm = path.normalize(c);
      if (seen.has(norm)) continue;
      seen.add(norm);
      if (isRegularFileSync(c)) return c;
    }
  }
  return onPath;
}

// ---------- provider-runtime env injection (3.12.3+ desktop bundles) ----------

/**
 * The CLI's built-in provider table. The desktop app's host resolves it as
 * `<resources>/config/provider/zcode-builtin.json` and hands it to the CLI via
 * `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` (verified in app.asar 3.12.3 — the env
 * skips the CLI's own file lookup entirely). That lookup only knows the
 * npm/dev layouts (`<entryDir>/provider/` and a five-up `config/` for the
 * monorepo tree), so a .app-bundled `zcode.cjs` launched bare exits during
 * boot with `无法定位 CLI ZCode Built-in Provider Config` (observed 2026-09:
 * exit 1 in <1s, every bridge backend spawn dead until the CLI's
 * `~zcode/v2/runtime/provider` sync happens to run — which itself needs a
 * valid source, so post-update machines sit dead).
 */
const PROVIDER_CONFIG_NAME = "zcode-builtin.json";
export const BUILTIN_PROVIDER_ENV = "ZCODE_BUILTIN_PROVIDER_CONFIG_FILE";
export const PERSONAL_PROVIDER_ENV = "ZCODE_PERSONAL_PROVIDER_CONFIG_FILE";
export const APP_VERSION_ENV = "ZCODE_APP_VERSION";

/**
 * Memo for the version read from an `app.asar` header, keyed by the opened
 * archive's identity (device, inode, size, mtime, ctime).
 *
 * `builtinProviderEnv` reads the version on every call, and the provider-table
 * readers call it in loops, so an unmemoized read put the whole header parse
 * on each of them. That header is large: about 16 ms per lookup on the Linux
 * desktop 4.0.0 bundle, 2392 lookups in one test file (observed 2026-11-28).
 * The identity rather than the path alone is the key, so a desktop update that
 * replaces the archive is read as the new version on the next lookup.
 */
let asarVersionMemo: { key: string; version: string | null } | null = null;

/**
 * Read `package.json#version` from an Electron `app.asar` archive header
 * without unpacking it (cross-platform fallback for Linux/Windows bundles that
 * carry no macOS `Info.plist`). The header is parsed once per archive
 * identity; a later call only opens the file and stats it.
 *
 * The identity comes from the opened descriptor, not a `statSync` on the
 * path: tests stand in for a bundle through `openSync` alone
 * (`linux-resolve.test.ts`), so a stat on the path would miss the stand-in.
 */
function readAsarPackageVersion(asarPath: string): string | null {
  let fd: number | undefined;
  try {
    fd = openSync(asarPath, "r");
    const { dev, ino, size, mtimeMs, ctimeMs } = fstatSync(fd);
    const key = `${dev}\0${ino}\0${size}\0${mtimeMs}\0${ctimeMs}`;
    if (asarVersionMemo?.key === key) return asarVersionMemo.version;
    const version = readAsarHeaderPackageVersion(fd);
    asarVersionMemo = { key, version };
    return version;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

/** The header parse itself, on an already open archive descriptor. */
function readAsarHeaderPackageVersion(fd: number): string | null {
  try {
    const pre = Buffer.alloc(16);
    if (readSync(fd, pre, 0, 16, 0) < 16) return null;
    const headerPickleSize = pre.readUInt32LE(4);
    const headerStringSize = pre.readUInt32LE(12);
    if (headerStringSize === 0 || headerStringSize > 16 * 1024 * 1024) return null;
    const headerBuf = Buffer.alloc(headerStringSize);
    if (readSync(fd, headerBuf, 0, headerStringSize, 16) < headerStringSize) return null;
    const header = JSON.parse(headerBuf.toString("utf8")) as {
      files?: Record<string, { size?: unknown; offset?: unknown }>;
    };
    const pkgMeta = header.files?.["package.json"];
    const size = typeof pkgMeta?.size === "number" ? pkgMeta.size : 0;
    const offset = Number(pkgMeta?.offset);
    if (!(size > 0 && size <= 1024 * 1024) || !Number.isFinite(offset) || offset < 0) {
      return null;
    }
    const pkgBuf = Buffer.alloc(size);
    const dataStart = 8 + headerPickleSize;
    if (readSync(fd, pkgBuf, 0, size, dataStart + offset) < size) return null;
    const pkg = JSON.parse(pkgBuf.toString("utf8")) as { version?: unknown };
    return typeof pkg.version === "string" && pkg.version.trim() ? pkg.version.trim() : null;
  } catch {
    return null;
  }
}

/**
 * Resolve the desktop app version adjacent to the bundled CLI directory (`glm/`).
 *
 * The desktop host injects `ZCODE_APP_VERSION` into its spawned app-server env
 * (`buildHostProcessEnv`), and the CLI's `buildCliZCodeSourceHeaders` reads it
 * to populate `User-Agent: ZCode/<version>` and `X-ZCode-App-Version: <version>`.
 * Without it, headless launches send `User-Agent: ZCode/unknown` and omit
 * `X-ZCode-App-Version`, which the Start Plan gateway (`zcode-plan/anthropic`)
 * rejects even when `requestAuth` carries a valid `zcodejwttoken`.
 */
function readDesktopAppVersion(dir: string): string | null {
  for (const plist of [
    path.join(dir, "..", "..", "Info.plist"),
    path.join(dir, "..", "Info.plist"),
  ]) {
    if (!existsSync(plist)) continue;
    try {
      const text = readFileSync(plist, "utf8");
      const match = /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/u.exec(
        text,
      );
      const ver = match?.[1]?.trim();
      if (ver) return ver;
    } catch {
      // try next candidate
    }
  }
  for (const asar of [path.join(dir, "..", "app.asar"), path.join(dir, "..", "..", "app.asar")]) {
    if (!existsSync(asar)) continue;
    const ver = readAsarPackageVersion(asar);
    if (ver) return ver;
  }
  return null;
}

/**
 * The runtime "active" copy of the built-in table — upstream's own cache path
 * (`resolveZCodeBuiltinCachePaths`, zcode-builtin-cache-paths.ts):
 * `<config>/runtime/provider/<platform>/<appVersion>/endpoint-<key>/zcode-builtin.json`.
 *
 * The desktop HOST owns the CDN refresh (services/node.ts `createProviderConfigRuntime`:
 * a check every minute, a 1h TTL after success) and writes the newer release
 * here; a hosted app-server never downloads on its own
 * (`provider-config-runtime.ts`: "Managed Worker 无下载配置"). The same
 * segment rules apply: platform/arch in release spelling, the endpoint key is
 * sha256(origin)[:32], and the app version is the one the host runs under.
 */
function runtimeActiveTablePath(appVersion: string | null): string | null {
  // A version segment must be exactly one path segment (upstream normalizeSegment).
  if (!appVersion || appVersion === "." || appVersion === ".." || /[\\/]/u.test(appVersion)) {
    return null;
  }
  const target = process.platform === "win32" ? "windows" : process.platform;
  const arch =
    process.arch === "arm64" ? "aarch64" : process.arch === "x64" ? "x86_64" : process.arch;
  const endpointKey = createHash("sha256")
    .update(resolveOfficialZCodeBaseUrl())
    .digest("hex")
    .slice(0, 32);
  return path.join(
    zcodeHomeDir(),
    "v2",
    "runtime",
    "provider",
    `${target}-${arch}`,
    appVersion,
    `endpoint-${endpointKey}`,
    PROVIDER_CONFIG_NAME,
  );
}

/**
 * A JSON value as a string that ignores key order and whitespace, so two files
 * holding the same release compare equal. Upstream compares releases through
 * `serializeZCodeBuiltinRelease`, and the host re-serializes the copy it
 * materializes (observed 2026-12-09: the 4.2.0 bundle is 295 KB, its runtime
 * copy 309 KB — same revision, same value, other bytes).
 */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

interface ReleaseIdentity {
  revision: number;
  /** sha256 of `canonicalJson(release)`. */
  content: string;
}

/**
 * The envelope upstream's `decodeZCodeBuiltinRelease` accepts (zod, strict):
 * exactly `{schemaVersion: 1, revision, config:{providerConfigRules,
 * modelConfigRules}}`. The rules inside are left to the backend to validate.
 * null when the file is not such an envelope.
 */
function parseRelease(bytes: Buffer): ReleaseIdentity | null {
  try {
    const parsed = JSON.parse(bytes.toString("utf8")) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const release = parsed as Record<string, unknown>;
    if (Object.keys(release).some((k) => !RELEASE_KEYS.has(k))) return null;
    const config = release.config;
    if (
      release.schemaVersion !== 1 ||
      typeof config !== "object" ||
      config === null ||
      Array.isArray(config)
    ) {
      return null;
    }
    if (Object.keys(config).some((k) => !RELEASE_CONFIG_KEYS.has(k))) return null;
    for (const key of RELEASE_CONFIG_KEYS) {
      if (!Object.hasOwn(config, key)) return null;
    }
    const revision = release.revision;
    if (!Number.isSafeInteger(revision) || (revision as number) < 0) return null;
    return {
      revision: revision as number,
      content: createHash("sha256").update(canonicalJson(release)).digest("hex"),
    };
  } catch {
    return null;
  }
}

const RELEASE_KEYS = new Set(["schemaVersion", "revision", "config"]);
const RELEASE_CONFIG_KEYS = new Set(["providerConfigRules", "modelConfigRules"]);

interface ReleaseStamp {
  statKey: string;
  recheck: boolean;
  digest: string;
  /** null when the file is not a valid release envelope. */
  release: ReleaseIdentity | null;
}

const releaseStamps = new Map<string, ReleaseStamp>();

function releaseStamp(file: string): ReleaseStamp | null {
  const cached = releaseStamps.get(file);
  let statKey: string;
  let recheck: boolean;
  let bytes: Buffer;
  try {
    const now = Date.now();
    const { ino, size, mtimeMs, ctimeMs } = statSync(file);
    statKey = `${ino}:${size}:${mtimeMs}:${ctimeMs}`;
    // A fresh stamp needs one last read after the clock window closes:
    // the last write in that tick may have happened after our last lookup.
    if (cached?.statKey === statKey && !cached.recheck) return cached;
    recheck = Math.abs(now - ctimeMs) < 1000;
    bytes = readFileSync(file);
  } catch {
    releaseStamps.delete(file);
    return null;
  }
  // Equal-size in-place writes can share both timestamps and the inode.
  // Hash the same bytes we parse, keeping the canonical hash for release ties.
  const digest = createHash("sha256").update(bytes).digest("hex");
  const release = cached?.digest === digest ? cached.release : parseRelease(bytes);
  const stamp = { statKey, recheck, digest, release };
  releaseStamps.set(file, stamp);
  return stamp;
}

let newestTablePick: { key: string; file: string } | null = null;

/**
 * The table the backend boots from: the NEWER release of the bundled baseline
 * and the runtime active copy — the rule the desktop host applies before every
 * agent spawn (`selectReleaseCandidate`, zcode-builtin-provider-config-source.ts;
 * node.ts hands the agent `resolveZCodeBuiltinActiveFilePath()`).
 *
 * Why it matters: the bundle ships a frozen baseline (3.18.2 = revision 44)
 * while the CDN keeps publishing new models into the active copy (revision 47
 * added GLM-5.4 — observed 2026-11-23). Pinning the bundle alone kept every
 * bridge-spawned backend on the stale list while the desktop app, which boots
 * its agent on the active copy, listed the new model. An invalid or missing
 * active copy is ignored, and an unreadable bundle yields to a valid active
 * copy — the backend would otherwise fail to boot at all.
 *
 * A TIE goes to the active copy when both carry the same release (#509): both
 * env vars name ONE file, which is the CLI's active path too, so the CLI takes
 * its lock — `<file>.lock`, created with `mkdir` — right there. A bundle
 * under `C:\Program Files` denies that mkdir to a regular user; the CLI reads
 * the EPERM as a BUSY lock and keeps retrying (a 24 s boot, 2026-12-09), and
 * `session/create` has given up at its 15 s timeout long before. The tie is
 * the ordinary state from a desktop update until the CDN publishes a newer
 * revision. Releases compare as JSON VALUES (`canonicalJson`). A
 * same-revision CONFLICT keeps the bundle, as `selectReleaseCandidate` does —
 * a copy that disagrees with the trusted bundle is an invalid cache — so only
 * that abnormal state stays slow on Windows (the desktop rewrites the copy at
 * its next agent spawn). NOT covered: a bundle strictly newer than the copy,
 * or no copy for the new app version yet — the bundle is handed over there.
 *
 * Memoized on both paths and content digests: `readBuiltinTable` reaches this on
 * every model request (the runtime-headers path), and the account snapshot's
 * `basedOnZCodeBuiltinRevision` must hash exactly the path returned here.
 */
function newestBuiltinTable(bundled: string, appVersion: string | null): string {
  const active = runtimeActiveTablePath(appVersion);
  if (!active || active === bundled) return bundled;
  const bundledStamp = releaseStamp(bundled);
  const activeStamp = releaseStamp(active);
  const key = `${bundled}\0${bundledStamp?.digest}\0${active}\0${activeStamp?.digest}`;
  if (newestTablePick?.key === key) return newestTablePick.file;
  const activeRelease = activeStamp?.release ?? null;
  const bundledRelease = bundledStamp?.release ?? null;
  const tie =
    activeRelease !== null &&
    bundledRelease !== null &&
    activeRelease.revision === bundledRelease.revision;
  const useActive =
    activeRelease !== null &&
    (bundledRelease === null ||
      activeRelease.revision > bundledRelease.revision ||
      (tie && activeRelease.content === bundledRelease.content));
  const file = useActive ? active : bundled;
  newestTablePick = { key, file };
  log(
    `builtin provider table: ${useActive ? "runtime active copy" : "bundled"} ` +
      `(active revision ${activeRelease?.revision ?? "none"} vs bundled revision ${bundledRelease?.revision ?? "none"})` +
      `${tie ? ` [tie: ${useActive ? "same" : "different"} content]` : ""}: ${file}`,
  );
  return file;
}

/**
 * Env vars pointing the CLI at its provider tables, mirroring the desktop
 * host's own injection. Locates the builtin file next to the resolved CLI
 * entry (sibling `provider/` — npm/dev layout — or `../config/provider/` —
 * the .app bundle layout) and returns BOTH
 * `{ZCODE_BUILTIN_PROVIDER_CONFIG_FILE, ZCODE_PERSONAL_PROVIDER_CONFIG_FILE}`;
 * `{}` when the entry is not a JS file, is missing, or carries no provider
 * config anywhere (old CLIs, PATH installs) — those boot without one.
 *
 * The builtin value is the bundled file OR the host's refreshed runtime copy,
 * whichever release is newer — the runtime copy on a tie (`newestBuiltinTable`).
 *
 * BOTH vars are required: the CLI's provider bootstrap uses the injected
 * builtin path VERBATIM only when the personal var is set too — with the
 * builtin alone it re-syncs the table into a version-keyed runtime copy
 * (`~/.zcode/v2/runtime/provider/<plat>/<version>/<endpoint dir>/zcode-builtin.json`)
 * and rewires
 * its configRevision to THAT copy's path. The account-config push's
 * `basedOnZCodeBuiltinRevision` hashes the injected path, so any rewire
 * silently voids the push and every account model answers "Provider
 * Registry 中不存在 Model" (observed 2026-09: one terminal env took the
 * re-sync path deterministically while another never did). The personal
 * value is the CLI's own default location, just made explicit to unlock the
 * verbatim branch.
 *
 * The derived value deliberately OVERRIDES any inherited ambient env: the
 * host injects version-keyed runtime paths
 * (`…/runtime/provider/<plat>/<appVersion>/endpoint-<hash>/zcode-builtin.json`)
 * that go stale or vanish across app updates, while the derived path always
 * matches the entry about to be launched. Only a {} result (no adjacent
 * config) leaves the ambient value untouched — for a non-bundled CLI that
 * ambient value is the best hint.
 */
export function builtinProviderEnv(entryArg?: string): NodeJS.ProcessEnv {
  const entry = entryArg ?? process.env.ZCODE_BIN ?? discoverZcodeBin();
  // The raw-spelling test ALONE, unlike the launch decision: a linked entry
  // (npm's bin link) is not the desktop entry, and a PATH install boots on the
  // CLI's own table lookup.
  if (!entry || !isRawJsEntry(entry)) return {};
  const abs = path.resolve(entry);
  if (!existsSync(abs)) return {};
  const dir = path.dirname(abs);
  const candidates = [
    path.join(dir, "provider", PROVIDER_CONFIG_NAME),
    path.join(dir, "..", "config", "provider", PROVIDER_CONFIG_NAME),
  ];
  const found = candidates.find((c) => existsSync(c));
  if (!found) return {};
  const personal = zcodePersonalProviderPath();
  // A missing personal table is valid: the backend reads it as an empty layer.
  // Both paths must still be explicit to keep the builtin revision path stable.
  const appVersion = process.env[APP_VERSION_ENV]?.trim() || readDesktopAppVersion(dir);
  const env: NodeJS.ProcessEnv = {
    [BUILTIN_PROVIDER_ENV]: newestBuiltinTable(found, appVersion),
    [PERSONAL_PROVIDER_ENV]: personal,
  };
  if (appVersion && !process.env[APP_VERSION_ENV]?.trim()) {
    env[APP_VERSION_ENV] = appVersion;
  }
  return env;
}

/**
 * Translate the bridge's `ZCODE_HOME` into the backend's own data-root
 * spelling for the spawn.
 *
 * The bridge reads the ZCode data tree through `ZCODE_HOME` (it replaces
 * `~/.zcode` outright — utils.ts zcodeHomeDir), but the backend's contract is
 * `ZCODE_DATA_BASE_DIR`: the PARENT of `.zcode`
 * (packages/services/src/paths.ts:11,33-45 — getZCodeDataRootDir() is
 * `join(getDataBaseDir(), ".zcode")`; provider-runtime-env.ts:60,76 reads the
 * same var). Without the translation, a bridge running against an isolated
 * tree discovers skills/MCP/credentials there while the spawned backend still
 * reads the real `~/.zcode` — split-brain. An unset ZCODE_HOME returns {} so
 * any ambient ZCODE_DATA_BASE_DIR passes through untouched.
 *
 * The translation only EXISTS when the tree's basename is `.zcode` — the
 * backend unconditionally appends `.zcode` to the base dir, so a differently
 * named tree cannot be projected onto it at all. dirname() of such a path
 * would point the backend at a sibling `.zcode` that may belong to someone
 * else entirely; leaving the env unset (backend reads the ambient default)
 * and warning is the honest failure — the mismatch is visible instead of
 * silently wired to the wrong tree.
 */
let warnedNonZcodeHome = false;
export function zcodeDataBaseDirEnv(): NodeJS.ProcessEnv {
  const home = process.env.ZCODE_HOME?.trim();
  if (!home) return {};
  const resolved = path.resolve(home);
  if (path.basename(resolved) !== ".zcode") {
    if (!warnedNonZcodeHome) {
      warnedNonZcodeHome = true;
      warn(
        `ZCODE_HOME='${resolved}' does not end in '.zcode' — the backend only understands a ` +
          `base dir + '.zcode', so it will NOT see this tree (leaving ZCODE_DATA_BASE_DIR unset)`,
      );
    }
    return {};
  }
  return { ZCODE_DATA_BASE_DIR: path.dirname(resolved) };
}

/**
 * Happy Eyeballs (`autoSelectFamily`, on by default since Node 20.13) gives
 * each connect attempt a 250ms budget. On a network with no IPv6 route where
 * the provider edge answers in just over 250ms, every undici connect is
 * aborted before it can establish and fetch fails with an empty-message
 * AggregateError — every model request then dies as `Cannot connect to API:`
 * no matter how often it retries, while curl/plain connects to the same host
 * succeed. Disabling it restores the pre-20.13 sequential connect, which
 * works. Set ZCODE_KEEP_HAPPY_EYEBALLS=1 to keep RFC 8305 behavior.
 *
 * Disabling it also removes the dual-stack fallback: `net.connect` then uses a
 * single-address lookup, so a host that resolves `::1` first but only listens
 * on IPv4 fails hard (ECONNREFUSED) instead of falling through — every local
 * provider configured as `http://localhost:PORT` (IPv4-only listeners) dies.
 * `--dns-result-order=ipv4first` restores the pre-17 lookup order so that
 * single address is the IPv4 one; it only reorders, so an IPv6-only host still
 * resolves to IPv6 and IPv4-only edges still connect directly.
 */
function happyEyeballsArgs(): string[] {
  return process.env.ZCODE_KEEP_HAPPY_EYEBALLS
    ? []
    : ["--no-network-family-autoselection", "--dns-result-order=ipv4first"];
}

/**
 * The backend in app-server mode always registers its Cron* tools, each
 * implemented by asking THIS client over `automation/*` JSON-RPC requests —
 * which the bridge does not serve (host capability, see docs/BACKLOG.md).
 * Advertised-but-unservable tools trap the model, so they are disallowed by
 * default. `ZCODE_ENABLE_AUTOMATION_TOOLS=1` opts back in for a host that
 * does implement the port (#192). CronPauseSelf joined the always-registered
 * set in 0.17.1 (automation run self-pause; upstream hides it from ordinary
 * turns and puts it in remote workspaces' denylist — the bridge's headless
 * backend never carries a run's automationId, so it can never be used).
 */
const AUTOMATION_TOOL_DEFAULTS = [
  "CronCreate",
  "CronList",
  "CronUpdate",
  "CronDelete",
  "CronPauseSelf",
];

function disallowedToolsValue(): string | undefined {
  const fromEnv = process.env.ZCODE_DISALLOWED_TOOLS?.trim();
  if (process.env.ZCODE_ENABLE_AUTOMATION_TOOLS === "1") {
    return fromEnv || undefined;
  }
  const user = fromEnv ? fromEnv.split(/[,\s]+/).filter(Boolean) : [];
  const merged = [...new Set([...user, ...AUTOMATION_TOOL_DEFAULTS])];
  return merged.length > 0 ? merged.join(" ") : undefined;
}

/**
 * The same merged disallow list as an array — the shape the per-session
 * `toolDenylist` param takes (handlers/session.ts). Empty when nothing is
 * disallowed. Deduped; the user's entries come first, then the defaults.
 */
export function disallowedToolList(): string[] {
  const value = disallowedToolsValue();
  return value ? [...new Set(value.split(/[,\s]+/).filter(Boolean))] : [];
}

/**
 * The backend subcommand and its flags, shared by every launch path.
 *
 * `ZCODE_DISALLOWED_TOOLS` is merged with the default Cron* disallow list
 * (see AUTOMATION_TOOL_DEFAULTS) and passed as the app-server's
 * `--disallowed-tools` value; unset means only the defaults. NOTE the
 * app-server command path parses this flag but never consumes it (upstream
 * cli/src/run.ts routes `toolDisallowlist` to the prompt/TUI paths only), so
 * the EFFECTIVE channel is the per-session `toolDenylist` on session/create
 * and session/resume (#340). The flag stays for a future CLI that wires it.
 */
export function backendArgs(): string[] {
  const disallowed = disallowedToolsValue();
  return ["app-server", "--stdio", ...(disallowed ? ["--disallowed-tools", disallowed] : [])];
}

/** Resolve the full argv to launch `zcode app-server --stdio`. The catalog
 * probe path re-runs per session/new flight, so its resolution is memoized
 * per process (ZCODE_BIN and the candidate set cannot change mid-process). */
export function resolveZcodeCommand(opts: { catalogProbe?: boolean } = {}): string[] {
  const probeEnv = opts.catalogProbe ? { ...process.env } : undefined;
  if (probeEnv) {
    delete probeEnv.NODE_OPTIONS;
    delete probeEnv.NODE_PATH;
  }
  const memoKey = opts.catalogProbe ? (process.env.ZCODE_BIN ?? "") : null;
  if (memoKey !== null && probeResolutionMemo?.key === memoKey) {
    return [...probeResolutionMemo.argv];
  }
  const argv = resolveZcodeCommandOnce(probeEnv, opts.catalogProbe === true);
  if (memoKey !== null) probeResolutionMemo = { key: memoKey, argv };
  return [...argv];
}

/**
 * The Nodes a JS backend entry may be launched with, in order. The catalog
 * probe leads with this process's own interpreter — except where that is no
 * Node: under Electron it is the Electron binary, and inside a compiled
 * executable it is the executable, which would read the probe's `-e` as its
 * own command line.
 */
export function backendNodeCandidates(leadWithOwn: boolean): string[] {
  const own =
    leadWithOwn && process.release.name === "node" && !process.versions.electron && !isStandalone();
  return own ? [process.execPath, ...candidateNodeBinaries()] : candidateNodeBinaries();
}

function resolveZcodeCommandOnce(
  probeEnv: NodeJS.ProcessEnv | undefined,
  catalogProbe: boolean,
): string[] {
  const zcodeBin = process.env.ZCODE_BIN ?? discoverZcodeBin() ?? "zcode";
  // Non-JS bin (e.g. a `zcode` command or wrapper) → use as-is, rely on its own shebang.
  if (!launchesThroughNode(zcodeBin)) {
    return [zcodeBin, ...backendArgs()];
  }
  // JS file → launch with an explicit sqlite-capable Node to bypass the shebang.
  // An npm-style bin link is one too: left on its shebang it ran on whatever
  // `node` the launch PATH held, past the probe and `ZCODE_NODE` alike, and
  // Node resolves a link for module loading exactly as the shebang did.
  for (const nodeBin of backendNodeCandidates(catalogProbe)) {
    if (nodeSupportsBackendRuntime(nodeBin, probeEnv)) {
      let ver = "?";
      try {
        // argv form (no shell, space-safe); capture stderr so it doesn't leak.
        ver = execFileSync(nodeBin, ["--version"], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          env: probeEnv,
        }).trim();
      } catch {
        // keep "?"
      }
      log(`resolve: launching zcode with node ${nodeBin} (${ver})`);
      return [nodeBin, ...happyEyeballsArgs(), zcodeBin, ...backendArgs()];
    }
  }
  log(
    "resolve: no Node that can run the CLI; handing the JS entry to its own shebang " +
      "(backendRuntimeProblem judges that launch)",
  );
  return [zcodeBin, ...backendArgs()];
}
