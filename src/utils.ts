/**
 * Shared utilities: logging and project-wide constants.
 *
 * Logging goes to stderr so it never corrupts the stdout ACP protocol stream.
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";

import { appendDiary, noteStderrBroken, stderrIsBroken } from "./crash-guards.js";
import { debugEnabled } from "./config/settings.js";
import { standaloneInfo } from "./standalone.js";

/** ACP protocol version this server speaks. */
export const PROTOCOL_VERSION = 1;

/**
 * Package version, read once from package.json. Kept in sync with releases by
 * construction (the hardcoded constant used to drift from package.json); the
 * hub-vs-bridge version handshake in remote/ relies on it changing per
 * release.
 */
const PACKAGE_VERSION: string = (() => {
  // A compiled executable has no package.json to read: its module URLs point
  // into the bundle. The launcher baked the version of the dist it built.
  const baked = standaloneInfo()?.version;
  if (baked) return baked;
  try {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
      version?: string;
    };
    return pkg.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
})();

/** Agent identity advertised in the initialize response. */
export const AGENT_INFO = {
  name: "zcode-acp-server",
  title: "ZCode",
  version: PACKAGE_VERSION,
} as const;

/**
 * Root of the ZCode data directory, resolved like the backend resolves its
 * own (`getDataBaseDir`, packages/services/src/paths.ts — it reads the env
 * alone; the bootstrap `dataBaseDir` in setting.json is the desktop's).
 * Resolved at call time so a caller can change the env before reading.
 *
 *   1. `ZCODE_HOME` replaces `~/.zcode` outright, so a bridge can run against
 *      an isolated ZCode install (a second account, a container mount, a test
 *      fixture) without touching the user's real one.
 *   2. `ZCODE_DATA_BASE_DIR` — the backend's own spelling of a relocated data
 *      tree: the PARENT of `.zcode`, which the desktop passes to its agents
 *      once the data directory was moved. Without this rung a bridge started
 *      with the variable set read one tree while the backend it spawned read
 *      another.
 *   3. `~/.zcode` under HOME.
 */
export function zcodeHomeDirFor(env: NodeJS.ProcessEnv): string {
  const explicit = env.ZCODE_HOME;
  if (explicit) return explicit;
  const baseDir = env.ZCODE_DATA_BASE_DIR?.trim();
  if (baseDir) return path.join(baseDir, ".zcode");
  return path.join(env.HOME || env.USERPROFILE || "~", ".zcode");
}

export function zcodeHomeDir(): string {
  return zcodeHomeDirFor(process.env);
}

/**
 * Path to the ZCode v2 config (credentials + provider/model metadata).
 * Module-level snapshot: `ZCODE_HOME` must be set before the process starts.
 */
export const ZCODE_CREDS_PATH = path.join(zcodeHomeDir(), "v2", "config.json");

/**
 * Path to the desktop's personal provider config (3.12+): the desktop writes
 * user-added providers and models HERE, and the backend registry reads it
 * directly — legacy config.json's provider map stopped syncing. Per call, so
 * discovery follows a `ZCODE_HOME` change made after import (tests).
 */
export function zcodePersonalProviderPath(): string {
  return path.join(zcodeHomeDir(), "v2", "provider_config.json");
}

/**
 * Path to the ZCode CLI config (skills/plugins/MCP enablement). Per call, so
 * discovery follows a `ZCODE_HOME` change made after import (tests).
 */
export function zcodeCliConfigPath(): string {
  return path.join(zcodeHomeDir(), "cli", "config.json");
}

/** Root of the ZCode plugin cache directory (per call — see above). */
export function zcodePluginCacheDir(): string {
  return path.join(zcodeHomeDir(), "cli", "plugins", "cache");
}

/**
 * Root of the ZCode user-scope agent definitions (`~/.zcode/agents/*.md`).
 * Per call, so discovery follows a `ZCODE_HOME` change made after import.
 */
export function zcodeAgentsDir(): string {
  return path.join(zcodeHomeDir(), "agents");
}

/**
 * Path of the agent state file (`~/.zcode/v2/agents-state.json`): per-agent
 * enablement plus the built-in agents' model overrides. Per call — see above.
 */
