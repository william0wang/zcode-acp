/**
 * Antigravity quota — the `antigravity` section of the combined quota
 * (`account/usage_stats` and `GET /api/quota`).
 *
 * `agy acp` has no account surface and advertises no slash command, but the
 * CLI's own `/usage` runs headless: `agy -p /usage --output-format json`
 * answers a local command — `num_turns: 0`, every token counter zero, so no
 * model turn — with `command.data.groups[]`, each holding `buckets[]`
 * (`window`, `remaining_fraction`, `reset_time`). The CLI signs ITSELF in for
 * that read (print mode's "silent auth": its own keyring login, refreshed
 * when expired); nothing here reads or handles a credential. Measured on
 * 1.5.21: about 4.5 s, and it answers while a relay's `agy acp` is running.
 *
 * One run is the CLI's whole start — a language server of its own, Google
 * calls under that login, a new `cli-*.log` — so the section keeps a cache
 * of its own instead of riding the sweep's, and nothing refreshes it on a
 * timer: a request inside the TTL reads the cached answer and starts no CLI,
 * and one that finds it aged WAITS for a new query (one at a time, bounded).
 * Serving the aged answer first would not do here — the quota card is read
 * on demand and no client polls for a later update, so that answer would
 * stay on screen until the next open.
 */

import { spawn } from "node:child_process";
import { homedir } from "node:os";

import { ANTIGRAVITY_KIND, loadEngineRegistry } from "../engines/registry.js";
import { envWithLoginShell } from "../remote/login-shell-env.js";
import { warn } from "../utils.js";

/** The headless form of the CLI's `/usage` command (alias `/quota`). */
const USAGE_ARGS = ["-p", "/usage", "--print-timeout", "20s", "--output-format", "json"];

/**
 * How long an answer stands: the limits are weekly and 5-hour windows, and a
 * new answer is a process start — asked for when a request finds this much
 * time gone by, never on a timer.
 */
export const ANTIGRAVITY_TTL_MS = 30 * 60_000;
/**
 * How long an answer that carries nothing stands. `unavailable` (a login or
 * network blip) and `not_configured` (the CLI may just have been installed —
 * the engine's profile exists on every machine, so that is every one without
 * it) are re-asked soon: a retry is one process start.
 */
const UNANSWERED_TTL_MS = 30_000;
/**
 * How long a requester waits for the CLI, with nothing cached or an aged
 * answer: under the clients' 10 s deadline. Past it the previous answer is
 * served instead (`unavailable` when there is none); the query runs on.
 */
export const ANTIGRAVITY_WAIT_MS = 8_000;
/** The query is given up on after this, whatever the process is doing. */
const QUERY_TIMEOUT_MS = 25_000;
/** Output kept from the CLI; an answer is a few kilobytes. */
const MAX_OUTPUT_CHARS = 1024 * 1024;

/** One limit window of an Antigravity model group. */
export interface AntigravityBucket {
  /** The upstream's bucket id, e.g. `gemini-weekly`. */
  id: string;
  /** The upstream's window word, e.g. `weekly`. */
  window: string;
  /** A short row label by window (`Week`); the upstream's name for a window it has not shown before. */
  label: string;
  /** Used percentage (0–100) — the upstream reports what REMAINS. */
  usagePercent: number;
  /** Epoch ms when the window refills, when the upstream names it. */
  resetsAt?: number;
}

/** One model group: its models share the group's buckets. */
export interface AntigravityGroup {
  name: string;
  /** The upstream's sentence naming the models in the group. */
  description?: string;
  buckets: AntigravityBucket[];
}

/**
 * `not_configured` is the engine's CLI missing from this machine — the
 * client omits the section, as it does for an unconfigured provider.
 */
export type AntigravityQueryResult =
  | { kind: "success"; groups: AntigravityGroup[] }
  | { kind: "not_configured" }
  | { kind: "unavailable" };

/** Row labels in the card's vocabulary (`5h` / `Week`, like the GLM card's). */
const WINDOW_LABELS: Record<string, string> = { weekly: "Week", monthly: "Month", "5h": "5h" };

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * The headless command's stdout, or null when it is not the usage command's
 * answer — a model's reply (a CLI too old to run slash commands headless), a
 * login prompt, anything else.
 */
export function parseAntigravityUsage(stdout: string): AntigravityQueryResult | null {
  let json: unknown;
  try {
    json = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!isRecord(json) || !isRecord(json["command"]) || json["command"]["name"] !== "usage") {
    return null;
  }
  const data = json["command"]["data"];
  const rawGroups = isRecord(data) && Array.isArray(data["groups"]) ? data["groups"] : [];
  const groups: AntigravityGroup[] = [];
  for (const raw of rawGroups) {
    if (!isRecord(raw) || typeof raw["name"] !== "string" || !Array.isArray(raw["buckets"])) {
      continue;
    }
    const buckets: AntigravityBucket[] = [];
    for (const b of raw["buckets"]) {
      const remaining = isRecord(b) ? b["remaining_fraction"] : undefined;
      if (!isRecord(b) || typeof b["id"] !== "string" || typeof remaining !== "number") continue;
      if (!Number.isFinite(remaining)) continue;
      const window = typeof b["window"] === "string" ? b["window"] : "";
      const resetsAt =
        typeof b["reset_time"] === "string" ? Date.parse(b["reset_time"]) : Number.NaN;
      buckets.push({
        id: b["id"],
        window,
        label:
          WINDOW_LABELS[window] ??
          (typeof b["name"] === "string" && b["name"] ? b["name"] : b["id"]),
        usagePercent: (1 - Math.min(1, Math.max(0, remaining))) * 100,
        ...(Number.isFinite(resetsAt) && { resetsAt }),
      });
    }
    if (buckets.length === 0) continue;
    groups.push({
      name: raw["name"],
      ...(typeof raw["description"] === "string" &&
        raw["description"] && { description: raw["description"] }),
      buckets,
    });
  }
  return groups.length > 0 ? { kind: "success", groups } : null;
}