export function zcodeAgentsStatePath(): string {
  return path.join(zcodeHomeDir(), "v2", "agents-state.json");
}

/** Path of the CLI agent database (`~/.zcode/cli/db/db.sqlite`) — usage stats. */
export function zcodeUsageDbPath(): string {
  return path.join(zcodeHomeDir(), "cli", "db", "db.sqlite");
}

/** Path of the encrypted credential store (`~/.zcode/v2/credentials.json`). */
export function zcodeCredentialsPath(): string {
  return path.join(zcodeHomeDir(), "v2", "credentials.json");
}

/**
 * Slash commands surfaced to the editor. Each maps to a ZCode session method
 * that the server forwards when the user types the command.
 *
 * Commands handled by the bridge (compact/goal/fork/model/mode/thought/quota/
 * mcp) are intercepted in `handleSlashCommand`. Commands handled by the ZCode
 * backend (init) and plugin commands (code-review etc.) pass through to
 * `session/send` — the backend resolves them before the model.
 *
 * Discovered Skills (arco-design, tdd, etc.) are also appended to the command
 * list at startup via `buildAllCommands()` — they pass through as normal text
 * and the model resolves them via its `Skill` tool.
 */
export const SLASH_COMMANDS = [
  {
    name: "auto",
    description: "Autonomous loop: start, status, pause, resume, stop",
    input: { hint: "<objective> | status | pause | resume | stop" },
  },
  { name: "compact", description: "Compress conversation context (free up tokens)" },
  {
    name: "goal",
    description: "Set or show the session goal",
    input: { hint: "goal description" },
  },
  { name: "fork", description: "Fork the session at the latest checkpoint" },
  {
    name: "mode",
    description: "Switch permission mode (plan/build/edit/guarded/yolo)",
    input: { hint: "plan|build|edit|guarded|yolo" },
  },
  {
    name: "model",
    description: "Switch the session model",
    input: { hint: "GLM-5.3|GLM-5.2|GLM-5-Turbo" },
  },
  {
    name: "thought",
    description: "Set the reasoning effort",
    input: { hint: "low|high|max" },
  },
  { name: "quota", description: "Show remaining usage quota (5h / weekly / MCP)" },
  {
    name: "rename",
    description: "Rename the current session (title)",
    input: { hint: "<new title>" },
  },
  { name: "resume", description: "Resume a past session into this thread (picker popup)" },
  { name: "mcp", description: "List available MCP servers" },
  { name: "init", description: "Create or update workspace AGENTS.md instructions" },
  // Gated commands (dynamic-workflow verdict): advertised only when the gate
  // is enabled — index.ts filters them out at every send site.
  {
    name: "workflow",
    description: "Describe a dynamic multi-step workflow for the model to run",
    input: { hint: "<workflow description>" },
  },
  { name: "workflows", description: "List saved workflows and recent runs" },
] as const;

/** Static metadata for the configOptions selects (model/mode/thought). */
export const CONFIG_META = {
  model: {
    name: "Model",
    category: "model",
    options: [] as Array<{ value: string; name: string }>,
  },
  mode: {
    name: "Mode",
    category: "mode",
    options: [
      { value: "plan", name: "plan" },
      { value: "build", name: "build" },
      { value: "edit", name: "edit" },
      { value: "guarded", name: "guarded" },
      { value: "yolo", name: "yolo" },
    ],
  },
  thought: {
    name: "Thought Level",
    category: "thought_level",
    // Fallback only — the real vocabulary is per model (read from the
    // enabled provider's models[].reasoning.variants). These values match
    // the default coding-plan model (GLM-5.3): low/high/max, verified
    // against the runtime's own session/read.
    options: [
      { value: "low", name: "low" },
      { value: "high", name: "high" },
      { value: "max", name: "max" },
    ],
  },
} as const;

/** configId → zcode method + param key (model deliberately absent — switch via runtimeModel). */
export const CONFIG_DISPATCH: Record<string, { method: string; paramKey: string }> = {
  mode: { method: "session/setMode", paramKey: "mode" },
  thought: { method: "session/setThoughtLevel", paramKey: "thoughtLevel" },
};

/**
 * Logging. Two levels, both write to stderr (stdout is reserved for the ACP
 * JSON-RPC stream):
 *   - `warn(msg)`: always emitted — failures the user can perceive (fatal
 *     exit, broken backend pipe, command/permission failures, etc.).
 *   - `log(msg)`: verbose diagnostic detail — only emitted when
 *     `ZCODE_ACP_DEBUG=1` is set. Default (unset) keeps the log quiet so
 *     a stable bridge doesn't spam `Zed.log`.
 *
 * Never use `console.log` — it would corrupt the stdout protocol stream.
 */

/** True when the user opted into verbose diagnostics (config file `debug` or
 *  `ZCODE_ACP_DEBUG=1`). Read at call time so tests can flip it without
 *  re-importing the module. */
function isDebug(): boolean {
  return debugEnabled();
}

/**
 * One line to stderr. A hub-spawned bridge outlives its stderr pipe whenever
 * the hub restarts itself onto a new build; the stream then fails per write
 * (see crash-guards.ts), and both log levels continue in the diary alone —
 * debug lines included, since stderr was the only thing keeping them out.
 */
function writeStderr(msg: string): boolean {
  if (stderrIsBroken()) return false;
  try {
    process.stderr.write(`[zcode-acp] ${msg}\n`);
    return true;
  } catch (err) {
    noteStderrBroken(err);
    return false;
  }
}

/** Verbose diagnostic log. Only emitted when `ZCODE_ACP_DEBUG=1`. */
export function log(msg: string): void {
  if (!isDebug()) return;
  if (!writeStderr(msg)) appendDiary(msg);
}

/** Warning — always emitted. For perceivable failures. Also lands in the
 * daily on-disk diary (`~/.zcode/cli/log/zcode-acp-<date>.log`) so a crash
 * that takes stderr down still leaves a trace — see crash-guards.ts. */
export function warn(msg: string): void {
  writeStderr(msg);
  appendDiary(msg);
}

/**
 * Stable identity of an ACP client connection. Each request wraps the
 * connection in a fresh AgentContext, so the wrappers never compare equal —
 * `connectionContext` is the SDK's per-connection root (public at runtime,
 * @internal in the typings, hence the cast). `ctx.client` from a handler is
 * one such wrapper; two requests from the same editor/TUI/app share the root.
 */
export function clientConnectionRoot(client?: unknown): unknown {
  return (client as { connectionContext?: unknown } | undefined)?.connectionContext;
}

/**
 * An environment for a THIRD-PARTARY agent: the bridge's own plumbing
 * (`ZCODE_ACP_*`) removed. Those names carry a host's role state and, on a
 * hub-incubated bridge, its remote token — an agent's shell tool and every
 * MCP server it spawns would read them. `ZCODE_ACP_DEBUG` stays: it only
 * opens the debug log.
 */
export function withoutBridgePlumbing(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    if (name.startsWith("ZCODE_ACP_") && name !== "ZCODE_ACP_DEBUG") continue;
    out[name] = value;
  }
  return out;
}

/**
 * Compare two semver-like version strings numerically (e.g. "10.0.0" > "2.0.0").
 * Falls back to lexicographic comparison for non-numeric segments. Used by
 * plugin/skill/MCP discovery to find the latest cached version directory.
 *
 * Returns positive if a > b, negative if a < b, 0 if equal.
 */
export function compareVersions(a: string, b: string): number {
  // Empty string sorts before any version (so the first candidate always wins
  // against the initial "" sentinel used by discovery loops).
  if (!a && !b) return 0;
  if (!a) return -1;
  if (!b) return 1;
  const pa = a.split(".");
  const pb = b.split(".");
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const na = Number(pa[i] ?? "0");
    const nb = Number(pb[i] ?? "0");
    if (Number.isNaN(na) || Number.isNaN(nb)) {
      // Non-numeric segment — fall back to lexicographic.
      return (pa[i] ?? "").localeCompare(pb[i] ?? "");
    }
    if (na !== nb) return na - nb;
  }
  return 0;
}