let warned = false;

/** One warning per failure streak: a broken CLI re-asked every half minute must not flood the log. */
function warnFailure(reason: string): void {
  if (warned) return;
  warned = true;
  warn(`quota: antigravity usage unavailable — ${reason}`);
}

interface CommandOutcome {
  stdout: string;
  /** The executable could not be started. */
  missing: boolean;
  /** Why the answer cannot be used, when it cannot: the exit, the deadline, stderr's last line. */
  failure?: string;
}

/**
 * Run the CLI once, collecting stdout. Settles at `timeoutMs` whatever the
 * process is doing — an answer held up by a child keeping the pipes open
 * would keep the cache from refreshing — and kills the whole process group
 * then (`detached` makes the CLI one of its own).
 *
 * `detached` plus an ignored stdin also leave the CLI WITHOUT a controlling
 * terminal, and that must stay: not logged in, its print mode reports
 * "cannot complete interactive login" and exits — with a terminal it would
 * start one (a prompt, a browser) from a bridge that may be running inside a
 * TUI window.
 */
function runUsageCommand(
  command: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<CommandOutcome> {
  return new Promise((resolve) => {
    const child = spawn(command, USAGE_ARGS, {
      env,
      // The home dir: the hub's own cwd may be long gone, and a missing cwd
      // reads as the same ENOENT as a missing binary.
      cwd: homedir(),
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (failure?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ stdout, missing: false, ...(failure && { failure }) });
    };
    const timer = setTimeout(() => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
      } catch {
        // already gone
      }
      finish(`no answer within ${timeoutMs} ms`);
    }, timeoutMs);
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
      if (stdout.length < MAX_OUTPUT_CHARS) stdout += chunk;
    });
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
      if (stderr.length < MAX_OUTPUT_CHARS) stderr += chunk;
    });
    // ENOENT and friends: no process ever started.
    child.once("error", (e: NodeJS.ErrnoException) => {
      settled = true;
      clearTimeout(timer);
      resolve({ stdout: "", missing: e.code === "ENOENT", failure: e.message });
    });
    child.once("close", (code, signal) => {
      if (code === 0) return finish();
      const lastLine = stderr.trim().split("\n").at(-1)?.slice(0, 200);
      finish(lastLine || (signal ? `killed by ${signal}` : `exit ${code}`));
    });
  });
}

/**
 * Ask the engine's CLI. Never throws: every failure is a `kind` for the
 * client's status line. `options.env` bypasses the login-shell PATH probe
 * (tests), exactly like the relay's upstream launch.
 */
export async function queryAntigravityUsage(
  options: { env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<AntigravityQueryResult> {
  // An unmocked test path must not reach this machine's real CLI — and
  // through it the user's account. The tests that exercise the query name
  // their own environment.
  if (!options.env && process.env.VITEST) return { kind: "not_configured" };
  const spawnSpec = loadEngineRegistry().get(ANTIGRAVITY_KIND)?.spawn;
  if (!spawnSpec) return { kind: "not_configured" };
  const base = { ...(options.env ?? process.env), ...spawnSpec.env };
  const env = options.env ? base : await envWithLoginShell(base);
  const run = await runUsageCommand(spawnSpec.command, env, options.timeoutMs ?? QUERY_TIMEOUT_MS);
  if (run.missing) return { kind: "not_configured" };
  const parsed = run.failure ? null : parseAntigravityUsage(run.stdout);
  if (!parsed) {
    warnFailure(run.failure ?? "the CLI's answer is not the usage command's");
    return { kind: "unavailable" };
  }
  warned = false;
  return parsed;
}

let cached: { result: AntigravityQueryResult; at: number } | null = null;
let inflight: Promise<AntigravityQueryResult> | null = null;
let query: typeof queryAntigravityUsage = queryAntigravityUsage;

/** Test seams: swap the query, drop the cache. */
export function setAntigravityQueryForTests(
  fn: (() => Promise<AntigravityQueryResult>) | null,
): void {
  query = fn === null ? queryAntigravityUsage : fn;
}

export function resetAntigravityCacheForTests(): void {
  cached = null;
  inflight = null;
  warned = false;
}

function refresh(): Promise<AntigravityQueryResult> {
  if (!inflight) {
    inflight = query()
      .catch((): AntigravityQueryResult => ({ kind: "unavailable" }))
      .then((result) => {
        cached = { result, at: Date.now() };
        return result;
      })
      .finally(() => {
        inflight = null;
      });
  }
  return inflight;
}

/** `promise`'s value, or `fallback` once `ms` has passed — the timer is dropped when the promise is first. */
function within<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(fallback);
      },
    );
  });
}

/**
 * The section's answer: the cached one at once while it stands, otherwise a
 * new query's — the requester waits for it (one query at a time), and only
 * past `ANTIGRAVITY_WAIT_MS` gets the previous answer instead.
 */
export function antigravityUsageStats(): Promise<AntigravityQueryResult> {
  const ttl = cached?.result.kind === "success" ? ANTIGRAVITY_TTL_MS : UNANSWERED_TTL_MS;
  if (cached && Date.now() - cached.at < ttl) return Promise.resolve(cached.result);
  // The query runs on and fills the cache whichever way this answers.
  return within(refresh(), ANTIGRAVITY_WAIT_MS, cached?.result ?? { kind: "unavailable" });
}
