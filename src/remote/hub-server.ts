/**
 * Hub daemon — machine-level singleton for remote access.
 *
 * The hub is the ONLY public entry point (the port a tunnel maps). It does
 * token auth, instance discovery, and byte-level WebSocket proxying from a
 * remote client to one bridge's loopback ACP endpoint (ADR-0002), plus two
 * plain-HTTP conveniences that spare clients a full ACP round-trip (ADR-0005):
 * a proxied per-instance /status, and an account-level /api/quota queried
 * directly (quota belongs to the machine's credentials, not to any instance).
 * POST /api/upgrade lets a client TRIGGER a self-decided restart: the hub
 * re-checks whether the on-disk build is newer than the running process and,
 * only if so, re-spawns itself onto it — the decision is never the client's.
 * It holds no session state and understands no ACP — a proxied connection
 * stays bound to one instance for its whole lifetime.
 *
 * Bridges register via POST /api/register every 10s (the registration doubles
 * as the heartbeat; entries older than the heartbeat TTL are pruned). A client
 * that needs an immediately-honest list (e.g. a phone app's pull-to-refresh)
 * passes ?probe=1 to /api/instances: the hub TCP-probes each registered
 * loopback port and prunes unreachable bridges before answering — no periodic
 * probing, the cost is paid only when someone refreshes. When no instance is
 * registered and no proxy is active for `idleExitMs`, the hub re-reads the
 * user config LIVE: remote still enabled → stays resident (phone-driven
 * create/resume must work with zero local bridges); disabled → exits, and the
 * next bridge re-spawns it on demand.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import type { Dirent } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import {
  createServer,
  get as httpGet,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { EventEmitter } from "node:events";
import net from "node:net";
import path from "node:path";
import process from "node:process";
import { homedir, tmpdir } from "node:os";
import type { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";

import { WebSocket, WebSocketServer, type RawData } from "ws";

import { diskCliLaunch, packageLaunch } from "../runtime.js";
import { sessionTabTitle } from "../terminal-title.js";
import { packageFile } from "../standalone.js";
import { AGENT_INFO, compareVersions, log, warn } from "../utils.js";
import { recordClosedSessionIds } from "../closed-sessions.js";
import { expandHomePath, hardDeleteArmed, type TerminalPrefs } from "../config/user-config.js";
import { tuiStatsSegments } from "../config/settings.js";
import {
  BACKEND_ENV,
  isKnownEngineKind,
  isRelayKind,
  sessionKey,
  ZCODE_KIND,
} from "../engines/registry.js";
import { ENGINE_HANDSHAKE_TIMEOUT_MS } from "../engines/probe.js";
import { resolveMaterializedSessionIds } from "../lazy-sessions.js";
import { UPSTREAM_CALL_TIMEOUT_MS } from "../relay/upstream.js";
import { readCodeFingerprint } from "./code-fingerprint.js";
import {
  remoteEnabledLive,
  remoteExecEnabledLive,
  remoteProjectRoots,
  remoteTerminalPrefs,
} from "./config.js";
import { queuedPurgeCapability, takeHubHandoff, writeHubHandoff } from "./hub-handoff.js";
import { HubPurge } from "./hub-purge.js";
import { isPurgeSessionId, purgeQueue } from "./purge-queue.js";
import {
  createTerminalRelay,
  PING_INTERVAL_MS as TERMINAL_PING_INTERVAL_MS,
  type TerminalRelay,
} from "./terminal-relay.js";
import { envWithLoginShell } from "./login-shell-env.js";
import { accountUsageStats, type UsageStatsResult } from "../handlers/account.js";
import { BOOT_RESUME_TRIGGER } from "../handlers/session.js";
import {
  createSettingsHandler,
  isWorkflowSettingsPath,
  type EngineProbeFn,
} from "./settings-endpoint.js";
import { antigravityUsageStats } from "../quota/antigravity.js";
import {
  composeQuotaDock,
  formatAgyDockSegment,
  formatGoDockSegment,
  formatOcDockSegment,
  formatQuotaDock,
} from "../quota/format.js";
import { queryQuota } from "../quota/index.js";
import { queryOcUsage } from "../quota/ollama-cloud/index.js";
import { queryGoUsage } from "../quota/opencode-go/index.js";
import {
  deleteTaskRows,
  isTaskDeleted,
  listKnownWorkspaces,
  maintenanceTaskRows,
  softDeleteWorkspaceTasks,
} from "../tasks-index.js";
import { buildWorkflowOverview } from "./workflow-overview.js";
import { collectSystemStats } from "./system-stats.js";

export interface HubOptions {
  port: number;
  host: string;
  token: string;
  /**
   * Absolute path of a web-client build (`dist/`) to serve same-origin: after
   * every existing route, GET/HEAD paths resolve inside this tree (`/` →
   * index.html; content-hashed `assets/` are immutable). Unset — or a
   * missing/unreadable dir at startup (one warning, silent degradation) —
   * disables the mount; static hits never extend the hub's idle lifetime.
   */
  webDir?: string;
  /** Registration TTL before an instance is pruned (default 30s). */
  heartbeatTimeoutMs?: number;
  /**
   * How long an instance must stay probe-unreachable before ?probe=1 prunes it
   * (default 8s). A single failed probe only marks it unhealthy — a busy
   * bridge's event loop can stall past the connect timeout while fully alive.
   */
  probeGraceMs?: number;
  /** Idle time with zero instances and zero proxies before exit (default 10min). */
  idleExitMs?: number;
  /** WebSocket keepalive ping interval (default 30s; tunnels drop idle links). */
  pingIntervalMs?: number;
  /**
   * How long a visible-terminal incubation (session-create/-resume) waits for
   * the spawned bridge's registration (default TUI_REGISTER_TIMEOUT_MS; tests
   * shrink it).
   */
  tuiRegisterTimeoutMs?: number;
  /**
   * How long a relay incubation (a non-ZCode engine) waits for its bridge's
   * registration (default RELAY_REGISTER_TIMEOUT_MS; tests shrink it).
   */
  relayRegisterTimeoutMs?: number;
  /**
   * How long after its last stamped HTTP call the desktop client still counts
   * as present (default DESKTOP_PRESENCE_TTL_MS; tests shrink it).
   */
  desktopPresenceTtlMs?: number;
  /**
   * Fires when the hub decided it should restart onto newer on-disk code
   * (a newer bridge registered, or POST /api/upgrade found the dist newer).
   * The standalone daemon re-spawns a replacement before exiting (see
   * bin/hub.ts); falls back to onIdleExit when unset.
   */
  onRestart?: () => void;
  /**
   * Override the on-disk locations /api/upgrade checks against (tests point
   * these at fixtures). Defaults: this package's package.json and the dist
   * directory this module runs from.
   */
  codePaths?: { packageJson: string; distDir: string };
  /**
   * Override the frozen content fingerprint this hub compares bridges and
   * /api/upgrade against (tests inject fixtures). Default: read from the
   * code-fingerprint.json next to this module's dist root; null in dev/src.
   */
  hubFingerprint?: string | null;
  /**
   * Override where the remote session-create endpoints read the known-project
   * whitelist from (tests point this at a fixture sqlite). Default: the App's
   * tasks-index.sqlite (see listKnownWorkspaces).
   */
  projectsDbPath?: string;
  /**
   * Override the idle-exit stay-alive check (tests pin it). Default: live
   * re-read of the user config (remoteEnabledLive) — remote still enabled
   * means the hub stays resident so a phone can create/resume at any time;
   * only an explicit disable retires the daemon.
   */
  stayAliveCheck?: () => boolean;
  /**
   * Override the Remote Terminal exec gate (app ADR-0011; tests pin it).
   * Default: live re-read of `remote.exec.enabled` (remoteExecEnabledLive,
   * default false). The relay re-checks per frame and per keepalive sweep,
   * so flipping the config tears down live pairings without a hub restart.
   */
  execEnabled?: () => boolean;
  /**
   * Keepalive sweep cadence for the terminal relay legs (pong-supervised
   * pings + the exec-gate sweep for idle pairs; tests shrink it). Default
   * PING_INTERVAL_MS.
   */
  terminalPingIntervalMs?: number;
  /**
   * Override how the remote session-create / session-resume endpoints spawn
   * a bridge (tests inject a fake). Default: this node + this package's
   * dist/cli.js — an interactive TUI in a visible terminal for
   * session-create and session-resume ("tui"; resume carries the requested
   * session in ZCODE_ACP_RESUME_SESSION), a detached headless serve bridge
   * for background queries ("serve"). A "tui" attempt returns null when the
   * launch fails; the caller then walks down the terminal preference list
   * (terminalLaunches) and only spawns "serve" once every entry failed.
   */
  spawnServe?: (opts: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    /** "tui" = visible terminal (session-create/-resume); "serve" = detached headless. */
    kind: "tui" | "serve";
    /** The resolved launch for a "tui" attempt (one list entry). */
    launch?: TerminalLaunch;
    /**
     * The engine the bridge serves (ADR-0040). Absent for the ZCode engine —
     * its spawn line is unchanged — and present on every "serve" spawn of
     * another engine, which is launched as `serve --backend <kind>`. A "tui"
     * spawn never carries one: the terminal surface is the ZCode engine's.
     */
    backendKind?: string;
  }) => ChildProcess | null | Promise<ChildProcess | null>;
  /**
   * Override the ordered terminal preference list the create/resume
   * incubation walks (tests inject fixed entries). Default: resolved LIVE
   * per incubation from remoteTerminalPrefs (config file > env), so editing
   * the file takes effect without a hub restart.
   */
  terminalLaunches?: TerminalLaunch[];
  /**
   * How long after startup the hub ignores newer-bridge stale votes (tests
   * shrink to 0). Default STALE_VOTE_COOLDOWN_MS — the loop breaker so a
   * same-age respawn can never be voted into a restart churn.
   */
  staleVoteCooldownMs?: number;
  /**
   * The engine probe behind `GET /api/settings/backends` (ADR-0040). Default:
   * a throwaway `initialize` against each engine's launch line, which spawns
   * real agents — tests inject a fake.
   */
  probeEngine?: EngineProbeFn;
}

export interface HubHandle {
  port: number;
  close(): Promise<void>;
}

interface SessionSummary {
  sessionId: string;
  title?: string;
  updatedAt: number;
  /** Coarse running indicator from the bridge heartbeat (ADR-0005); absent on older bridges. */
  status?: "running" | "idle";
}

interface InstanceEntry {
  id: string;
  port: number;
  pid: number;
  startedAt: number;
  workspace: string;
  sessions: SessionSummary[];
  lastSeen: number;
  /** "editor" (stdio bridge) or "serve" (headless, hub-spawned, ADR-0014). */
  origin: "editor" | "serve";
  /**
   * The engine this bridge serves (ADR-0040). ZCode for a bridge that reports
   * none — every bridge older than the field is a ZCode one — and the key
   * that keeps two engines' sessions apart in one hub (see `sessionKey`).
   */
  backendKind: string;
  /**
   * Hub-incubation correlation (ADR-0016/0017): the nonce this bridge's
   * incubation spawned it with, echoed from ZCODE_ACP_SPAWN_NONCE. Absent on
   * bridges started by hand or by older hubs — the incubation poll falls back
   * to any nonce-less registration for them.
   */
  nonce?: string;
  /**
   * The incubated TUI tree this serve bridge lives in (ZCODE_ACP_TUI_CLI_PID —
   * the .command script's $$, exec'd into the CLI; ADR-0016). Absent on
   * headless serve bridges and editor bridges. Instance shutdown uses it to
   * tear the whole window tree down — the bridge alone is only the leaf.
   */
  tuiPid?: number;
  /** First failed ?probe=1 timestamp; a bridge alive enough to re-register clears it. */
  unhealthySince?: number;
  /**
   * The bridge's own self-reported code identity, echoed on every heartbeat
   * (`codeFingerprint` + `version`). The reuse decision compares it against
   * the code on disk NOW: a bridge that cannot match it is running different
   * code than a fresh spawn would load, so new work must not be routed there
   * (see `bridgeRunsStaleCode`). Absent on bridges older than the fingerprint
   * protocol — those fall back to the mtime/version signals.
   */
  version?: string;
  codeFingerprint?: string;
  queuedPurgeVersion?: number;
  queuedPurgeBackendGeneration?: number;
  unsupportedQueuedPurgeGeneration?: number;
  purgeLiveSessionIds?: string[];
  purgeLivenessUnknown?: true;
}

function legacyPurgeLiveness(
  backendKind: string,
  rawIds: readonly string[] | undefined,
  sessions: readonly SessionSummary[],
): Pick<InstanceEntry, "purgeLiveSessionIds" | "purgeLivenessUnknown"> {
  if (backendKind !== ZCODE_KIND || rawIds || !sessions.length) return {};
  const ids = resolveMaterializedSessionIds(sessions.map(({ sessionId }) => sessionId));
  // A failed alias-store read is not evidence that the legacy holders went idle.
  return ids === null ? { purgeLivenessUnknown: true } : { purgeLiveSessionIds: ids };
}

const HEARTBEAT_TIMEOUT_MS = 30_000;
const IDLE_EXIT_MS = 10 * 60_000;
const PING_INTERVAL_MS = 30_000;
/** Max subdirectory names per GET /api/fs/list before truncation. */
const FS_LIST_LIMIT = 2000;
/**
 * Per-instance TCP probe timeout for /api/instances?probe=1. Generous on
 * purpose: the bridge is single-threaded and a busy event loop (large payload
 * parse, sync fs) can delay accept() well past a tight timeout while the
 * process is perfectly healthy.
 */
const PROBE_TIMEOUT_MS = 2_000;
/**
 * An instance must be probe-unreachable for at least this long before the
 * probe prunes it. One failed probe only marks unhealthySince — the next
 * ?probe=1 (clients poll every 3–5s) prunes only if the mark is older than
 * this. A hard-killed bridge still disappears in ~2 polls instead of waiting
 * out the 30s heartbeat TTL; a momentary event-loop stall no longer evicts a
 * live instance and kicks attached clients ("Instance went away").
 */
const PROBE_GRACE_MS = 8_000;
const MAX_BODY_BYTES = 1024 * 1024;
/**
 * Desktop Presence by recent request (amendment to ADR-0016): the desktop app
 * polls GET /api/instances every 15s for its whole lifetime (DISCOVERY_REFRESH_MS
 * in the app's runtime.rs), every call stamped with DESKTOP_CLIENT_HEADER. That
 * poll is the one presence signal an IDLE desktop still emits: connection
 * presence (`desktopPairs`) ends with the last proxied ACP connection, and a
 * serve bridge self-exits once its last session closes — so a running desktop
 * app with no open tab was invisible, and the next phone-originated
 * create/resume opened a terminal window next to it. Three poll intervals of
 * slack: the app schedules each poll AFTER the previous answer lands, so a
 * slow hub stretches the gap past 15s.
 */
const DESKTOP_PRESENCE_TTL_MS = 45_000;

/** Constant-time token compare (hash both to equal length first). */
function tokenEquals(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb);
}

function authorized(req: IncomingMessage, url: URL, token: string): boolean {
  const header = req.headers.authorization;
  if (header?.startsWith("Bearer ")) return tokenEquals(header.slice(7), token);
  const query = url.searchParams.get("token");
  return query !== null && tokenEquals(query, token);
}

function setCors(res: ServerResponse): void {
  // The web UI is deployed either as a separate origin (Netlify/Cloudflare
  // Pages) or same-origin from the hub's own static mount (remote.webDir);
  // the token is the boundary in both shapes.
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
  // Custom response headers JS may read cross-origin; without this the file
  // viewer's line-window fetches cannot see X-Zcode-First-Line at all.
  res.setHeader("Access-Control-Expose-Headers", "X-Zcode-First-Line");
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    // The async iterator rejects when the client aborts mid-body — a truncated
    // POST must degrade to "invalid body", not reject into the event loop.
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > MAX_BODY_BYTES) return null;
      chunks.push(chunk as Buffer);
    }
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** realpath spelling of p; a vanished path falls back to raw equality. */
function canonicalPath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

/**
 * Canonical spellings of the configured remote.projectRoots (config file >
 * env, LIVE read per call — same convention as remoteEnabledLive). These
 * widen the session-create whitelist beyond the known-project list to any
 * subdirectory under a root, powering the mobile app's browse-and-create
 * flow. Empty when unconfigured: the known list alone stays the whitelist.
 */
function projectRootsRealpaths(): string[] {
  return remoteProjectRoots().map(canonicalPath);
}

/** Whether the canonical path c is at or under one of the canonical roots. */
function underAnyRoot(c: string, roots: string[]): boolean {
  return roots.some((r) => c === r || c.startsWith(r + path.sep));
}

/**
 * Whether a freshly-picked directory may host a NEW session: an existing
 * directory that is not the filesystem root. Deliberately NARROWER than
 * the known-list's isSelectableWorkspace exclusions — those temp/config-home
 * rules guard AUTO-discovered historical cwds, while the paths reaching here
 * sit under a root the user configured explicitly and are taken at face
 * value.
 */
function isStartableDir(p: string): boolean {
  if (canonicalPath(p) === path.sep) return false;
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** Minimal closed MIME set for the web client's build output (spec §5). */
const STATIC_MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
};

/**
 * Resolve the webDir to a canonical serving root, or null (one warning) when
 * it is missing/unreadable — the hub keeps serving its API either way.
 */
function resolveWebRoot(webDir: string): string | null {
  try {
    const real = realpathSync(webDir);
    if (!statSync(real).isDirectory()) throw new Error("not a directory");
    return real;
  } catch (e) {
    warn(
      `hub: webDir ${webDir} unusable (${e instanceof Error ? e.message : String(e)}) — ` +
        "static hosting disabled, API unaffected",
    );
    return null;
  }
}

/**
 * Serve one GET/HEAD path from the static root. Returns false (nothing
 * written) for anything that is not a real file inside the root — the
 * caller's terminal 404 then applies. Traversal defenses are layered: the
 * URL parser neutralizes literal dot segments, decode + normalize + prefix
 * check catches the encoded `%2e%2e%2f` spellings, and a realpath re-check
 * pins the FINAL target inside the root so symlinked files cannot escape.
 */
async function serveStatic(
  root: string,
  pathname: string,
  method: string,
  res: ServerResponse,
): Promise<boolean> {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return false; // malformed percent-encoding
  }
  if (decoded.includes("\0")) return false;
  if (decoded === "/") decoded = "/index.html";
  const target = path.normalize(path.join(root, `.${decoded}`));
  if (target !== root && !target.startsWith(root + path.sep)) return false;
  let real: string;
  try {
    real = realpathSync(target);
  } catch {
    return false;
  }
  if (real !== root && !real.startsWith(root + path.sep)) return false;
  let body: Buffer;
  try {
    const st = await stat(real);
    if (!st.isFile()) return false;
    body = await readFile(real);
  } catch {
    return false; // vanished, or a stat race mid-build
  }
  const cacheControl = real.startsWith(root + path.sep + "assets" + path.sep)
    ? "public, max-age=31536000, immutable"
    : "no-cache";
  res.writeHead(200, {
    "Content-Type": STATIC_MIME[path.extname(real).toLowerCase()] ?? "application/octet-stream",
    "Content-Length": body.length,
    "Cache-Control": cacheControl,
    "X-Content-Type-Options": "nosniff",
  });
  res.end(method === "HEAD" ? undefined : body);
  return true;
}

function validSessions(raw: unknown): SessionSummary[] | null {
  if (!Array.isArray(raw)) return null;
  const out: SessionSummary[] = [];
  for (const s of raw) {
    const rec = s as {
      sessionId?: unknown;
      title?: unknown;
      updatedAt?: unknown;
      status?: unknown;
    };
    if (typeof rec?.sessionId !== "string") return null;
    out.push({
      sessionId: rec.sessionId,
      ...(typeof rec.title === "string" ? { title: rec.title } : {}),
      updatedAt: typeof rec.updatedAt === "number" ? rec.updatedAt : Date.now(),
      // Unknown values drop the field entirely (older bridges send none).
      ...(rec.status === "running" || rec.status === "idle" ? { status: rec.status } : {}),
    });
  }
  return out;
}

/** How long POST /api/instances waits for the spawned bridge to register. */
const SERVE_REGISTER_TIMEOUT_MS = 10_000;
const SERVE_REGISTER_POLL_MS = 300;
/**
 * A relay bridge (ADR-0040) registers only once its upstream agent answered
 * `initialize` — that handshake IS its readiness, a registered relay serves
 * at once — and a cold agent can take most of ENGINE_HANDSHAKE_TIMEOUT_MS to
 * answer (first-run setup, a language-server-based agent). Under the budgets
 * below the deadline fell first and the headless rescue spawned a SECOND
 * relay for the same workspace: a failed request, and a duplicate agent
 * process until its idle exit.
 */
const RELAY_REGISTER_TIMEOUT_MS = ENGINE_HANDSHAKE_TIMEOUT_MS + 10_000;
/**
 * A freshly started hub ignores newer-bridge stale votes for this long —
 * the loop breaker for a restart that re-spawned a hub of the same age
 * (the vote would otherwise fire again immediately; at most one restart
 * per cooldown window).
 */
const STALE_VOTE_COOLDOWN_MS = 60_000;

/** Register-origin parser: only "serve" is special; anything else is "editor". */
function parseOrigin(raw: unknown): "editor" | "serve" {
  return raw === "serve" ? "serve" : "editor";
}

/**
 * The TUI-in-a-terminal incubation budget (ADR-0016): a visible terminal
 * adds a GUI round-trip (Terminal app launch, TUI boot, its bridge child)
 * ahead of the hub registration. Terminals normally register in a couple of
 * seconds; a cold GUI start still fits inside 10s.
 */
const TUI_REGISTER_TIMEOUT_MS = 10_000;
/**
 * Budget for fallback attempts AFTER the first terminal preference (next
 * preference, headless rescue): half the first budget. A terminal that has
 * already failed once is a fallback — making the user wait the full budget
 * again per preference turned a broken first choice into a 3×20s stall.
 */
const TUI_RETRY_BUDGET_MS = TUI_REGISTER_TIMEOUT_MS / 2;
/** `open -a <terminal>` must answer fast or the incubation falls back. */
const TERMINAL_OPEN_TIMEOUT_MS = 3_000;
/**
 * The osascript path (Ghostty AppleScript) needs more room: on a locked
 * screen with display sleep, the AppleEvent round-trip to the app can take
 * well over 3s while still succeeding — killing it there produced a spurious
 * timeout (and a duplicate tab once the app processed the event anyway).
 */
const TERMINAL_SCRIPT_TIMEOUT_MS = 10_000;

/** Single-quote for sh: ' → '\'' . */
function shQuote(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

/** How the hub hands the .command script to a terminal (ADR-0016). */
export type TerminalLaunch =
  /** ZCODE_ACP_HUB_TERMINAL_COMMAND: a shell command; `{script}` (if present)
   * is replaced by the quoted script path, else the path is appended. */
  | { kind: "shell"; command: string }
  /** `.command`-executing apps (Terminal, iTerm): `open -a <app> <script>`. */
  | { kind: "openApp"; app: string }
  /** Terminals driven by their own CLI: `open -na <app> --args <args> <sh>
   * <script>` — args come first, the script program is appended. */
  | { kind: "openAppArgs"; app: string; args: string[] }
  /** Ghostty: `-e` trips its "Allow Ghostty to Execute" security prompt on
   * EVERY launch (GHSA-q9fg-cpmh-c78x — upstream refuses a disable switch),
   * so the hub drives its AppleScript dictionary instead (Ghostty ≥1.3.0):
   * a `new tab` in the front window reuses an existing window, and
   * `initial input` types the script into the default shell without the
   * prompt. Only a one-time macOS Automation (TCC) grant for the hub is
   * required. */
  | { kind: "ghosttyScript"; app: string }
  /** Warp: refuses `.command` files and its CLI is agent-only, but its URI
   * scheme EXECUTES a script handed to action/new_tab's path param
   * (app/src/uri/mod.rs → open_file; verified on 0.2026.09.02): the hub opens
   * `<scheme>://action/new_tab?path=<script>` and Warp runs it as a new tab
   * in its default mode. Preview uses the warppreview:// scheme. */
  | { kind: "warpUri"; app: string; scheme: string };

/**
 * Built-in launch recipes for well-known macOS terminals (ADR-0016 §5). Each
 * mechanism is the app's documented, verified way to run a command in a fresh
 * window: Terminal and iTerm execute `.command` files handed over via open;
 * WezTerm's `start --` runs an alternative program (wezterm.org/cli/start.html);
 * kitty takes the program as normal positional arguments
 * (sw.kovidgoyal.net/kitty/invocation); Alacritty supports the common `-e`
 * flag; Ghostty rides its AppleScript dictionary (see ghosttyScript above —
 * its `-e` is unusable for programmatic launches); Warp rides its new_tab
 * URI action (see warpUri above).
 * The script does its own `cd`, so no per-app cwd flags. Hyper is absent — no
 * programmatic command execution at all (vercel/hyper#3677).
 */
const TERMINAL_APP_LAUNCHERS: Record<string, TerminalLaunch> = {
  terminal: { kind: "openApp", app: "Terminal" },
  apple_terminal: { kind: "openApp", app: "Terminal" },
  iterm: { kind: "openApp", app: "iTerm" },
  iterm2: { kind: "openApp", app: "iTerm" },
  wezterm: { kind: "openAppArgs", app: "WezTerm", args: ["start", "--"] },
  kitty: { kind: "openAppArgs", app: "kitty", args: [] },
  alacritty: { kind: "openAppArgs", app: "Alacritty", args: ["-e"] },
  ghostty: { kind: "ghosttyScript", app: "Ghostty" },
  warp: { kind: "warpUri", app: "Warp", scheme: "warp" },
  "warp-preview": { kind: "warpUri", app: "Warp Preview", scheme: "warppreview" },
  warp_preview: { kind: "warpUri", app: "Warp Preview", scheme: "warppreview" },
};

/**
 * Pick how to open the TUI script. Preferences arrive pre-merged from
 * `remoteTerminalPrefs` (config file first, env fallback — see config.ts);
 * only the app-name normalization lives here. Priority: the explicit command
 * template (the universal escape hatch) → a built-in launcher by app name
 * (aliases are case- and `.app`-suffix-insensitive) → plain Terminal.app
 * (macOS has no default-terminal setting to detect). Any other unmatched
 * name passes through to `open -a` unchanged.
 */
export function resolveTerminalLaunch(
  env: NodeJS.ProcessEnv,
  prefs: TerminalPrefs = remoteTerminalPrefs(env),
): {
  launch: TerminalLaunch;
  warning?: string;
} {
  const launches = resolveTerminalLaunches(prefs);
  return { launch: launches[0] ?? { kind: "openApp", app: "Terminal" } };
}

/**
 * The ORDERED terminal preference list (ADR-0016 amendment): the hub walks
 * it when a window fails — a launch that errors moves down the list at
 * once, a window that never registers moves down at its registration
 * timeout — and only the exhaustion of every entry falls back to headless.
 * Resolution per entry mirrors resolveTerminalLaunch: the explicit command
 * template (the universal escape hatch) replaces the whole list; otherwise
 * a built-in launcher by normalized app name, else `open -a` passthrough.
 * Disabled prefs resolve to [] (no visible-terminal attempts at all).
 */
export function resolveTerminalLaunches(prefs: TerminalPrefs): TerminalLaunch[] {
  if (prefs.enabled === false) return [];
  if (prefs.command) return [{ kind: "shell", command: prefs.command }];
  const names = prefs.terminals?.length ? prefs.terminals : prefs.app ? [prefs.app] : ["Terminal"];
  return names.map((raw) => {
    const name = raw
      .toLowerCase()
      .replace(/\.app$/, "")
      .replace(/\s+/g, "-");
    return TERMINAL_APP_LAUNCHERS[name] ?? { kind: "openApp", app: raw };
  });
}

/**
 * Non-ZCODE_ACP_* env vars the incubation script re-exports into the
 * terminal's fresh shell. `DSH_TUI_AUTOPROMPT` is bridge-injected (the
 * boot-resume banner handshake); `DSH_TUI_STATS` is USER-set — martty's
 * stats-view plugin reads it at process start to filter the composer dock
 * (e.g. `DSH_TUI_STATS=tokens,context`). The terminal shell inherits
 * launchd's environment, NOT the hub's or the user's interactive shell, so
 * without this export a hub-incubated TUI window never sees the user's
 * dock config and the dock renders every segment (statsSegments() reads
 * undefined as "no filtering").
 */
const MARTTY_PASSTHROUGH_ENV = ["DSH_TUI_AUTOPROMPT", "DSH_TUI_STATS"] as const;

/**
 * The .command script body. The incubation env MUST be embedded as exports:
 * the script runs in a fresh shell spawned by the terminal app, which
 * inherits launchd's environment — NOT the hub's — so without them the TUI
 * would boot as a plain local session and never register back (the
 * incubation would stall into its timeout). Everything ZCODE_ACP_* travels,
 * plus the MARTTY_PASSTHROUGH_ENV allowlist; values are single-quoted.
 */
export function terminalTuiScript(cwd: string, env: NodeJS.ProcessEnv): string {
  const exports = Object.keys(env)
    .filter(
      (k) =>
        k.startsWith("ZCODE_ACP_") || (MARTTY_PASSTHROUGH_ENV as readonly string[]).includes(k),
    )
    .map((k) => `export ${k}=${shQuote(String(env[k]))}`);
  // The CLI entry of the dist under a real interpreter — never the compiled
  // executable's own path, which the script would outlive: a newer build
  // sweeps it, and the entry picks the runtime (the executable included) by
  // itself. Tokens are quoted individually because the interpreter may carry
  // flags.
  const launch = diskCliLaunch();
  const execLine = [launch.command, ...launch.args].map(shQuote).join(" ");
  return [
    "#!/bin/sh",
    `# Hub-incubated TUI session (ADR-0016): closing this window ends the bridge.`,
    `cd ${shQuote(cwd)} || exit 1`,
    ...exports,
    ...(launch.env?.BUN_BE_BUN ? ["export BUN_BE_BUN=1"] : []),
    // OSC 0 names the tab after the conversation — without it terminals show
    // the running process ("node"). printf reads the \033/\007 escapes from
    // the format string; %s keeps the value itself shell-safe. martty never
    // sets a terminal title, so this survives until the window closes.
    ...(env.ZCODE_ACP_TAB_TITLE !== undefined
      ? [`printf '\\033]0;%s\\007' "$ZCODE_ACP_TAB_TITLE"`]
      : []),
    // $$ survives exec as the cli's pid — and as the terminal's foreground
    // process-group leader it names the whole TUI tree (cli → martty → bridge).
    // Remote session-close SIGTERMs this GROUP to tear the window's CLI down
    // (see session-close-endpoint.ts); a bare pid would orphan the Rust host.
    `export ZCODE_ACP_TUI_CLI_PID=$$`,
    `exec ${execLine}`,
    "",
  ].join("\n");
}

/** Stale TUI scripts older than this are swept on the next incubation. */
const TUI_SCRIPT_MAX_AGE_MS = 60 * 60 * 1000;

/**
 * Write the throwaway .command script for a terminal TUI incubation.
 *
 * Preferred location: `<workspace>/.zcode/tmp/tui-XXXX.command`. Terminal apps
 * bind the new tab's project root to the script's PARENT directory (Warp's
 * open_file opens a session in the file's dir before executing it), so a
 * tmpdir script leaves the tab bound to a throwaway directory — the in-script
 * `cd` only moves the shell cwd and never re-binds the terminal project, which
 * blinds diff/git panels. Any failure writing there (read-only workspace,
 * permissions, …) falls back to the historical mkdtemp(tmpdir()) path.
 */
/** Escape a string for an AppleScript double-quoted literal (\\ and "). */
function appleScriptString(s: string): string {
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/**
 * The AppleScript source that opens the TUI script as a NEW TAB in Ghostty's
 * front window (a new window only when none exists). See the ghosttyScript
 * launcher: surface configuration `initial working directory` starts the tab's
 * shell IN the project (a bare new tab inherits Ghostty's default cwd — the
 * in-script `cd` only moves the child `sh`, so the terminal itself — prompt,
 * OSC 7, later tabs' inherited cwd — would sit at `~`), and `initial input`
 * then types "/bin/sh <script>; exit" into it — prompt-free, unlike `-e`
 * ("Allow Ghostty to Execute" gate), and auto-closing: a `command` surface
 * force-enables wait-after-command ONE-WAY (libghostty embedded.zig; ghostty
 * discussion #13167), so after the CLI tree exits the tab would sit on "Press
 * any key to close" forever and windows would pile up. `; exit` mirrors
 * Ghostty's own open-a-script path (AppDelegate): the shell exits with the
 * tree and the surface then closes itself.
 */
export function ghosttyTabAppleScript(app: string, scriptPath: string, cwd: string): string {
  // Typed into the tab's default shell: single-quoted for the shell, then
  // escaped for the AppleScript literal.
  const typedInput = `/bin/sh ${shQuote(scriptPath)}; exit`;
  return [
    `tell application ${appleScriptString(app)}`,
    // activate requires live GUI-session focus — while the screen is LOCKED it
    // fails ("permission violation" -10004) and aborts the whole tell block,
    // so the tab never opens (remote create/resume died on every locked
    // screen). Best-effort: new tab itself needs no activation.
    "try",
    "activate",
    "end try",
    "if (count of windows) = 0 then",
    "set tgt to new window",
    "else",
    "set tgt to front window",
    "end if",
    "set cfg to new surface configuration",
    `set initial working directory of cfg to ${appleScriptString(cwd)}`,
    `set initial input of cfg to ${appleScriptString(typedInput)} & linefeed`,
    "new tab in tgt with configuration cfg",
    "end tell",
  ].join("\n");
}

export function writeTuiScript(workspace: string, env: NodeJS.ProcessEnv): string {
  const contents = terminalTuiScript(workspace, env);
  const dir = path.join(workspace, ".zcode", "tmp");
  try {
    mkdirSync(dir, { recursive: true });
    // Best-effort sweep of stale scripts (>1h old): an unlinked-but-running
    // script keeps executing on unix, and a fresh one may back a live
    // incubation, so only clearly-stale files go.
    const cutoff = Date.now() - TUI_SCRIPT_MAX_AGE_MS;
    for (const entry of readdirSync(dir)) {
      if (!entry.startsWith("tui-") || !entry.endsWith(".command")) continue;
      const stale = path.join(dir, entry);
      try {
        if (statSync(stale).mtimeMs < cutoff) unlinkSync(stale);
      } catch {
        // best-effort — a racing removal must not abort the incubation
      }
    }
    const script = path.join(dir, `tui-${randomUUID().slice(0, 8)}.command`);
    writeFileSync(script, contents, { mode: 0o700 });
    chmodSync(script, 0o700);
    return script;
  } catch (e) {
    warn(
      `hub: cannot place the TUI script in ${dir} (${e instanceof Error ? e.message : String(e)}) — using the system tmpdir`,
    );
  }
  const fallback = path.join(mkdtempSync(path.join(tmpdir(), "zcode-acp-term-")), "tui.command");
  writeFileSync(fallback, contents, { mode: 0o700 });
  chmodSync(fallback, 0o700);
  return fallback;
}

/**
 * Spawn session-create as a VISIBLE interactive TUI (ADR-0016): write a
 * throwaway .command script (`cd <project> && exec node cli.js`) and hand it
 * to ONE resolved terminal launch — the user gets a real terminal window
 * running the local CLI instead of an invisible daemon. The TUI's bridge
 * child inherits the remote ENV, so the incubation registers exactly like a
 * serve bridge; closing the window ends the bridge (its lifetime follows
 * the terminal, the ADR-0001 anchor). Returns null when the launch fails —
 * platform without GUI support or the open erroring (pre-1.3 Ghostty,
 * denied Automation permission) — and the CALLER walks down the terminal
 * preference list, falling back to the detached serve spawn only after the
 * list is exhausted.
 */
async function spawnTerminalTui(opts: {
  cwd: string;
  env: NodeJS.ProcessEnv;
  launch: TerminalLaunch;
}): Promise<ChildProcess | null> {
  if (process.platform !== "darwin") return null;
  const script = writeTuiScript(opts.cwd, opts.env);
  const { launch } = opts;
  let argv: string[];
  if (launch.kind === "shell") {
    const rendered = launch.command.includes("{script}")
      ? launch.command.replace("{script}", shQuote(script))
      : `${launch.command} ${shQuote(script)}`;
    argv = ["/bin/sh", "-c", rendered];
  } else if (launch.kind === "openApp") {
    argv = ["open", "-a", launch.app, script];
  } else if (launch.kind === "ghosttyScript") {
    // osascript talks to the running app — a non-zero exit (pre-1.3 Ghostty,
    // denied Automation permission) falls through to the headless bridge.
    argv = ["osascript", "-e", ghosttyTabAppleScript(launch.app, script, opts.cwd)];
  } else if (launch.kind === "warpUri") {
    // new_tab = Warp's default open mode (like Cmd+T: a tab in the focused
    // window; Warp opens a window first if none exists).
    argv = [
      "open",
      "-a",
      launch.app,
      `${launch.scheme}://action/new_tab?path=${encodeURIComponent(script)}`,
    ];
  } else {
    argv = ["open", "-na", launch.app, "--args", ...launch.args, "/bin/sh", script];
  }
  // Async spawn — spawnSync would freeze the hub's event loop (WS proxying,
  // heartbeats for every live bridge) for up to the full timeout while a GUI
  // app cold-starts.
  const openTimeoutMs =
    launch.kind === "ghosttyScript" ? TERMINAL_SCRIPT_TIMEOUT_MS : TERMINAL_OPEN_TIMEOUT_MS;
  const errChunks: Buffer[] = [];
  const opened = await new Promise<{ error?: Error; timedOut?: boolean; code?: number | null }>(
    (resolve) => {
      const child = spawn(argv[0]!, argv.slice(1), { stdio: ["ignore", "ignore", "pipe"] });
      child.stderr?.on("data", (c: Buffer) => errChunks.push(c));
      const timer = setTimeout(() => {
        child.kill();
        resolve({ timedOut: true });
      }, openTimeoutMs);
      child.once("error", (e: Error) => {
        clearTimeout(timer);
        resolve({ error: e });
      });
      child.once("exit", (code: number | null) => {
        clearTimeout(timer);
        resolve({ code });
      });
    },
  );
  if (opened.error || opened.timedOut || opened.code !== 0) {
    const detail = opened.timedOut
      ? `timed out after ${openTimeoutMs}ms`
      : (opened.error?.message ?? Buffer.concat(errChunks).toString("utf8").trim()) ||
        `exit ${opened.code ?? "?"}`;
    warn(`hub: no terminal window for ${opts.cwd} (${detail}) — falling back to a headless bridge`);
    return null;
  }
  log(`hub: opened a Terminal TUI for ${opts.cwd}`);
  // `open` has already exited; incubation only needs a child that reads as
  // alive until the bridge registers. A window that dies early surfaces as
  // the register timeout — the terminal window itself shows the reason.
  const fake = new EventEmitter() as ChildProcess & {
    pid: number;
    exitCode: number | null;
    signalCode: string | null;
  };
  fake.pid = -1;
  fake.exitCode = null;
  fake.signalCode = null;
  return fake as unknown as ChildProcess;
}

/**
 * Default bridge spawner for the remote session-create endpoints: a visible
 * terminal TUI for session-create (ADR-0016, macOS + not gated off), a
 * detached headless serve bridge otherwise (the ADR-0014 original — also the
 * fallback whenever the terminal window can't be opened).
 */
/**
 * One spawn attempt. "tui" = one resolved terminal launch (returns null when
 * the launch fails — the caller walks the preference list); "serve" = the
 * detached headless bridge (the documented no-GUI fallback, ADR-0014).
 */
async function defaultSpawnServe(opts: {
  cwd: string;
  env: NodeJS.ProcessEnv;
  kind: "tui" | "serve";
  launch?: TerminalLaunch;
  backendKind?: string;
}): Promise<ChildProcess | null> {
  if (opts.kind === "tui") {
    if (!opts.launch) return null;
    return spawnTerminalTui(opts as typeof opts & { launch: TerminalLaunch });
  }
  // The hub's own dist/cli.js (or the compiled executable built from it —
  // packageLaunch decides). A non-ZCode engine rides the argv (ADR-0040); the
  // default engine's spawn line is unchanged.
  const cliJs = packageFile("dist/cli.js", fileURLToPath(new URL("../cli.js", import.meta.url)));
  const engineArgs =
    opts.backendKind && opts.backendKind !== ZCODE_KIND ? ["--backend", opts.backendKind] : [];
  const launch = packageLaunch(cliJs, "serve", ...engineArgs);
  const child = spawn(launch.command, launch.args, {
    cwd: opts.cwd,
    detached: true,
    stdio: ["ignore", "ignore", "pipe"],
    env: { ...opts.env, ...launch.env },
  });
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (d: string) => {
    for (const line of d.split("\n")) {
      if (!line.trim()) continue;
      // The backend-stderr dump (`backend: stderr| …`) is already persisted by
      // the bridge's own warn() → diary; re-emitting it here would land every
      // line TWICE in the same daily diary file (both processes append to
      // ~/.zcode/cli/log/zcode-acp-<date>.log). Ordinary bridge warn lines
      // keep the re-emit — that doubling predates this filter.
      if (line.includes("backend: stderr|")) continue;
      warn(`serve-bridge[${opts.cwd}]: ${line}`);
    }
  });
  child.once("error", (e) => warn(`serve-bridge[${opts.cwd}] spawn failed: ${e.message}`));
  child.unref();
  return child;
}

/**
 * Cached quota for GET /api/quota. Quota is account-level — it belongs to the
 * machine's configured credentials, not to any bridge instance — so the hub
 * queries it directly (ADR-0005) instead of proxying an ACP round-trip. The
 * TTL + single in-flight slot keep polling clients from hammering the
 * upstream usage APIs.
 */
const QUOTA_TTL_MS = 30_000;
let quotaCache: { result: UsageStatsResult; at: number } | null = null;
let quotaInflight: Promise<UsageStatsResult> | null = null;

function getQuota(): Promise<UsageStatsResult> {
  if (quotaCache && Date.now() - quotaCache.at < QUOTA_TTL_MS)
    return Promise.resolve(quotaCache.result);
  if (!quotaInflight) {
    quotaInflight = accountUsageStats()
      .then((result) => {
        quotaCache = { result, at: Date.now() };
        return result;
      })
      .finally(() => {
        quotaInflight = null;
      });
  }
  return quotaInflight;
}

/** Reset the quota cache (test helper). */
export function resetQuotaCacheForTest(): void {
  quotaCache = null;
  quotaInflight = null;
}

/**
 * Cached dock string for GET /api/quota/dock (ADR-0021) — the compact one-line
 * quota format consumed by the Martty TUI refresher. Shorter TTL than
 * /api/quota (15s): the dock is resident UI, freshness beats upstream load.
 * `formatted: null` (no data) is cached too, so a credentials-less machine
 * does not hammer the API on every 60s refresh.
 */
const DOCK_TTL_MS = 15_000;
let dockCache: { formatted: string | null; at: number } | null = null;

function getQuotaDock(): Promise<{ formatted: string | null; fetchedAt: number }> {
  if (dockCache && Date.now() - dockCache.at < DOCK_TTL_MS) {
    return Promise.resolve({ formatted: dockCache.formatted, fetchedAt: dockCache.at });
  }
  return Promise.all([
    queryQuota().then(formatQuotaDock),
    queryGoUsage()
      .then(formatGoDockSegment)
      .catch(() => null),
    queryOcUsage()
      .then(formatOcDockSegment)
      .catch(() => null),
    // The Antigravity read waits for its own CLI (≤8s) once per TTL — the
    // same cost the /api/quota route already accepts for its section.
    antigravityUsageStats()
      .then(formatAgyDockSegment)
      .catch(() => null),
  ]).then(([glm, go, oc, agy]) => {
    dockCache = { formatted: composeQuotaDock(glm, go, oc, agy), at: Date.now() };
    return { formatted: dockCache.formatted, fetchedAt: dockCache.at };
  });
}

/** Reset the dock cache (test helper). */
export function resetDockCacheForTest(): void {
  dockCache = null;
}

/**
 * TCP-probe a bridge's loopback endpoint. Loopback refusals are instant, so
 * the timeout only guards pathological cases; a bare connect+destroy is
 * harmless to the bridge's HTTP server.
 */
function portOpen(port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    const done = (ok: boolean): void => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
    socket.connect(port, "127.0.0.1");
  });
}

/** Body cap for a bridge's GET /sessions answer (session lists are small). */
const MAX_SESSION_LIST_BYTES = 4 * 1024 * 1024;
/**
 * A cold bridge must spawn its backend before the store answers, so the
 * budget covers an incubation plus one session/list round-trip (the bridge
 * gives its own query 15s).
 */
const SESSION_LIST_TIMEOUT_MS = 12_000;
/** Relay history can consume the whole collection deadline before writing its reply. */
const RELAY_SESSION_LIST_TIMEOUT_MS = UPSTREAM_CALL_TIMEOUT_MS + 2_000;
/** Best-effort budget for the resume tab-title lookup — the window must
 *  never wait on a slow bridge (the 12s list budget is for listings, not
 *  for cosmetics). */
const TITLE_LOOKUP_BUDGET_MS = 2_000;

/**
 * Tab-title sanitizer: the value is printf'd into the terminal as an OSC
 * payload, so control characters (an ESC inside a model-generated summary
 * would inject terminal sequences) become spaces, whitespace collapses, and
 * the length caps at what a tab can usefully show. Empty/non-string →
 * undefined (the caller falls back to the project name).
 */
export function sanitizeTabTitle(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const clean = v
    .replace(/[\p{Cc}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
  return clean.length > 0 ? clean : undefined;
}

/** Resolve with undefined after `ms` — for best-effort lookups that must not
 *  stall their caller; the losing promise settles into the void (its own
 *  rejection is the caller's `.catch`, never unhandled). */
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  const timeout = new Promise<undefined>((resolve) => {
    setTimeout(() => resolve(undefined), ms).unref?.();
  });
  return Promise.race([p, timeout]);
}

/**
 * Fetch a bridge's GET /sessions payload (ADR-0015), forwarding the
 * pagination query ("?limit=..&before=.."). Resolves with the parsed JSON;
 * rejects on transport failure, a non-200 answer, truncation, or a non-JSON
 * body — the caller turns every rejection into a 502.
 */
function fetchBridgeSessions(
  port: number,
  query = "",
  timeoutMs = SESSION_LIST_TIMEOUT_MS,
): Promise<{ sessions?: unknown[]; nextCursor?: unknown }> {
  return new Promise((resolve, reject) => {
    const req = httpGet({ host: "127.0.0.1", port, path: `/sessions${query}` }, (up) => {
      if ((up.statusCode ?? 500) !== 200) {
        up.resume();
        reject(new Error(`bridge answered ${up.statusCode ?? "?"}`));
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      up.on("data", (c: Buffer) => {
        size += c.length;
        if (size > MAX_SESSION_LIST_BYTES) {
          up.destroy();
          reject(new Error("bridge session list too large"));
          return;
        }
        chunks.push(c);
      });
      up.on("end", () => {
        try {
          resolve(
            JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
              sessions?: unknown[];
              nextCursor?: unknown;
            },
          );
        } catch {
          reject(new Error("bridge returned an invalid session list"));
        }
      });
      up.on("error", () => reject(new Error("bridge session list failed")));
    });
    req.on("error", () => reject(new Error("bridge unreachable")));
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      reject(new Error("bridge session list timed out"));
    });
  });
}

/**
 * Per-close relay bound for instance shutdown retirement. Covers the bridge's
 * own worst-case close — the force-settle wait (~3s) plus one racedNotify cap
 * (5s) — WITH margin: a bound that merely EQUALS the worst case races the
 * boundary flush into the fallback (benign, but the full relay retires every
 * spelling). Anything past this is a wedged bridge, and shutdown must not
 * wait for it.
 */
const SHUTDOWN_CLOSE_TIMEOUT_MS = 10_000;

/**
 * Relay one retirement close to an instance the shutdown route is about to
 * kill: POST {force:true} to the bridge's /sessions/{sid}/close (the loopback
 * route the per-session close proxy uses). Resolves with EVERY id spelling
 * the bridge reported for the conversation, or null when the bridge did not
 * answer 200 (unreachable, refused a running turn, timed out) — the caller
 * then falls back to stamping the advertised spelling alone. Never rejects:
 * shutdown proceeds to the kill whatever the dying bridge says.
 */
function relayShutdownClose(port: number, sid: string): Promise<string[] | null> {
  const body = Buffer.from(JSON.stringify({ force: true }));
  return new Promise((resolve) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path: `/sessions/${sid}/close`,
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": String(body.length),
        },
      },
      (up) => {
        const chunks: Buffer[] = [];
        up.on("data", (chunk: Buffer) => chunks.push(chunk));
        up.on("error", () => resolve(null));
        up.on("end", () => {
          if (up.statusCode !== 200) {
            resolve(null);
            return;
          }
          let spellings = [sid];
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
              sessionIds?: unknown;
            };
            if (Array.isArray(parsed.sessionIds)) {
              const extra = parsed.sessionIds.filter(
                (s): s is string => typeof s === "string" && s.length > 0 && s !== sid,
              );
              if (extra.length > 0) spellings = [sid, ...extra];
            }
          } catch {
            // non-JSON body — the requested sid alone (older bridges)
          }
          resolve(spellings);
        });
      },
    );
    req.setTimeout(SHUTDOWN_CLOSE_TIMEOUT_MS, () => req.destroy()); // 'error' resolves null
    req.on("error", () => resolve(null));
    req.end(body);
  });
}

/**
 * Per-id relay bound for the project hard-delete loop: the bridge's purge
 * path runs deletionPreview + deletionExecute against its backend (30s each),
 * so the relay must outlive both with margin.
 */
const SESSION_PURGE_TIMEOUT_MS = 90_000;

/**
 * Relay one `{"purge": true}` session delete to a serve bridge's loopback
 * route (the same handler POST /api/instances/{id}/sessions/{sid}/delete
 * proxies to). Resolves `{purged, reason?}` from the bridge's answer, or
 * null when the bridge did not answer a decision (unreachable / invalid
 * body) — the caller reports that as a skip, never a failure of the whole
 * project delete. Never rejects.
 */
export function relaySessionPurge(
  port: number,
  sid: string,
): Promise<{ purged: boolean; reason?: string } | null> {
  const body = Buffer.from(JSON.stringify({ purge: true }));
  return new Promise((resolve) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path: `/sessions/${sid}/delete`,
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": String(body.length),
        },
      },
      (up) => {
        const chunks: Buffer[] = [];
        up.on("data", (chunk: Buffer) => chunks.push(chunk));
        up.on("error", () => resolve(null));
        up.on("end", () => {
          let parsed: { purged?: unknown; reason?: unknown } | null = null;
          try {
            parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
              purged?: unknown;
              reason?: unknown;
            };
          } catch {
            parsed = null;
          }
          if (parsed && typeof parsed.purged === "boolean") {
            resolve({
              purged: parsed.purged,
              ...(typeof parsed.reason === "string" ? { reason: parsed.reason } : {}),
            });
            return;
          }
          // 409s carry a text/plain reason; anything unparseable is "no decision".
          const text = Buffer.concat(chunks).toString("utf8").slice(0, 200);
          resolve({
            purged: false,
            reason: `bridge answered ${up.statusCode ?? "?"}${text ? `: ${text}` : ""}`,
          });
        });
      },
    );
    req.setTimeout(SESSION_PURGE_TIMEOUT_MS, () => req.destroy()); // 'error' resolves null
    req.on("error", () => resolve(null));
    req.end(body);
  });
}

/**
 * How long the sweep waits for one relayed chunk. The bridge answers a
 * session the store still lists from one indexed query, but a chunk of
 * no-longer-listed roots may still run upstream's artifact reference scan
 * when one of them holds artifact files (synchronous — tens of seconds per
 * scan on a multi-GB store), so the wait is minutes, not seconds: the sweep
 * is an explicit maintenance action, not a page load.
 */
const ORPHAN_INSPECT_TIMEOUT_MS = 300_000;

/**
 * Rows per relayed chunk — upstream's per-call preview cap, so one chunk is
 * exactly one backend batch (the reference scan runs once per batch).
 */
const ORPHAN_RELAY_CHUNK = 100;

/**
 * Relay the maintenance sweep's read-only liveness probe to one serve
 * bridge's loopback route. Resolves the bridge's verdict list, or null when
 * it did not answer a decision (unreachable / bad body) — the caller reports
 * that chunk as skipped rather than inventing verdicts. Never rejects.
 */
function relayOrphanInspection(
  port: number,
  items: Array<{ sessionId: string; workspacePath: string }>,
): Promise<Array<{ sessionId: string; verdict: string; reason?: string }> | null> {
  const body = Buffer.from(JSON.stringify({ items }));
  return new Promise((resolve) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path: "/sessions/orphan-archives",
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": String(body.length),
        },
      },
      (up) => {
        const chunks: Buffer[] = [];
        up.on("data", (chunk: Buffer) => chunks.push(chunk));
        up.on("error", () => resolve(null));
        up.on("end", () => {
          if (up.statusCode !== 200) {
            resolve(null);
            return;
          }
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
              results?: unknown;
            };
            const results = parsed?.results;
            if (!Array.isArray(results)) {
              resolve(null);
              return;
            }
            const out: Array<{ sessionId: string; verdict: string; reason?: string }> = [];
            for (const entry of results) {
              const sessionId = (entry as { sessionId?: unknown } | null)?.sessionId;
              const verdict = (entry as { verdict?: unknown } | null)?.verdict;
              if (typeof sessionId !== "string" || typeof verdict !== "string") {
                resolve(null);
                return;
              }
              const reason = (entry as { reason?: unknown } | null)?.reason;
              out.push({
                sessionId,
                verdict,
                ...(typeof reason === "string" && reason ? { reason } : {}),
              });
            }
            resolve(out);
          } catch {
            resolve(null);
          }
        });
      },
    );
    req.setTimeout(ORPHAN_INSPECT_TIMEOUT_MS, () => req.destroy()); // 'error' resolves null
    req.on("error", () => resolve(null));
    req.end(body);
  });
}

/**
 * Where /api/upgrade looks for on-disk code: root package.json + dist/.
 */
function defaultCodePaths(): { packageJson: string; distDir: string } {
  // dist/remote/hub-server.js → ../../package.json and dist/ (src/ in dev
  // has no .js files, so the mtime signal simply stays silent there). A
  // compiled executable reads the package it was built from.
  return {
    packageJson: packageFile(
      "package.json",
      fileURLToPath(new URL("../../package.json", import.meta.url)),
    ),
    distDir: packageFile("dist", fileURLToPath(new URL("../", import.meta.url))),
  };
}

/** Newest mtime among .js files under dir (recursive); null when none found. */
async function newestJsMtime(dir: string): Promise<number | null> {
  let newest: number | null = null;
  const walk = async (current: string): Promise<void> => {
    let entries: Dirent[];
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      return; // unreadable subtree — skip it, don't fail the check
    }
    for (const entry of entries) {
      const p = path.join(current, entry.name);
      if (entry.isDirectory()) await walk(p);
      else if (entry.isFile() && entry.name.endsWith(".js")) {
        try {
          // Floor to whole ms: APFS mtimes carry sub-ms fractions while
          // Date.now() truncates, and a same-ms write/start pair would
          // otherwise look "newer" than a hub started after it.
          const mtime = Math.floor((await stat(p)).mtimeMs);
          if (newest === null || mtime > newest) newest = mtime;
        } catch {
          /* raced deletion */
        }
      }
    }
  };
  await walk(dir);
  return newest;
}

/**
 * /api/upgrade staleness check: is the code on DISK newer than this running
 * process? The content fingerprint is checked FIRST — a hub that knows its
 * own fingerprint restarts onto any differently-fingerprinted disk build
 * (deterministic; version numbers can lie across a release-merge/rebuild
 * window and mtimes can be preserved or skewed). Legacy signals follow for
 * fingerprint-less processes: the on-disk package.json version beats the
 * version frozen into this process at start (a release upgrade), or any .js
 * under dist was written after process start (a rebuild, even without a
 * version bump). A respawned process re-reads the same disk, so every
 * condition self-negates: no restart loops.
 */
async function diskCodeIsNewer(
  paths: { packageJson: string; distDir: string },
  startedAt: number,
  runningFingerprint: string | null,
): Promise<{
  newer: boolean;
  reason: "fingerprint" | "version" | "mtime" | "up-to-date";
  diskVersion: string | null;
}> {
  if (runningFingerprint) {
    const diskFingerprint = readCodeFingerprint(paths.distDir);
    if (diskFingerprint && diskFingerprint !== runningFingerprint) {
      return { newer: true, reason: "fingerprint", diskVersion: null };
    }
  }
  let diskVersion: string | null = null;
  try {
    const pkg = JSON.parse(await readFile(paths.packageJson, "utf8")) as { version?: unknown };
    if (typeof pkg.version === "string") diskVersion = pkg.version;
  } catch {
    /* unreadable package.json — the mtime signal still applies */
  }
  if (diskVersion && compareVersions(diskVersion, AGENT_INFO.version) > 0) {
    return { newer: true, reason: "version", diskVersion };
  }
  const newest = await newestJsMtime(paths.distDir);
  if (newest !== null && newest > startedAt) {
    return { newer: true, reason: "mtime", diskVersion };
  }
  return { newer: false, reason: "up-to-date", diskVersion };
}

/**
 * clientInfo name the desktop client (the zcode-acp-remote Desktop Workbench)
 * sends at `initialize` — the Desktop Presence identity (amendment to
 * ADR-0016). The bridge-side twin of this identification is
 * `ClientRegistry.nameConnection` (broadcast.ts); the hub cannot reuse it
 * because bridges sit downstream of the hub's incubation decision.
 */
export const DESKTOP_CLIENT_NAME = "zcode-acp-remote-desktop";

/**
 * Desktop Presence wire peek (amendment to ADR-0016): the hub is a frame-level
 * proxy (ADR-0002) with no ACP layer of its own, so a hub client's identity is
 * visible only on the wire. The first client→bridge frame of an ACP connection
 * is always `initialize` (the SDK enforces it and rejects later duplicates), so
 * the connection's clientInfo name can be read straight off that frame.
 * Returns: the name ("" when the initialize carries no clientInfo — the mobile
 * App), `null` when the frame decodes and parses but is NOT an initialize
 * (none is coming — the bridge's SDK shuts such connections down), `undefined`
 * when the frame cannot be decoded or parsed (keep watching). Never throws.
 */
export function initializeClientName(data: RawData): string | null | undefined {
  let text: string;
  if (typeof data === "string") text = data;
  else if (Array.isArray(data)) text = Buffer.concat(data.map((c) => Buffer.from(c))).toString();
  else if (data instanceof ArrayBuffer) text = Buffer.from(data).toString();
  else if (ArrayBuffer.isView(data))
    text = Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString();
  else return undefined;
  let msg: unknown;
  try {
    msg = JSON.parse(text);
  } catch {
    return undefined;
  }
  // ACP v2 may wrap the initialize in a single-entry JSON-RPC batch.
  const first = Array.isArray(msg) ? msg[0] : msg;
  if (typeof first !== "object" || first === null) return undefined;
  const { method, params } = first as { method?: unknown; params?: unknown };
  if (method !== "initialize") return null;
  // ACP v2 spells it `info`; v1 `clientInfo`.
  const p = (params ?? {}) as { clientInfo?: { name?: unknown }; info?: { name?: unknown } };
  const name = p.info?.name ?? p.clientInfo?.name;
  return typeof name === "string" ? name : "";
}

/**
 * Desktop Presence request identity (amendment to ADR-0016): the desktop
 * client stamps every hub HTTP call with its clientInfo name. Connection
 * presence (`desktopPairs`) needs a proxied ACP connection to a bridge, so a
 * cold hub (instances: 0, nothing to connect to) would open a terminal for
 * the very FIRST session create — the request itself is the one presence
 * signal that always exists. Every authorized stamped call also refreshes the
 * recent-request presence (DESKTOP_PRESENCE_TTL_MS), which is what keeps an
 * idle desktop — no open tab, no proxied connection — visible to the hub.
 */
const DESKTOP_CLIENT_HEADER = "x-zcode-client";

function requestIsDesktopClient(req: IncomingMessage): boolean {
  const value = req.headers[DESKTOP_CLIENT_HEADER];
  if (typeof value === "string") return value === DESKTOP_CLIENT_NAME;
  return Array.isArray(value) && value.includes(DESKTOP_CLIENT_NAME);
}

/**
 * Why the hub considers the desktop app present for one incubation decision
 * (the diary line names it): a live proxied connection, the request's own
 * identity header, or a stamped call within the presence TTL. `null` = absent.
 *
 * `"engine"` is not a presence at all: a request for a non-ZCode engine
 * (ADR-0040) takes the same headless-with-reuse path unconditionally, because
 * no terminal surface hosts a relay — whatever the desktop app is doing.
 */
type DesktopPresence = "connection" | "request" | "recent" | "engine";

/**
 * Answer a workflow route for a non-ZCode engine's instance right here
 * (ADR-0040): that engine has no workflows and its bridge mounts none of the
 * family, and an old client polling the routes must read "nothing here",
 * never the bridge's 404. The list READS (GET) get their engine-scoped empty
 * shape; anything else in the family — one workflow, one run, a write in any
 * method — is honestly not found. False when the path is no workflow route or
 * the engine is the ZCode one: the proxy handles those.
 */
function answerWithoutWorkflows(
  res: ServerResponse,
  req: IncomingMessage,
  entry: { backendKind: string; workspace: string },
  settingsPath: string,
  query: string,
): boolean {
  const normalized = settingsPath.replace(/\/+$/u, "");
  if (!isRelayKind(entry.backendKind) || !isWorkflowSettingsPath(normalized)) return false;
  const lists: Record<string, Record<string, unknown>> = {
    // `dir` is a REQUIRED field of the real listing (upstream returns it even
    // when the directory does not exist — the GUI's file watcher relies on
    // it), so the empty answer names the directory that WOULD be scanned, by
    // the same scope rule the ZCode bridge's watcher uses.
    "/settings/workflows": {
      workflows: [],
      invalid: [],
      dir:
        new URLSearchParams(query).get("scope") === "global"
          ? path.join(homedir(), ".zcode", "workflows")
          : path.join(entry.workspace || homedir(), ".zcode", "workflows"),
    },
    "/settings/workflows/runs": { runs: [] },
    "/settings/workflow-runs": { runs: [] },
  };
  // Only a read may be a list: a write to a list's path is no list.
  const empty = req.method === "GET" ? lists[normalized] : undefined;
  res.writeHead(empty ? 200 : 404, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
  });
  res.end(
    JSON.stringify(
      empty ? { ok: true, ...empty } : { ok: false, error: "this engine has no workflows" },
    ),
  );
  return true;
}

/**
 * Start the hub. Resolves once listening; rejects on bind failure (including
 * EADDRINUSE when another hub already owns the port).
 */
export function startHub(options: HubOptions & { onIdleExit?: () => void }): Promise<HubHandle> {
  const {
    port,
    host,
    token,
    webDir,
    heartbeatTimeoutMs = HEARTBEAT_TIMEOUT_MS,
    probeGraceMs = PROBE_GRACE_MS,
    idleExitMs = IDLE_EXIT_MS,
    pingIntervalMs = PING_INTERVAL_MS,
    tuiRegisterTimeoutMs = TUI_REGISTER_TIMEOUT_MS,
    relayRegisterTimeoutMs = RELAY_REGISTER_TIMEOUT_MS,
    desktopPresenceTtlMs = DESKTOP_PRESENCE_TTL_MS,
    onIdleExit,
    onRestart,
    codePaths = defaultCodePaths(),
    projectsDbPath,
    stayAliveCheck = () => remoteEnabledLive(),
    execEnabled,
    terminalPingIntervalMs = TERMINAL_PING_INTERVAL_MS,
    spawnServe = defaultSpawnServe,
    terminalLaunches,
    staleVoteCooldownMs = STALE_VOTE_COOLDOWN_MS,
    probeEngine: probeEngineOption,
  } = options;

  /**
   * Remote Terminal relay (app ADR-0011): a dumb authenticated pipe between
   * remote clients and the desktop workbench's control connection. Created
   * early — the stay-alive wrapper below and the upgrade routes both need it.
   */
  const terminalRelay: TerminalRelay = createTerminalRelay({
    enabled: execEnabled ?? (() => remoteExecEnabledLive()),
    pingIntervalMs: terminalPingIntervalMs,
  });
  /** Idle-exit stay-alive: the user config OR a live workbench wiring. */
  const stayAlive = (): boolean => stayAliveCheck() || terminalRelay.controlAlive();

  /** Frozen at hub start — the anchor the /api/upgrade signals compare to. */
  const startedAt = Date.now();
  /**
   * Frozen at hub start — the CONTENT anchor both staleness checks compare
   * against (/api/upgrade vs disk, /api/register vs each bridge). Null when
   * this process runs from src or a pre-fingerprint build; callers then fall
   * back to version/mtime signals.
   */
  const hubFingerprint =
    options.hubFingerprint !== undefined ? options.hubFingerprint : readCodeFingerprint();

  /**
   * Canonical web-client root (realpath'd webDir) or null when static
   * hosting is off/unusable. Frozen at startup on purpose: the tree is a
   * build output; per-request re-resolution buys nothing and a mid-run
   * disappearance must serve 404s, not warnings.
   */
  const webRoot = webDir ? resolveWebRoot(webDir) : null;

  const instances = new Map<string, InstanceEntry>();
  /**
   * Remote-close tombstones (ADR-0006 follow-up): sessionId → closed-at. A
   * proxied close the bridge answered 200 lands here, so the HUB — not just
   * the bridge's next heartbeat — knows the session is closed. Two jobs:
   * the cached instance entry drops the sid immediately (the ≤10s heartbeat
   * window used to keep serving it to discovery clients), and an AUTO
   * resume (a client reconnect ladder re-incubating its own tab) is refused
   * with 409 instead of resurrecting what the user closed from another
   * surface. A user-intent resume always passes and clears the stone —
   * close retires, it never deletes, so manual re-launch stays open (the
   * same self-heal contract as the bridge's markSessionActive).
   *
   * Keys are engine-scoped (`sessionKey`, ADR-0040): a relay engine's session
   * and a ZCode session never share a stone, whatever their ids.
   */
  /**
   * One tombstoned conversation: closed-at plus EVERY id spelling the closing
   * bridge reported (the requested sid, its backend `sess_…` id, and local
   * aliases — the same conversation is addressable under different spellings
   * per bridge). All map keys share ONE entry; every clear path (user resume,
   * TTL expiry, a heartbeat re-advertise past the heartbeat TTL) removes the
   * whole group, or a user resume under one spelling would leave the others
   * refused while the conversation is alive again.
   */
  interface ClosedSessionEntry {
    closedAt: number;
    spellings: string[];
  }
  const closedSessions = new Map<string, ClosedSessionEntry>();
  const CLOSED_TOMBSTONE_TTL_MS = 24 * 60 * 60 * 1000;
  const clearClosedSession = (backendKind: string, sid: string): void => {
    const entry = closedSessions.get(sessionKey(backendKind, sid));
    if (!entry) return;
    for (const s of entry.spellings) closedSessions.delete(sessionKey(backendKind, s));
  };
  const stampClosedSession = (backendKind: string, spellings: string[]): void => {
    // A fresh stamp replaces any stale group that shares a spelling.
    for (const s of spellings) clearClosedSession(backendKind, s);
    const entry: ClosedSessionEntry = { closedAt: Date.now(), spellings };
    for (const s of spellings) closedSessions.set(sessionKey(backendKind, s), entry);
  };
  const isSessionClosed = (backendKind: string, sid: string): boolean => {
    const key = sessionKey(backendKind, sid);
    const entry = closedSessions.get(key);
    if (!entry) return false;
    if (Date.now() - entry.closedAt > CLOSED_TOMBSTONE_TTL_MS) {
      clearClosedSession(backendKind, sid);
      return false;
    }
    return true;
  };
  const proxyPairs = new Set<{ client: WebSocket; bridge: WebSocket }>();
  /**
   * Desktop Presence (amendment to ADR-0016): proxy pairs whose client
   * initialized under DESKTOP_CLIENT_NAME. Membership is per connection —
   * added at the pair's initialize (see startProxy), dropped by its teardown —
   * so presence ends when the desktop app disconnects (close, crash, sleep
   * past the keepalive) and visible-terminal incubation resumes for later
   * creates. Sessions that already have a window are never touched.
   */
  const desktopPairs = new Set<{ client: WebSocket; bridge: WebSocket }>();
  /**
   * Desktop Presence by recent request: when the last AUTHORIZED call stamped
   * with the desktop identity landed (0 = never). Refreshed by handleHttp for
   * every route — the 15s discovery poll is the steady source, but any
   * stamped call counts.
   */
  let desktopSeenAt = 0;
  /**
   * The one incubation-time presence verdict (amendment to ADR-0016). Checked
   * at the endpoint, once per request — a desktop client dropping mid-flight
   * never opens a window retroactively.
   */
  const desktopPresence = (req: IncomingMessage): DesktopPresence | null => {
    if (desktopPairs.size > 0 || terminalRelay.controlAlive()) return "connection";
    if (requestIsDesktopClient(req)) return "request";
    if (desktopSeenAt > 0 && Date.now() - desktopSeenAt < desktopPresenceTtlMs) return "recent";
    return null;
  };
  /**
   * The engine a routing request names (ADR-0040): `?backendKind=` or a body
   * field, ZCode when absent — what every client written before engines
   * existed asks for. A blank reads as absent. An unknown engine is refused
   * before anything is incubated: spawning the default bridge instead would
   * hand the client an engine it never asked for. null = refused (the 400 is
   * written).
   */
  const requestBackendKind = (raw: unknown, res: ServerResponse): string | null => {
    const kind = typeof raw === "string" ? raw.trim() : "";
    if (!kind) return ZCODE_KIND;
    if (!isKnownEngineKind(kind)) {
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end(`unknown backend "${kind}"`);
      return null;
    }
    return kind;
  };
  const timers: Array<ReturnType<typeof setInterval>> = [];

  /**
   * Single-flight incubation per workspace (remote session-create,
   * ADR-0014): concurrent POSTs for the same project join the SAME
   * incubation instead of racing a second detached process past the
   * findServe check (check-then-act). Check-then-set is one synchronous
   * block, so requests can only ever observe "no entry" one at a time.
   * A resume incubation keys by session instead (ADR-0017) — concurrent
   * resumes of different sessions each get their own window.
   */
  // Single-flight incubation (see joinIncubation below).
  const serveIncubations = new Map<
    string,
    { kind: "tui" | "serve" | "resume"; promise: Promise<{ id: string; reused: boolean }> }
  >();

  /**
   * Live serve instances for a workspace, oldest registration first. Scoped
   * to one engine (ADR-0040): a workspace's Antigravity relay is not its ZCode
   * bridge, and a request for one must never be handed the other.
   */
  const findServeInstances = (
    workspacePath: string,
    backendKind: string = ZCODE_KIND,
  ): InstanceEntry[] => {
    // The dedupe key must be canonical: a whitelist row (or registration) can
    // carry a symlinked or otherwise non-canonical spelling while the serve
    // child registers with its RESOLVED process cwd — raw string equality
    // would never match, 502-ing every create and spawning a duplicate per
    // retry. realpath both sides; a vanished path falls back to raw equality.
    const wanted = canonicalPath(workspacePath);
    return Array.from(instances.values()).filter(
      (e) =>
        e.origin === "serve" &&
        e.backendKind === backendKind &&
        canonicalPath(e.workspace) === wanted,
    );
  };

  /** The live serve instance of a workspace and engine, if any. */
  const findServeInstance = (
    workspacePath: string,
    backendKind: string = ZCODE_KIND,
  ): InstanceEntry | undefined => findServeInstances(workspacePath, backendKind)[0];

  /**
   * The code a fresh spawn would load RIGHT NOW. Read per decision instead of
   * cached: a rebuild that landed seconds ago is exactly the thing this
   * guards, and the read is one small JSON plus a shallow dist walk.
   */
  const diskCodeNow = async (): Promise<{
    fingerprint: string | null;
    newestMtime: number | null;
  }> => ({
    fingerprint: readCodeFingerprint(codePaths.distDir),
    newestMtime: await newestJsMtime(codePaths.distDir),
  });

  /**
   * Does this bridge run OTHER code than a fresh spawn would? Node loads a
   * module graph once per process, so a bridge started before the current
   * build keeps serving its old handlers and its old model list forever — a
   * new conversation routed to it inherits all of that (reported 2026-11-10:
   * a Start Plan fix released, rebuilt, and still absent from every "new"
   * session because the workspace's serve bridge predated the build).
   *
   * Fingerprint first: it compares IDENTITY against the same disk a spawn
   * would load, not two processes, so "differs" is meaningful here (unlike
   * the version votes, where a hash has no ordering). Fingerprint-less
   * builds fall back to the mtime signal. Unknown never counts as stale.
   */
  const bridgeRunsStaleCode = (
    entry: InstanceEntry,
    disk: { fingerprint: string | null; newestMtime: number | null },
  ): boolean => {
    if (entry.codeFingerprint && disk.fingerprint) {
      return entry.codeFingerprint !== disk.fingerprint;
    }
    return disk.newestMtime !== null && disk.newestMtime > Math.floor(entry.startedAt);
  };

  /**
   * The serve instance NEW WORK should land on (a new session, a resume of a
   * conversation nobody holds live, a listing that needs a bridge), if any —
   * among the bridges of THIS engine.
   *
   * Reuse exists to avoid a second process per workspace, not to preserve a
   * process on purpose: a stale bridge is skipped so the caller incubates a
   * fresh one. The stale bridge is deliberately NOT killed — it keeps serving
   * whatever its own clients are running and idles out on its own schedule
   * (SERVE_IDLE_MS once its last client/turn ends).
   */
  const pickServeForNewWork = async (
    workspacePath: string,
    backendKind: string = ZCODE_KIND,
  ): Promise<InstanceEntry | undefined> => {
    const candidates = findServeInstances(workspacePath, backendKind).filter(
      (e) => e.unhealthySince === undefined,
    );
    if (candidates.length === 0) return undefined;
    const disk = await diskCodeNow();
    const fresh = candidates.find((e) => !bridgeRunsStaleCode(e, disk));
    if (!fresh) {
      // warn (not log): on the detached daemon the diary is the only place
      // this decision is observable, and it is the explanation for a
      // duplicate process per workspace.
      warn(
        `hub: serve bridge ${candidates.map((e) => e.id).join(", ")} for ${workspacePath} ` +
          `(${backendKind}) runs code older than the dist on disk — incubating a fresh bridge instead of ` +
          `reusing (the old one keeps its sessions and idles out)`,
      );
    }
    return fresh;
  };

  /**
   * Spawn a bridge and poll until it registers (or fails fast on child exit /
   * timeout). Shared by every incubating endpoint for this workspace — all
   * joiners see the same outcome. Kind picks the spawn surface and the
   * payload: "tui" opens a visible terminal (remote session-create,
   * ADR-0016), "resume" a visible terminal that boots straight into the
   * requested session (ADR-0017), "serve" the detached headless bridge
   * (background listing, ADR-0015). A non-ZCode engine (ADR-0040) always
   * takes the headless form: no terminal surface hosts a relay, and the
   * spawn carries its `--backend <kind>`.
   */
  const incubateServe = async (
    workspacePath: string,
    kind: "tui" | "serve" | "resume",
    sessionId?: string,
    tabTitle?: string,
    desktop: DesktopPresence | null = null,
    backendKind: string = ZCODE_KIND,
    canSpawn: () => boolean = () => true,
  ): Promise<{ id: string; reused: boolean }> => {
    // Async spawn failures (ENOENT — the dir vanished between the whitelist
    // check and the spawn) arrive as an 'error' event with exitCode still
    // null; without this flag the poll burns the full budget.
    let spawnError: Error | null = null;
    let child: ChildProcess;
    // Incubation correlation (ADR-0016/0017): the spawned bridge echoes this
    // back on every registration, so the poll pairs THIS spawn with ITS
    // registration even when several incubations race for one workspace.
    // terminalTuiScript exports the var into the terminal's fresh shell; the
    // detached serve spawn inherits it directly.
    const nonce = randomUUID();
    // The login-shell completion comes FIRST so the plumbing below overrides
    // it. This hub is a detached daemon whose birth env came from whatever
    // spawned its bridge — an editor GUI process, which means launchd's bare
    // PATH with no version managers in it. Without this, a session opened from
    // a phone cannot find `pnpm` / `cargo` / `java` even though the same
    // command works in the user's terminal. The probe is async and shared, so
    // the hub's event loop (WS proxying, heartbeats) never freezes for it.
    const shellEnv = await envWithLoginShell();
    const env: NodeJS.ProcessEnv = {
      ...shellEnv,
      ZCODE_ACP_REMOTE: "1",
      ZCODE_ACP_REMOTE_TOKEN: token,
      ZCODE_ACP_HUB_PORT: String(port),
      ZCODE_ACP_SPAWN_NONCE: nonce,
      // Parity with the bridge-side spawnHub: the serve child may have to
      // (re)spawn the hub itself, and must bind the same configured host.
      ZCODE_ACP_HUB_HOST: host,
      // ADR-0016: the incubated bridge registers as THIS project's serve
      // bridge (the hub's per-workspace dedupe matches it) and pins its
      // session roots to the project cwd, so ADR-0014's whitelist
      // semantics survive the visible-terminal lifecycle. The detached
      // serve path ignores both (it hardcodes origin/serveMode itself).
      ZCODE_ACP_REMOTE_ORIGIN: "serve",
      ZCODE_ACP_REMOTE_PIN_CWD: "1",
    };
    // The TUI CLI pid names ONE process tree and must never leak across
    // trees: a hub born inside a TUI (or re-spawned by one of its bridges)
    // carries it in process.env, and a bridge it later incubates headless
    // would SIGTERM that UNRELATED tree's process group on its last close.
    // The terminal script re-exports its own live $$ for real TUI spawns.
    delete env.ZCODE_ACP_TUI_CLI_PID;
    // ADR-0040: the engine of an incubated bridge is the hub's decision
    // (`--backend`), never a ZCODE_ACP_BACKEND the login shell or this hub's
    // birth env happens to carry — one exported in a rc file would otherwise
    // turn every ZCode serve bridge into a relay.
    delete env[BACKEND_ENV];
    // Martty dock filter (tui.stats in the user config, DSH_TUI_STATS as the
    // env fallback). Resolved HERE, per incubation, from a live file read:
    // this hub is a detached daemon whose birth env predates most shell
    // exports, so an inherited DSH_TUI_STATS would go stale the moment the
    // user edits the preference (or would be missing entirely on a hub that
    // never saw it). terminalTuiScript exports it into the terminal's fresh
    // shell — launchd's environment would otherwise drop it, and martty
    // reads the variable once at its own process start.
    //
    // Read from the completed env, not process.env: the fallback the user
    // exported in their shell lives only in the login shell's environment.
    const statsFilter = tuiStatsSegments(env);
    if (statsFilter !== undefined) env.DSH_TUI_STATS = statsFilter;
    // Desktop Presence (amendment to ADR-0016): while the desktop app is
    // present — a proxied connection, the request's own identity header, or a
    // stamped call within the presence TTL (see desktopPresence) —
    // session-create AND resume incubate in the headless serve form: the
    // desktop app is the presenting surface, so a terminal window would
    // re-render the same stream for nobody (a resume's window was ADR-0017's
    // mobile surface; a desktop-originated resume loads the session itself
    // after attach). Decided HERE, before the env: the boot handshake vars
    // below exist for the visible TUI surface, and arming them on a headless
    // spawn breaks the bridge for every LATER connection (see the guards).
    const desktopPresent = (kind === "tui" || kind === "resume") && desktop !== null;
    // ADR-0040: a non-ZCode engine never gets a terminal window — the TUI is
    // the ZCode engine's — so its create and resume take the headless form
    // whatever the presence says, and its spawn carries the engine.
    const relay = isRelayKind(backendKind);
    const headless = desktopPresent || relay;
    const engine = relay ? { backendKind } : {};
    if (kind === "resume" && !headless) {
      // ADR-0017: the requested session rides the env — terminalTuiScript
      // exports every ZCODE_ACP_* var into the terminal's fresh shell, so the
      // TUI boots into it. The detached serve fallback ignores it; the
      // client attaches to the serve bridge and session/loads there instead.
      env.ZCODE_ACP_RESUME_SESSION = sessionId;
      // Banner handshake (see BOOT_RESUME_TRIGGER): martty auto-submits this
      // text at boot, which drops its welcome banner and reveals the
      // boot-replayed history without waiting for the user's first message.
      // Must ride the env verbatim — martty reads it once at process start.
      env.DSH_TUI_AUTOPROMPT = BOOT_RESUME_TRIGGER;
    }
    if (kind === "tui" && !headless) {
      // Remote session-create binding: pre-generate the ACP session id BOTH
      // the TUI window and the attaching phone adopt on their first
      // session/new (ZCODE_ACP_BOOT_CREATE_SESSION tells the bridge to MINT it
      // lazily rather than load an existing conversation). Without it each
      // side mints its own placeholder — two sessions that never meet, the
      // phone's conversation invisible in the window (verified by the
      // 2026-09-06 diagnosis: martty drops every update addressed to the
      // phone's session id, and its banner never yields).
      //
      // NEVER under Desktop Presence: that spawn is headless, so there is no
      // window to bind to — and the bind is PER-BRIDGE and permanent
      // (server.bootCreateBindSession), while the hub KEEPS REUSING this one
      // serve bridge for later creates. Every later connection would claim
      // the same stale id on its first session/new and "create" the session
      // that is already open (observed 2026-11-04: three new-session clicks
      // all landed on the previously opened conversation). Same reasoning for
      // the resume env above: a headless bridge that never boot-resumed still
      // carries ZCODE_ACP_RESUME_SESSION, and the next session/new on it
      // would be served as a load of the old conversation.
      env.ZCODE_ACP_RESUME_SESSION = randomUUID();
      env.ZCODE_ACP_BOOT_CREATE_SESSION = "1";
      // Same banner handshake as resume: the auto-submitted trigger drops
      // martty's welcome banner so the window reveals the shared conversation.
      env.DSH_TUI_AUTOPROMPT = BOOT_RESUME_TRIGGER;
    }
    if (kind !== "serve" && !headless) {
      // Tab title (both visible-terminal kinds): "project · conversation"
      // when the hub resolved the resume's title; session-create and a failed
      // lookup fall back to the project name. Built with the same helper the
      // bridge uses for its live updates (terminal-title.ts) so the title
      // never churns when the bridge takes over the script's initial printf.
      env.ZCODE_ACP_TAB_TITLE = sessionTabTitle(tabTitle, workspacePath);
    }
    // Desktop Presence already decided above (before the boot env, which it
    // gates); warn here because the daemon's stderr is null in production, so
    // the diary is the only place this state change is observable.
    if (relay) {
      // Same reason as below: on the detached daemon the diary is the only
      // place this decision is observable.
      warn(
        `hub: incubating ${workspacePath} headless (engine ${backendKind} — no terminal surface)`,
      );
    } else if (desktopPresent) {
      warn(
        `hub: desktop app present (${desktop}) — incubating ${workspacePath} headless (Desktop Presence)`,
      );
    }
    // Terminal preference list (ADR-0016 amendment): visible-terminal kinds
    // walk it — a failed launch moves down at once, a window that never
    // registers moves down at its timeout — and only the exhausted list
    // falls back to the detached headless spawn. "serve" never pops a window.
    const launches =
      kind === "serve" || headless
        ? []
        : (terminalLaunches ?? resolveTerminalLaunches(remoteTerminalPrefs(env)));
    let li = 0;
    /**
     * Try launches[li..] until one OPENS; advance li past every failure and
     * leave it parked on the first opened attempt's successor. null = the
     * remaining list failed/exhausted (caller falls back to headless).
     */
    const openNextTerminal = async (): Promise<ChildProcess | null> => {
      while (li < launches.length) {
        const attempt = launches[li]!;
        li++;
        try {
          const opened = await spawnServe({
            cwd: workspacePath,
            kind: "tui",
            env,
            launch: attempt,
          });
          if (opened) {
            opened.once("error", (e: Error) => {
              spawnError = e;
            });
            spawnError = null;
            log(
              `hub: spawned terminal TUI via ${
                attempt.kind === "shell"
                  ? "command template"
                  : attempt.kind === "ghosttyScript"
                    ? `Ghostty (${attempt.app})`
                    : attempt.kind === "warpUri"
                      ? `Warp (${attempt.app})`
                      : `open -a ${attempt.app}`
              } for ${workspacePath} (pid ${opened.pid})`,
            );
            return opened;
          }
          warn(
            `hub: terminal launch ${li}/${launches.length} failed to open — trying the next preference`,
          );
        } catch (e) {
          warn(`hub: terminal launch threw: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      return null;
    };
    try {
      const opened = await openNextTerminal();
      if (opened) {
        child = opened;
      } else {
        // Resume shares session-create's visible-terminal surface (and its
        // detached-serve fallback for headless machines); only a background
        // listing spawns the headless form — it must never pop a window.
        if (!canSpawn()) throw new Error("hub closing");
        const spawned = await spawnServe({
          cwd: workspacePath,
          kind: "serve",
          env,
          ...engine,
        });
        if (!spawned) throw new Error("headless spawn returned null");
        child = spawned;
        child.once("error", (e: Error) => {
          spawnError = e;
        });
      }
    } catch (e) {
      warn(`hub: serve spawn failed: ${e instanceof Error ? e.message : String(e)}`);
      throw new Error("serve bridge spawn failed");
    }
    log(
      `hub: incubating ${kind === "resume" ? "resume TUI" : kind === "tui" ? "terminal TUI" : "serve bridge"} for ${workspacePath} (pid ${child.pid})` +
        (relay ? ` [engine ${backendKind}]` : ""),
    );
    // A relay's budget covers its upstream handshake (RELAY_REGISTER_TIMEOUT_MS).
    const budget = relay
      ? relayRegisterTimeoutMs
      : kind === "serve"
        ? SERVE_REGISTER_TIMEOUT_MS
        : tuiRegisterTimeoutMs;
    let deadline = Date.now() + budget;
    // One headless rescue per incubation — a second timeout means the rescue
    // bridge also failed to register, and retrying again just burns time.
    let rescued = false;
    // A visible-terminal incubation (create OR resume) runs NEXT TO the serve
    // bridge the listing already incubated, and several incubations can race
    // for one workspace: the poll matches only a registration that is neither
    // a pre-existing instance nor another incubation's bridge — otherwise a
    // create would answer with the listing's headless bridge and the window
    // would never be the returned instance. Only "serve" (the ensure-a-bridge
    // listing) accepts any live registration. A nonce-less registration means
    // a bridge older than the nonce protocol — accept it, or a legacy spawn
    // could never satisfy its own incubation.
    const preexisting = new Set<string>(
      kind === "serve" ? [] : findServeInstances(workspacePath, backendKind).map((e) => e.id),
    );
    // A "serve" incubation exists to ensure a bridge that can serve NEW work,
    // so a registration running code older than the disk does NOT satisfy it:
    // without this, the stale bridge the caller deliberately skipped answers
    // its own replacement's poll (the "accept any live registration" rule
    // below) and the fresh spawn is wasted — the reported "new session, old
    // model list" bug would survive the fix. Read once: a rebuild landing
    // mid-incubation is not this poll's business.
    const spawnDisk = kind === "serve" ? await diskCodeNow() : null;
    const acceptable = (e: InstanceEntry): boolean =>
      spawnDisk === null || !bridgeRunsStaleCode(e, spawnDisk);
    for (;;) {
      await new Promise<void>((resolve) => setTimeout(resolve, SERVE_REGISTER_POLL_MS).unref?.());
      const candidates = findServeInstances(workspacePath, backendKind).filter(
        (e) => !preexisting.has(e.id) && acceptable(e),
      );
      const entry = candidates.find((e) => e.nonce === nonce) ?? candidates.find((e) => !e.nonce);
      if (entry) return { id: entry.id, reused: false };
      // The child dying is the honest fast-fail (missing cwd perms, port
      // exhaustion, crash) — without this check the loop burns the full budget.
      // (A terminal TUI reports through the window itself, so only the
      // timeout applies there.)
      if (spawnError || child.exitCode !== null || child.signalCode !== null) {
        warn(`hub: serve bridge for ${workspacePath} exited during startup`);
        throw new Error("serve bridge exited during startup");
      }
      if (Date.now() > deadline) {
        // Slow-window fallback (session-create only): the TUI missed its
        // registration budget (GUI cold start, skill/plugin scans ahead of the
        // hub registration). A 502 makes the App retry, and every retry
        // incubates ANOTHER window — the observed placeholder storm. Answer
        // with the workspace's live headless serve bridge instead: the App
        // attaches and can talk at once, and the late window registers on its
        // own and is merely closable (ADR-0014 semantics unchanged — the
        // headless serve spawn is already the documented no-GUI fallback).
        if (kind === "tui") {
          // Prefer a bridge on the current code — this create is about to be
          // handed to it, and an old one would serve old handlers/model lists.
          const fallback =
            (await pickServeForNewWork(workspacePath, backendKind)) ??
            findServeInstances(workspacePath, backendKind).find(
              (e) => e.unhealthySince === undefined,
            );
          if (fallback) {
            warn(
              `hub: TUI for ${workspacePath} slow to register — ` +
                `falling back to the live serve bridge`,
            );
            return { id: fallback.id, reused: true };
          }
        }
        // Next terminal preference: the window opened but never registered —
        // on a locked/display-asleep screen Ghostty's AppleScript tab opens
        // fine but its surface init fails (error.OutOfMemory, ghostty
        // #10712), leaving the tab dead on its error page (the fake child
        // never exits, so the fast-fail above can't fire). Walk down the
        // user's list with a fresh budget before giving up on windows.
        if (kind !== "serve" && li < launches.length) {
          warn(
            `hub: terminal TUI for ${workspacePath} never registered — trying the next terminal preference`,
          );
          const next = await openNextTerminal();
          if (next) {
            deadline = Date.now() + Math.max(1_000, Math.min(budget, TUI_RETRY_BUDGET_MS));
            continue;
          }
        }
        // Headless rescue (once, after the terminal list is exhausted):
        // spawn the SAME incubation headlessly — the session-bind env rides
        // along (create's pre-generated id, resume's target) and the nonce is
        // unchanged, so this very loop matches the rescue bridge's
        // registration and answers with a working session either way. Never
        // for a relay: it registers once its agent answered, and a second
        // relay would only run the same handshake a second time.
        if (!relay && kind !== "serve" && !rescued) {
          rescued = true;
          warn(
            `hub: ${kind === "resume" ? "resume TUI" : "terminal TUI"} for ${workspacePath} ` +
              `never registered — rescuing the request with a headless serve bridge`,
          );
          try {
            const rescuedChild = await spawnServe({
              cwd: workspacePath,
              kind: "serve",
              env,
              ...engine,
            });
            if (!rescuedChild) throw new Error("rescue spawn returned null");
            child = rescuedChild;
            child.once("error", (e: Error) => {
              spawnError = e;
            });
            spawnError = null;
          } catch (e) {
            warn(
              `hub: headless rescue spawn failed: ${e instanceof Error ? e.message : String(e)}`,
            );
            throw new Error("serve bridge did not register in time");
          }
          deadline = Date.now() + Math.max(1_000, Math.min(budget, TUI_RETRY_BUDGET_MS));
          continue;
        }
        warn(`hub: serve bridge for ${workspacePath} never registered`);
        throw new Error("serve bridge did not register in time");
      }
    }
  };

  /**
   * Single-flight incubation per workspace: concurrent endpoint calls join one
   * spawn instead of racing duplicates. A "serve" caller (the listing) joins
   * ANY in-flight incubation keyed to its workspace — the outcome it waits for
   * is "a serve bridge is registered", whichever surface spawned it. A "tui"
   * caller (session-create) joins only another tui: the visible window IS the
   * feature (ADR-0016), so it never piggybacks on an invisible listing spawn.
   * A "resume" caller joins only the exact same session (ADR-0017) — its map
   * key carries the session id, so resumes of different sessions each get
   * their own window.
   *
   * The key also carries the engine (ADR-0040): a workspace's ZCode incubation
   * and its Antigravity one are two bridges, and neither may answer for the
   * other. The ZCode engine keeps the bare key it always had.
   */
  const joinIncubation = (
    workspacePath: string,
    kind: "tui" | "serve" | "resume",
    sessionId?: string,
    tabTitle?: string,
    desktop: DesktopPresence | null = null,
    backendKind: string = ZCODE_KIND,
    canSpawn?: () => boolean,
  ): Promise<{ id: string; reused: boolean }> => {
    const scoped = sessionKey(backendKind, workspacePath);
    const mapKey = kind === "resume" ? `${scoped}\u0000resume\u0000${sessionId ?? ""}` : scoped;
    const inflight = serveIncubations.get(mapKey);
    if (inflight && (inflight.kind === kind || kind === "serve")) {
      log(`hub: joining the incubating serve bridge for ${workspacePath}`);
      return inflight.promise;
    }
    const promise = incubateServe(
      workspacePath,
      kind,
      sessionId,
      tabTitle,
      desktop,
      backendKind,
      canSpawn,
    );
    serveIncubations.set(mapKey, { kind, promise });
    // Drop the entry once settled (identity-checked — a newer incubation may
    // already have replaced it). The catch keeps the DERIVED promise handled;
    // the original is awaited by its creating request.
    promise
      .catch(() => undefined)
      .finally(() => {
        const current = serveIncubations.get(mapKey);
        if (current && current.promise === promise) serveIncubations.delete(mapKey);
      });
    return promise;
  };

  const liveForPurge = (sessionId: string): boolean =>
    [...instances.values()].some(
      (entry) =>
        entry.backendKind === ZCODE_KIND &&
        Date.now() - entry.lastSeen <= heartbeatTimeoutMs &&
        (entry.purgeLivenessUnknown ||
          entry.purgeLiveSessionIds?.includes(sessionId) ||
          entry.sessions.some((s) => s.sessionId === sessionId)),
    );
  const freshPurgeBridges = async (workspacePath: string) => {
    const candidates = findServeInstances(workspacePath).filter(
      (entry) =>
        Date.now() - entry.lastSeen <= heartbeatTimeoutMs &&
        entry.unhealthySince === undefined &&
        (entry.queuedPurgeVersion ?? 0) >= 1,
    );
    if (!candidates.length) return [];
    const disk = await diskCodeNow();
    return candidates.filter(
      (entry) => instances.get(entry.id) === entry && !bridgeRunsStaleCode(entry, disk),
    );
  };
  const hubPurge = new HubPurge({
    token,
    dbPath: projectsDbPath,
    live: liveForPurge,
    select: async (workspacePath, state) => {
      const candidates = await freshPurgeBridges(workspacePath);
      return (
        candidates.find((entry) => entry.unsupportedQueuedPurgeGeneration === undefined) ??
        (state === "cleanup_pending" ||
        state === "gave_up" ||
        state === "executing" ||
        state === "reconciling" ||
        state === "incomplete_retry"
          ? candidates[0]
          : undefined)
      );
    },
    incubate: async (workspacePath, canSpawn) => {
      const candidates = await freshPurgeBridges(workspacePath);
      if (candidates.length || !canSpawn()) return;
      await joinIncubation(
        workspacePath,
        "serve",
        undefined,
        undefined,
        null,
        ZCODE_KIND,
        canSpawn,
      );
    },
    markUnsupported: (bridge, generation) => {
      const entry = instances.get(bridge.id);
      if (
        !entry ||
        entry.port !== bridge.port ||
        entry.pid !== bridge.pid ||
        entry.startedAt !== bridge.startedAt
      )
        return;
      const current = entry.queuedPurgeBackendGeneration ?? 0;
      const failed =
        typeof generation === "number" && Number.isSafeInteger(generation) ? generation : current;
      if (failed >= current) {
        entry.unsupportedQueuedPurgeGeneration = Math.max(
          failed,
          entry.unsupportedQueuedPurgeGeneration ?? 0,
        );
      }
    },
  });

  /**
   * The ONE bridge a maintenance sweep asks (POST /api/maintenance/
   * orphan-archives). The CLI session store is machine-wide, so every ZCode
   * serve backend reads the same rows and any of them can judge a candidate:
   * asking each candidate's own workspace bridge would incubate one backend
   * per project (53 on the first machine this ran on) for a verdict none of
   * them computes locally. Fresh code only — a pre-route bridge answers 404,
   * which the relay reports as unreachable — and an idle bridge first: a
   * preview batch can block the asked backend's event loop for a scan. With
   * no fresh bridge at all, incubate one for the first candidate workspace
   * that still exists (a deleted project's rows need a bridge too; a known
   * workspace stands in when every candidate's is gone).
   */
  const pickSweepBridge = async (
    candidates: Array<{ workspacePath: string }>,
    dbPath: string | undefined,
  ): Promise<InstanceEntry | undefined> => {
    const healthy = [...instances.values()].filter(
      (e) => e.origin === "serve" && e.backendKind === ZCODE_KIND && e.unhealthySince === undefined,
    );
    const disk = await diskCodeNow();
    const fresh = healthy.filter((e) => !bridgeRunsStaleCode(e, disk));
    const found = fresh.find((e) => !e.sessions.some((s) => s.status === "running")) ?? fresh[0];
    if (found) return found;
    const paths = [
      ...candidates.map((c) => c.workspacePath),
      ...(await listKnownWorkspaces(dbPath)).map((k) => k.workspacePath),
    ];
    for (const workspacePath of paths) {
      const isDirectory = await stat(workspacePath)
        .then((s) => s.isDirectory())
        .catch(() => false);
      if (!isDirectory) continue;
      try {
        return instances.get((await joinIncubation(workspacePath, "serve")).id);
      } catch (e) {
        warn(`hub: orphan sweep incubation failed: ${e instanceof Error ? e.message : String(e)}`);
        return undefined;
      }
    }
    return undefined;
  };

  /**
   * Reply first, then gracefully stop (close() releases the port) and hand
   * over. `close` is declared below and hoisted — it only runs inside the
   * timer, long after this scope is fully initialised.
   */
  let boundPort = port;
  const restartSoon = (message: string): void => {
    log(message);
    const restart = setTimeout(() => {
      // The successor inherits the registry before this hub lets go of the
      // port: the bridges outlive it, and their next heartbeat may be 10s out
      // (see hub-handoff.ts).
      const handed = writeHubHandoff(boundPort, [...instances.values()]);
      if (handed > 0) log(`hub: handing ${handed} instance(s) to the successor`);
      void close().finally(() => (onRestart ?? onIdleExit)?.());
    }, 500);
    restart.unref();
  };

  let idleSince: number | null = null;

  // Settings API (ADR-0025): the same handler factory the bridge mounts on its
  // loopback server. No server is passed because settings are machine level —
  // no session or backend state is consulted, which is also why this works
  // with zero bridges registered.
  const settingsHandler = createSettingsHandler(undefined, {
    probeEngine: probeEngineOption,
  });

  const wss = new WebSocketServer({ noServer: true });

  /**
   * Forward a request to one bridge's loopback port, relaying the response.
   *
   * Hop-by-hop headers are stripped and the client-side abort is the only thing
   * that destroys the upstream: `req`'s own 'close' fires as soon as its (often
   * empty) body drains, which is typically BEFORE the relayed response has
   * finished writing — keying on it resets the bridge socket on every request.
   */
  function relayToBridge(
    req: IncomingMessage,
    res: ServerResponse,
    port: number,
    path: string,
    method = req.method ?? "GET",
  ): void {
    const upstream = httpRequest({ host: "127.0.0.1", port, path, method }, (up) => {
      const headers = { ...up.headers };
      delete headers["transfer-encoding"];
      delete headers["connection"];
      res.writeHead(up.statusCode ?? 502, headers);
      up.pipe(res);
    });
    upstream.on("error", () => {
      if (res.headersSent) res.destroy();
      else {
        res.writeHead(502, { "Content-Type": "text/plain" });
        res.end("bridge unreachable");
      }
    });
    // A mid-body upstream failure (the bridge dying after the headers were
    // written) emits on the RESPONSE stream, not on the request — so the
    // 'error' handler above never fires and the client would hang until its own
    // timeout. Destroy the downstream here so the fetch rejects immediately.
    upstream.on("response", (up) => {
      up.on("error", () => {
        if (!res.writableEnded) res.destroy();
      });
    });
    res.on("close", () => {
      if (!res.writableEnded) upstream.destroy();
    });
    req.pipe(upstream);
  }

  /**
   * Reject a WS upgrade with a real HTTP status before destroying. A bare
   * destroy leaves the client's upgrade request hanging on an opaque
   * ECONNRESET — the `ws` client surfaces that as an error on its internal
   * upgrade request with no clean signal, so machine clients (the TUI's hub
   * client included) hang or crash on it instead of reading the reason.
   */
  const rejectUpgrade = (socket: Duplex, status: number, reason: string): void => {
    try {
      socket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\n\r\n`);
    } catch {
      // best-effort — the destroy below is the actual rejection
    }
    socket.destroy();
  };

  const server: Server = createServer((req, res) => {
    // Async handler failures (malformed URL, aborted body) must never escape
    // into the event loop — warn and drop the connection.
    void handleHttp(req, res).catch((e) => {
      warn(`hub: request failed: ${e instanceof Error ? e.message : String(e)}`);
      res.destroy();
    });
  });

  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    // Remote Terminal relay (app ADR-0011): both endpoints authenticate like
    // every WS route (Bearer header or ?token= — browser WS can only do query).
    if (url.pathname === "/api/desktop-control" || url.pathname === "/api/terminals/ws") {
      if (!authorized(req, url, token)) {
        rejectUpgrade(socket, 401, "Unauthorized");
        return;
      }
      if (url.pathname === "/api/desktop-control" && !requestIsDesktopClient(req)) {
        // Browser WS cannot set custom headers, so only the native workbench
        // client can present the desktop identity — a phone cannot park in
        // the carrier seat (the token remains the actual gate either way).
        rejectUpgrade(socket, 403, "Forbidden");
        return;
      }
      terminalRelay.handleUpgrade(
        req,
        socket,
        head,
        url.pathname === "/api/desktop-control" ? "control" : "client",
      );
      return;
    }
    if (url.pathname !== "/acp") {
      rejectUpgrade(socket, 404, "Not Found");
      return;
    }
    if (!authorized(req, url, token)) {
      warn(
        `hub: unauthorized WS upgrade rejected (instance=${url.searchParams.get("instance") ?? "<none>"})`,
      );
      rejectUpgrade(socket, 401, "Unauthorized");
      return;
    }
    const requestedId = url.searchParams.get("instance") ?? "";
    const entry = instances.get(requestedId);
    if (!entry) {
      // Name the id and what IS registered: a client attaching to a pruned
      // instance (heartbeat slipped past the TTL) and a client holding a stale
      // id look identical otherwise, and the hub log was the only evidence
      // available for either (2026-10-21: a 2.5-minute outage had to be
      // diagnosed without knowing which instance was rejected).
      warn(
        `hub: WS upgrade for unknown instance rejected (id=${requestedId || "<none>"}; ` +
          `known: ${[...instances.keys()].join(", ") || "<none>"})`,
      );
      rejectUpgrade(socket, 404, "Unknown Instance");
      return;
    }
    // Dial the bridge's loopback endpoint before accepting the client side,
    // so a dead bridge fails the upgrade instead of half-opening a pipe.
    const bridge = new WebSocket(`ws://127.0.0.1:${entry.port}/acp`);
    // The client socket can die while we dial; without this guard
    // handleUpgrade would run against a dead socket.
    let clientGone = false;
    const onClientGone = () => {
      clientGone = true;
      bridge.terminate();
    };
    socket.once("close", onClientGone);
    socket.once("error", onClientGone);
    // Dial-phase guard: exactly one of open/fail settles the upgrade. The
    // error path must stay attached AFTER the first emission (Bun's
    // WebSocket reports one failed connect through two dispatch paths —
    // once via the listener, once as an unhandled 'error' — observed live
    // 2026-10-20: a corpse dial logged the warn AND threw an uncaught
    // ErrorEvent), and must never fire into an upgraded socket.
    let settled = false;
    bridge.on("open", () => {
      if (settled || clientGone) return; // terminated above; "open" is moot
      settled = true;
      socket.removeListener("close", onClientGone);
      socket.removeListener("error", onClientGone);
      wss.handleUpgrade(req, socket, head, (client) => startProxy(client, bridge));
    });
    bridge.on("error", (e: Error) => {
      if (settled) return;
      settled = true;
      warn(`hub: dial bridge :${entry.port} failed: ${e.message}`);
      // ECONNREFUSED on loopback means nothing is bound — the bridge process
      // is gone (a busy-but-alive bridge's OS backlog still accepts). Prune
      // now so the next client attempt reads "unknown instance" and falls
      // back to re-incubation, instead of dialing a corpse until the
      // heartbeat TTL expires. A wrong prune self-heals on the bridge's next
      // heartbeat.
      instances.delete(entry.id);
      idleSince = null; // re-arm the idle clock on membership change
      rejectUpgrade(socket, 502, "Bridge Unreachable");
    });
  });

  async function handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    setCors(res);
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }
    if (url.pathname === "/api/health") {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("ok");
      return;
    }
    // Desktop Presence by recent request: every AUTHORIZED call the desktop
    // client stamped refreshes the TTL (the 15s discovery poll in practice).
    // Authorization first — a bare header must never suppress windows. The
    // routes re-check authorization themselves; this extra compare only runs
    // for stamped requests.
    if (requestIsDesktopClient(req) && authorized(req, url, token)) desktopSeenAt = Date.now();
    if (url.pathname === "/api/instances" && req.method === "GET") {
      if (!authorized(req, url, token)) {
        res.writeHead(401, { "Content-Type": "text/plain" });
        res.end("unauthorized");
        return;
      }
      // On-demand liveness probe (?probe=1): verify every registered bridge's
      // loopback port before answering so a client refresh gets an honest
      // list without waiting out the heartbeat TTL (hard-killed bridges never
      // unregister). A single failed probe does NOT prune — a busy bridge's
      // event loop can stall past the connect timeout while fully alive, and
      // evicting it kicks every attached client. The first failure marks
      // unhealthySince; only a probe failing after probeGraceMs of continuous
      // unreachability prunes. A successful probe or a re-register (heartbeat)
      // clears the mark.
      if (["1", "true"].includes((url.searchParams.get("probe") ?? "").toLowerCase())) {
        const now = Date.now();
        const probes = await Promise.all(
          Array.from(instances.entries(), async ([id, entry]) => ({
            id,
            ok: await portOpen(entry.port, PROBE_TIMEOUT_MS),
          })),
        );
        for (const { id, ok } of probes) {
          const entry = instances.get(id);
          if (!entry) continue; // unregistered while probing
          if (ok) {
            delete entry.unhealthySince;
            continue;
          }
          const unhealthySince = entry.unhealthySince ?? now;
          entry.unhealthySince = unhealthySince;
          if (now - unhealthySince < probeGraceMs) {
            log(`hub: instance ${id} probe failed — marked unhealthy (grace window)`);
            continue;
          }
          instances.delete(id);
          idleSince = null; // re-arm the idle clock on membership change
          const unhealthyForS = Math.round((now - unhealthySince) / 100) / 10;
          log(`hub: pruned instance ${id} (probe: unreachable for ${unhealthyForS}s)`);
        }
      }
      // Cross-instance session dedupe: every bridge of a workspace lists the
      // same shared backend session store, so one conversation can appear on
      // several instances. Keep exactly one copy — the freshest session
      // updatedAt (the bridge actually driving the conversation wins; a
      // leaked older bridge's stale copy loses), tie-broken by the
      // newest-started instance — so clients see each conversation once and
      // attach where it is live. The key is engine-scoped (ADR-0040): two
      // engines' sessions are different conversations even when their ids
      // collide, and each stays on its own bridge's row.
      const winners = new Map<string, { updatedAt: number; instance: InstanceEntry }>();
      for (const entry of instances.values()) {
        for (const s of entry.sessions) {
          const key = sessionKey(entry.backendKind, s.sessionId);
          const prev = winners.get(key);
          if (
            !prev ||
            s.updatedAt > prev.updatedAt ||
            (s.updatedAt === prev.updatedAt && entry.startedAt > prev.instance.startedAt)
          ) {
            winners.set(key, { updatedAt: s.updatedAt, instance: entry });
          }
        }
      }
      const list = Array.from(instances.values())
        .sort((a, b) => a.startedAt - b.startedAt)
        .map((e) => ({
          id: e.id,
          port: e.port,
          pid: e.pid,
          startedAt: e.startedAt,
          workspace: e.workspace,
          origin: e.origin,
          // Which engine this bridge serves (ADR-0040); "zcode" for a bridge
          // that never reported one.
          backendKind: e.backendKind,
          // Code identity (absent on bridges older than the fingerprint
          // protocol): lets a client see which instances a fresh spawn would
          // NOT match, i.e. why a new conversation landed on a new id.
          ...(e.version !== undefined ? { version: e.version } : {}),
          ...(e.codeFingerprint !== undefined ? { codeFingerprint: e.codeFingerprint } : {}),
          sessions: e.sessions.filter(
            (s) => winners.get(sessionKey(e.backendKind, s.sessionId))?.instance === e,
          ),
        }));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(list));
      return;
    }
    // GET /api/workflow-overview — the machine-level workflow page payload
    // (see workflow-overview.ts): one group per WORKSPACE (not per bridge —
    // a project with an editor + serve bridge must not render twice) plus the
    // machine-wide active-run list (the journal is shared; a client attached
    // to one instance must still see another project's flying runs).
    if (url.pathname === "/api/workflow-overview" && req.method === "GET") {
      if (!authorized(req, url, token)) {
        res.writeHead(401, { "Content-Type": "text/plain" });
        res.end("unauthorized");
        return;
      }
      // Only the ZCode engine has workflows: a relay engine's rows are not
      // candidates here, and must not be matched as owners of a ZCode run
      // (ADR-0040).
      const overview = await buildWorkflowOverview(
        Array.from(instances.values()).filter((e) => e.backendKind === ZCODE_KIND),
      );
      res.writeHead(200, {
        "Content-Type": "application/json",
        // Live data — the hub holds no cache; clients must not either.
        "Cache-Control": "no-store",
      });
      res.end(JSON.stringify(overview));
      return;
    }
    if (url.pathname === "/api/quota" && req.method === "GET") {
      if (!authorized(req, url, token)) {
        res.writeHead(401, { "Content-Type": "text/plain" });
        res.end("unauthorized");
        return;
      }
      try {
        const result = await getQuota();
        res.writeHead(200, {
          "Content-Type": "application/json",
          // The hub-side TTL is the only caching layer; clients must not see stale copies.
          "Cache-Control": "no-store",
        });
        res.end(JSON.stringify(result));
      } catch {
        res.writeHead(502, { "Content-Type": "text/plain" });
        res.end("quota query failed");
      }
      return;
    }
    // GET /api/quota/dock — the compact quota-dock string for the TUI
    // refresher (ADR-0021). Account-level like /api/quota; hub-side cache is
    // the only caching layer, so clients must not store stale copies.
    if (url.pathname === "/api/quota/dock" && req.method === "GET") {
      if (!authorized(req, url, token)) {
        res.writeHead(401, { "Content-Type": "text/plain" });
        res.end("unauthorized");
        return;
      }
      try {
        const { formatted, fetchedAt } = await getQuotaDock();
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        res.end(JSON.stringify({ formatted, fetchedAt }));
      } catch {
        res.writeHead(502, { "Content-Type": "text/plain" });
        res.end("quota query failed");
      }
      return;
    }
    // GET /api/system-stats — machine-level system status (host info, CPU,
    // memory, storage, battery, power assertions, network, hub + bridge
    // process resources) for the App's system-status page. Every field is
    // independently best-effort (see system-stats.ts): rate fields need two
    // polls ~1s apart to have a delta baseline. The hub-side 1s collect cache
    // is the only caching layer.
    if (url.pathname === "/api/system-stats" && req.method === "GET") {
      if (!authorized(req, url, token)) {
        res.writeHead(401, { "Content-Type": "text/plain" });
        res.end("unauthorized");
        return;
      }
      try {
        const stats = await collectSystemStats(
          Array.from(instances.values(), (e) => ({
            id: e.id,
            pid: e.pid,
            workspace: e.workspace,
          })),
          { version: AGENT_INFO.version, instances: instances.size },
        );
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        res.end(JSON.stringify(stats));
      } catch (err) {
        warn(`hub: system-stats collect failed: ${String(err)}`);
        res.writeHead(502, { "Content-Type": "text/plain" });
        res.end("system stats failed");
      }
      return;
    }
    // GET /api/projects — the machine's known-project list (remote
    // session-create, ADR-0014). Sourced from the App's tasks index: every
    // workspace that ever ran a session. The list gates POST /api/instances
    // (paths outside it are refused) — a convenience bound, not a security
    // boundary: bridge-side session materialization also writes rows here,
    // and a token holder can already drive an editor-bridge session in any
    // cwd. The trust boundary is the token itself.
    if (url.pathname === "/api/projects" && req.method === "GET") {
      if (!authorized(req, url, token)) {
        res.writeHead(401, { "Content-Type": "text/plain" });
        res.end("unauthorized");
        return;
      }
      const projects = await listKnownWorkspaces(projectsDbPath);
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      });
      res.end(JSON.stringify(projects));
      return;
    }
    // GET /api/fs/list?path=<abs> — one directory level of the hub machine's
    // filesystem, for the mobile app's browse-and-create flow. Read-only and
    // deliberately unscoped (the token is the boundary, like every other hub
    // route); the response's `creatable` flags whether a NEW session may
    // start in the LISTED directory itself — a known project or under a
    // configured remote.projectRoots root. Only subdirectories are listed:
    // the flow picks a working directory, never a file.
    if (url.pathname === "/api/fs/list" && req.method === "GET") {
      if (!authorized(req, url, token)) {
        res.writeHead(401, { "Content-Type": "text/plain" });
        res.end("unauthorized");
        return;
      }
      const rawPath = (url.searchParams.get("path") ?? "").trim();
      const target = rawPath === "" || rawPath === "~" ? homedir() : expandHomePath(rawPath);
      if (!path.isAbsolute(target)) {
        res.writeHead(400, { "Content-Type": "text/plain" });
        res.end("absolute path required");
        return;
      }
      let real: string;
      try {
        real = realpathSync(target);
        if (!(await stat(real)).isDirectory()) throw new Error("not a directory");
      } catch {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("directory not found");
        return;
      }
      let dirents: Dirent[];
      try {
        dirents = await readdir(real, { withFileTypes: true });
      } catch {
        dirents = []; // unreadable dir (EACCES) — an empty listing, not an error
      }
      const names: string[] = [];
      let truncated = false;
      for (const d of dirents) {
        if (names.length >= FS_LIST_LIMIT) {
          truncated = true;
          break;
        }
        let isDir = d.isDirectory();
        if (!isDir && d.isSymbolicLink()) {
          // Follow symlinks with stat: a linked-in directory is a navigable
          // workspace candidate; a broken link simply drops out.
          try {
            isDir = statSync(path.join(real, d.name)).isDirectory();
          } catch {
            isDir = false;
          }
        }
        if (isDir) names.push(d.name);
      }
      names.sort((a, b) => a.localeCompare(b));
      const known = await listKnownWorkspaces(projectsDbPath);
      const knownPaths = new Set(known.map((p) => canonicalPath(p.workspacePath)));
      const creatable =
        knownPaths.has(real) ||
        (isStartableDir(real) && underAnyRoot(real, projectRootsRealpaths()));
      const parent = path.dirname(real);
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(
        JSON.stringify({
          path: real,
          parent: parent === real ? null : parent,
          creatable,
          entries: names.map((name) => ({ name })),
          truncated,
        }),
      );
      return;
    }
    // Armed deletes persist the authorized task snapshot before projecting
    // tombstones or sending any work to a bridge.
    if (url.pathname === "/api/projects/delete" && req.method === "POST") {
      if (!authorized(req, url, token)) {
        res.writeHead(401, { "Content-Type": "text/plain" });
        res.end("unauthorized");
        return;
      }
      const body = await readJson(req);
      const rawPath = body?.workspacePath;
      const workspacePath = typeof rawPath === "string" ? rawPath.trim() : "";
      if (!workspacePath) {
        res.writeHead(400, { "Content-Type": "text/plain" });
        res.end("workspacePath required");
        return;
      }
      const purge = body?.purge === true;
      const ids = body?.ids;
      if (
        ids !== undefined &&
        (!purge ||
          !Array.isArray(ids) ||
          ids.length === 0 ||
          ids.some((id) => typeof id !== "string" || !isPurgeSessionId(id)))
      ) {
        res.writeHead(400, { "Content-Type": "text/plain" });
        res.end("ids must be a non-empty array of valid session ids and requires purge: true");
        return;
      }
      if (purge && !hardDeleteArmed()) {
        res.writeHead(403, { "Content-Type": "text/plain" });
        res.end(
          "purge disabled — arm it via delete.purge in the user config or ZCODE_ACP_DELETE_PURGE=1",
        );
        return;
      }
      const result = purge
        ? await hubPurge.request(workspacePath, ids as string[] | undefined)
        : { ok: true, deletedTasks: await softDeleteWorkspaceTasks(workspacePath, projectsDbPath) };
      res.writeHead(result ? 200 : 503, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
        ...(!result && { "Retry-After": "1" }),
      });
      res.end(
        JSON.stringify(
          result ?? { ok: false, retryable: true, error: "purge storage unavailable" },
        ),
      );
      return;
    }
    if (url.pathname === "/api/projects/purge-status" && req.method === "GET") {
      if (!authorized(req, url, token)) {
        res.writeHead(401, { "Content-Type": "text/plain" });
        res.end("unauthorized");
        return;
      }
      const result = await purgeQueue.status(
        url.searchParams.get("workspacePath") ?? undefined,
        url.searchParams.get("requestId") ?? undefined,
        url.searchParams.get("includeSettled") === "1",
      );
      res.writeHead(result.kind === "ok" ? 200 : 503, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
        ...(result.kind !== "ok" && { "Retry-After": "1" }),
      });
      res.end(
        JSON.stringify(
          result.kind === "ok"
            ? { entries: result.value }
            : { retryable: true, error: "purge storage unavailable" },
        ),
      );
      return;
    }
    // The Bridge checks the preview's full owned set, including child SIDs
    // the Hub could not know when it issued the claim.
    if (url.pathname === "/api/projects/purge-live" && req.method === "POST") {
      if (
        !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress ?? "") ||
        !authorized(req, url, token)
      ) {
        res.writeHead(401, { "Content-Type": "text/plain" });
        res.end("unauthorized");
        return;
      }
      const ids = (await readJson(req))?.ids;
      if (
        !Array.isArray(ids) ||
        !ids.length ||
        ids.length > 64 ||
        ids.some((id) => typeof id !== "string" || !isPurgeSessionId(id))
      ) {
        res.writeHead(400, { "Content-Type": "text/plain" });
        res.end("invalid session IDs");
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify({ live: ids.some(liveForPurge) }));
      return;
    }
    // POST /api/maintenance/orphan-archives — drop task-index rows whose
    // session data the backend no longer has.
    //
    // Why: the desktop App's archive management can only permanently delete
    // a session the CLI store still holds. Its preview answers `not-found`
    // otherwise, and upstream has no "the bytes are already gone, drop the
    // index row" path — so a store that was rebuilt or migrated leaves rows
    // that can never be removed from the App. This route is that path.
    //
    // The decision is NOT made here: every candidate is relayed to ONE serve
    // bridge (pickSweepBridge — the store is machine-wide), which asks the
    // backend's own v4 deletion preview (`blockedReason: "not-found"` /
    // `completed` ⇒ dead). Only a `dead` verdict removes a row, and only the
    // INDEX row is removed — no bytes are touched, so this is not gated on
    // `delete.purge`. `alive` and failed verdicts keep their rows and are
    // reported back.
    //
    // `dryRun: true` returns the same count without deleting anything, and
    // `includeLive: true` widens the candidate set to visible rows as well
    // (default: archived rows, the ones the App can actually get stuck on).
    // One request covers every candidate of the scope — there is no page or
    // cap to re-issue, because a window that starts at the first row never
    // advances past a run of rows that are all alive.
    if (url.pathname === "/api/maintenance/orphan-archives" && req.method === "POST") {
      if (!authorized(req, url, token)) {
        res.writeHead(401, { "Content-Type": "text/plain" });
        res.end("unauthorized");
        return;
      }
      const body = (await readJson(req)) as { dryRun?: unknown; includeLive?: unknown } | null;
      const dryRun = body?.dryRun === true;
      const includeLive = body?.includeLive === true;
      const rows = await maintenanceTaskRows({ includeLive }, projectsDbPath);
      const dead: string[] = [];
      const kept: Array<{ id: string; reason: string }> = [];
      const skipped: Array<{ id: string; reason: string }> = [];
      const entry = rows.length > 0 ? await pickSweepBridge(rows, projectsDbPath) : undefined;
      if (rows.length > 0 && !entry) {
        for (const row of rows) skipped.push({ id: row.taskId, reason: "no serve bridge" });
      }
      for (let at = 0; entry && at < rows.length; at += ORPHAN_RELAY_CHUNK) {
        const chunk = rows.slice(at, at + ORPHAN_RELAY_CHUNK);
        const asked = new Set(chunk.map((row) => row.taskId));
        const verdicts = await relayOrphanInspection(
          entry.port,
          chunk.map((row) => ({
            sessionId: row.taskId,
            workspacePath: row.workspacePath,
          })),
        );
        if (verdicts === null) {
          for (const row of chunk) skipped.push({ id: row.taskId, reason: "bridge unreachable" });
          continue;
        }
        // Verdicts are aligned with what THIS chunk asked — an id the bridge
        // did not get from us is ignored, never acted on.
        const seen = new Set<string>();
        for (const verdict of verdicts) {
          if (!asked.has(verdict.sessionId)) continue;
          seen.add(verdict.sessionId);
          if (verdict.verdict === "dead") dead.push(verdict.sessionId);
          else kept.push({ id: verdict.sessionId, reason: verdict.reason ?? "alive" });
        }
        // A bridge that dropped candidates answered for fewer ids than asked —
        // the missing ones were never judged, so they are skipped, not removed.
        for (const row of chunk)
          if (!seen.has(row.taskId)) skipped.push({ id: row.taskId, reason: "no verdict" });
      }
      let removed = 0;
      for (let at = 0; !dryRun && at < dead.length; at += ORPHAN_RELAY_CHUNK)
        removed += await deleteTaskRows(dead.slice(at, at + ORPHAN_RELAY_CHUNK), projectsDbPath);
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(
        JSON.stringify({
          ok: true,
          dryRun,
          checked: rows.length,
          removed: dryRun ? dead.length : removed,
          kept,
          skipped,
        }),
      );
      return;
    }
    // GET /api/projects/sessions?workspacePath=… — the project's backend
    // session store (ADR-0015), including closed ones no bridge advertises.
    // Discovery stays running-scoped by design; this is the deliberate
    // "resume an old session" surface. PAGINATED (long-lived projects hold
    // dozens of sessions): ?limit= (default 20, max 200) rows newest-first,
    // ?before=<ms> resumes an older page; the answer's nextCursor (null on
    // the last page) feeds the next call. Same whitelist gate as
    // POST /api/instances (the check bounds which cwds may incubate a serve
    // bridge), then the ADR-0014 incubation ensures a serve bridge and the
    // query proxies to its loopback /sessions. The answer wraps the bridge
    // payload with the instance a list-then-load client attaches to
    // (session/load reuses the same one). `?backendKind=` (ADR-0040) names
    // the engine whose history is listed — ZCode when absent — and the bridge
    // incubated for it is that engine's relay; an engine whose agent has no
    // `session/list` answers an empty page, never an error.
    if (url.pathname === "/api/projects/sessions" && req.method === "GET") {
      if (!authorized(req, url, token)) {
        res.writeHead(401, { "Content-Type": "text/plain" });
        res.end("unauthorized");
        return;
      }
      const workspacePath = (url.searchParams.get("workspacePath") ?? "").trim();
      if (!workspacePath) {
        res.writeHead(400, { "Content-Type": "text/plain" });
        res.end("workspacePath required");
        return;
      }
      const backendKind = requestBackendKind(url.searchParams.get("backendKind"), res);
      if (backendKind === null) return;
      // Pagination forwarding: validate here so a bad page request fails
      // fast with 400 instead of surfacing as the bridge's 502.
      const pagination = new URLSearchParams();
      for (const name of ["limit", "before"]) {
        const raw = url.searchParams.get(name);
        if (raw === null) continue;
        if (!/^\d+$/.test(raw) || (name === "limit" && parseInt(raw, 10) < 1)) {
          res.writeHead(400, { "Content-Type": "text/plain" });
          res.end(`invalid ${name} — positive integer expected`);
          return;
        }
        pagination.set(name, raw);
      }
      const beforeId = url.searchParams.get("beforeId");
      if (beforeId !== null) {
        if (!/^[\w.:-]+$/.test(beforeId)) {
          res.writeHead(400, { "Content-Type": "text/plain" });
          res.end("invalid beforeId — session id expected");
          return;
        }
        pagination.set("beforeId", beforeId);
      }
      const known = await listKnownWorkspaces(projectsDbPath);
      // The create's gate (below), verbatim: the known list is fed by the ZCode
      // session store, so a directory that only ever held another engine's
      // sessions never enters it — the known list alone left such a project's
      // history unreachable while its create answered 200 (ADR-0040).
      const startable =
        isStartableDir(workspacePath) &&
        underAnyRoot(canonicalPath(workspacePath), projectRootsRealpaths());
      if (!known.some((p) => p.workspacePath === workspacePath) && !startable) {
        res.writeHead(403, { "Content-Type": "text/plain" });
        res.end("unknown project");
        return;
      }
      try {
        // The listing is the client's entry point: it browses history here and
        // then attaches/resumes into the instance id it got back, so the
        // preferred target is a bridge running the CURRENT code. A stale-only
        // workspace therefore incubates a fresh one (that is the whole point
        // of the reuse check) instead of pinning every later attach to the
        // old process. Order: fresh → incubate → any healthy (spawn failed:
        // showing history from an old bridge still beats 502ing).
        let entry = await pickServeForNewWork(workspacePath, backendKind);
        if (!entry) {
          // "serve": a background listing must not pop a terminal window
          // (ADR-0015) — only session-create does (ADR-0016). joinIncubation
          // makes concurrent listings (and a listing racing a create) share
          // one spawn instead of doubling bridges. The incubation's OWN id is
          // the target — re-looking-up with findServeInstance would name the
          // stale bridge again (it sorts oldest-first).
          try {
            const incubated = await joinIncubation(
              workspacePath,
              "serve",
              undefined,
              undefined,
              null,
              backendKind,
            );
            entry =
              instances.get(incubated.id) ??
              findServeInstances(workspacePath, backendKind).find(
                (x) => x.unhealthySince === undefined,
              );
          } catch (e) {
            warn(`hub: listing incubation failed: ${e instanceof Error ? e.message : String(e)}`);
            entry = findServeInstances(workspacePath, backendKind).find(
              (x) => x.unhealthySince === undefined,
            );
          }
        }
        if (!entry) {
          throw new Error("serve bridge did not register");
        }
        const qs = pagination.toString();
        const timeoutMs = isRelayKind(backendKind)
          ? RELAY_SESSION_LIST_TIMEOUT_MS
          : SESSION_LIST_TIMEOUT_MS;
        const payload = await fetchBridgeSessions(entry.port, qs ? `?${qs}` : "", timeoutMs);
        // The response shape is the one every client before engines read: the
        // engine is the request's own parameter, echoed nowhere.
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
        });
        res.end(
          JSON.stringify({
            workspacePath,
            instance: { id: entry.id, origin: entry.origin },
            ...(Array.isArray(payload.sessions)
              ? { sessions: payload.sessions }
              : { sessions: [] }),
            nextCursor: payload.nextCursor ?? null,
          }),
        );
      } catch (e) {
        res.writeHead(502, { "Content-Type": "text/plain" });
        res.end(e instanceof Error ? e.message : "session list failed");
      }
      return;
    }
    // POST /api/instances — create a bridge for one known project, or RESUME
    // one of its closed sessions (optional sessionId, ADR-0017). BOTH paths
    // incubate a VISIBLE interactive TUI in the user's terminal (ADR-0016 as
    // amended, macOS; ZCODE_ACP_HUB_TERMINAL=0 / headless falls back to the
    // detached `zcode-acp serve` of ADR-0014). Without a sessionId the TUI
    // starts a fresh conversation; with one — the backend store id from the
    // ADR-0015 listing — it boots straight into that session. Neither path
    // reuses a live serve bridge: the App flow always runs the history
    // listing first, which incubates a headless serve instance, and reuse
    // would mean the window can never open (the pre-amendment behaviour).
    // Desktop Presence inverts both rules (see desktopPresence below): no
    // window is coming, so the workspace's live serve bridge hosts the session
    // too, and only a workspace without one spawns — headless.
    // The hub waits for the bridge's heartbeat registration; the bridge lives
    // its own life afterwards (a terminal TUI until the window closes, a
    // serve bridge on its idle timer). Concurrent identical POSTs join one
    // in-flight incubation; a create and a resume, or two different sessions,
    // each get their own window. Accepted bound: a hub restart clears the
    // instance table, so a POST inside the bridges' ≤10s re-registration
    // window may incubate a duplicate — harmless (the extra window is
    // closable; background serve bridges dedupe by workspace elsewhere).
    // `backendKind` (ADR-0040) selects the engine — ZCode when absent. A
    // non-ZCode engine is served by a headless relay: the workspace's live one
    // of that engine is reused, else one is spawned as `serve --backend
    // <kind>`. No terminal window hosts a relay (the TUI is the ZCode
    // engine's), so both create and resume take the headless path for it.
    if (url.pathname === "/api/instances" && req.method === "POST") {
      if (!authorized(req, url, token)) {
        res.writeHead(401, { "Content-Type": "text/plain" });
        res.end("unauthorized");
        return;
      }
      const body = await readJson(req);
      const rawPath = (body as { workspacePath?: unknown } | undefined)?.workspacePath;
      const workspacePath = typeof rawPath === "string" ? rawPath.trim() : "";
      if (!workspacePath) {
        res.writeHead(400, { "Content-Type": "text/plain" });
        res.end("workspacePath required");
        return;
      }
      // Optional session resume (ADR-0017); the shape mirrors beforeId's.
      const rawSid = (body as { sessionId?: unknown } | undefined)?.sessionId;
      const resumeSid = typeof rawSid === "string" ? rawSid.trim() : "";
      if (resumeSid && !/^[\w.:-]+$/.test(resumeSid)) {
        res.writeHead(400, { "Content-Type": "text/plain" });
        res.end("invalid sessionId — session id expected");
        return;
      }
      // The engine the session runs on (ADR-0040): ZCode when absent. A
      // non-ZCode engine is served by a headless relay — the terminal surface
      // is the ZCode engine's — so below it always takes the headless path.
      const backendKind = requestBackendKind(
        (body as { backendKind?: unknown } | undefined)?.backendKind,
        res,
      );
      if (backendKind === null) return;
      const relay = isRelayKind(backendKind);
      const known = await listKnownWorkspaces(projectsDbPath);
      // The known-project list is the default whitelist; the configured
      // remote.projectRoots widen it to any existing subdirectory under a
      // root (the mobile app's browse-and-create flow). Same convenience-
      // bound caveat as GET /api/projects: the trust boundary is the token,
      // this gate only keeps fat-fingered paths out.
      const roots = projectRootsRealpaths();
      const allowed =
        known.some((p) => p.workspacePath === workspacePath) ||
        (isStartableDir(workspacePath) && underAnyRoot(canonicalPath(workspacePath), roots));
      if (!allowed) {
        res.writeHead(403, { "Content-Type": "text/plain" });
        res.end("unknown project");
        return;
      }
      // A tombstoned session is not resumable: the listing never offers it,
      // so an id arriving here comes from a stale client cache. Refusing
      // keeps the delete sticky; a BOGUS id still gets its honest window
      // (unknown ≠ deleted — isTaskDeleted is false without a row).
      if (resumeSid && (await isTaskDeleted(resumeSid, projectsDbPath))) {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("session deleted");
        return;
      }
      // Remote-close tombstone gate (ADR-0006 follow-up): `intent` separates
      // a client's own reconnect ladder ("auto" — a tab re-incubating itself
      // after its bridge left discovery) from a human picking the session
      // ("user", the default — older clients and every manual re-launch keep
      // working). Auto never resurrects a session the user closed from
      // another surface; user always may, and clears the stone so later
      // autos track the reopened truth. Ordered before the Desktop Presence
      // reuse on purpose: for an auto, closed beats any holder the stale
      // cache still names.
      const intent =
        (body as { intent?: unknown } | undefined)?.intent === "auto" ? "auto" : "user";
      if (resumeSid && intent === "auto" && isSessionClosed(backendKind, resumeSid)) {
        res.writeHead(409, { "Content-Type": "text/plain" });
        res.end("session closed");
        return;
      }
      if (resumeSid && intent === "user") {
        // Whole spelling group: the conversation is open again, so every
        // id spelling of it must stop being refused.
        clearClosedSession(backendKind, resumeSid);
      }
      // Desktop Presence (amendment to ADR-0016): the desktop app is the
      // presenting surface, so no window opens — and with no window to be the
      // feature, the pre-amendment reuse is right again: the workspace's live
      // serve bridge (the listing's, an earlier create's, an open window's)
      // hosts this session too. The client attaches and session/new-s or
      // session/loads there, exactly as it already does after a headless
      // rescue — one bridge and one backend process per project instead of
      // one per session. A resume prefers the bridge that holds the session
      // LIVE (any origin): two bridges must never load one conversation. Only
      // a workspace with no live serve bridge still spawns, headless. An
      // unhealthy-marked bridge is skipped (a dead one would fail the dial
      // and only be pruned afterwards); a stalled-but-alive one costs a
      // duplicate, the status quo before this reuse.
      const desktop = relay ? "engine" : desktopPresence(req);
      if (desktop) {
        // A resume must still land on the bridge that holds the conversation
        // LIVE, stale code or not: two bridges loading one session is a
        // double-write. Only NEW work (a create, or a resume of an idle
        // conversation) takes the staleness check. The holder is looked for
        // among THIS engine's bridges: a relay never hosts a ZCode session,
        // nor the reverse.
        const holder = resumeSid
          ? Array.from(instances.values()).find(
              (e) =>
                e.backendKind === backendKind && e.sessions.some((s) => s.sessionId === resumeSid),
            )
          : undefined;
        const live = holder ?? (await pickServeForNewWork(workspacePath, backendKind));
        if (live) {
          // warn (not log): the diary is the only place this decision is
          // observable on the detached daemon (the phone's create that
          // deliberately did NOT open a window).
          const what = resumeSid ? `resume ${resumeSid.slice(0, 8)}` : "create";
          warn(
            relay
              ? `hub: ${what} for ${workspacePath} reuses ${live.origin} bridge ${live.id} (engine ${backendKind} — no terminal surface)`
              : `hub: desktop app present (${desktop}) — ` +
                  `${what} for ${workspacePath} reuses ${live.origin} bridge ${live.id}`,
          );
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id: live.id, reused: true }));
          return;
        }
      }
      if (resumeSid) {
        // Tab title, best-effort: the App browsed this conversation through
        // the serve bridge's /sessions history, which is normally still live
        // and still holds the title. Every miss (no live instance, id beyond
        // the page, slow fetch) falls back to the project name inside
        // incubateServe — the window must never wait on this lookup.
        let tabTitle: string | undefined;
        const titleSource = relay ? undefined : findServeInstance(workspacePath);
        if (titleSource) {
          const row = await withTimeout(
            fetchBridgeSessions(titleSource.port, "?limit=200")
              .then((payload) =>
                (payload.sessions ?? []).find(
                  (s) => (s as { sessionId?: unknown }).sessionId === resumeSid,
                ),
              )
              .catch(() => undefined),
            TITLE_LOOKUP_BUDGET_MS,
          );
          tabTitle = sanitizeTabTitle((row as { title?: unknown } | undefined)?.title);
        }
        // Resume never reuses the live serve bridge: the window IS the
        // feature for MOBILE-originated resumes (the attaching client and the
        // terminal share one bridge and one backend process for the session;
        // ADR-0017). Under Desktop Presence the reuse above already answered
        // when a live bridge existed; what reaches here incubates headless
        // (the client loads the session itself after attach). A bogus id
        // still gets its honest spawn — the surface shows the load failure
        // and falls back to a fresh session, the same honesty as a window
        // that dies early (ADR-0016 §4).
        const incubation = joinIncubation(
          workspacePath,
          "resume",
          resumeSid,
          tabTitle,
          desktop,
          backendKind,
        );
        try {
          const out = await incubation;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(out));
        } catch (e) {
          res.writeHead(502, { "Content-Type": "text/plain" });
          res.end(e instanceof Error ? e.message : "serve bridge failed");
        }
        return;
      }
      // Session-create ALWAYS incubates a VISIBLE terminal TUI (ADR-0016 as
      // amended) — UNLESS Desktop Presence applies (see desktopPresence; a
      // workspace with a live bridge was already answered above, so what
      // reaches here under presence spawns headless). The App flow lists the
      // project's history first, which incubates a headless serve bridge —
      // reusing that instance (the original behaviour) meant a window could
      // NEVER open once the project was browsed, and every create ran
      // invisibly in the background. The answer is the NEW spawn's instance;
      // concurrent identical POSTs join one incubation, and the detached
      // headless serve spawn remains the fallback (no GUI / gated off / open
      // failure). Clients that want a headless attach use the listing's
      // instance id instead of this POST.
      const incubation = joinIncubation(
        workspacePath,
        "tui",
        undefined,
        undefined,
        desktop,
        backendKind,
      );
      try {
        const out = await incubation;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(out));
      } catch (e) {
        res.writeHead(502, { "Content-Type": "text/plain" });
        res.end(e instanceof Error ? e.message : "serve bridge failed");
      }
      return;
    }
    // POST /api/upgrade — a remote client may TRIGGER a staleness check but
    // never decide the restart: the hub compares its frozen running version
    // and process start time against the on-disk package.json and dist
    // mtimes, and only restarts onto code it judged newer (diskCodeIsNewer).
    if (url.pathname === "/api/upgrade" && req.method === "POST") {
      if (!authorized(req, url, token)) {
        res.writeHead(401, { "Content-Type": "text/plain" });
        res.end("unauthorized");
        return;
      }
      const check = await diskCodeIsNewer(codePaths, startedAt, hubFingerprint);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          restarting: check.newer,
          reason: check.reason,
          runningVersion: AGENT_INFO.version,
          diskVersion: check.diskVersion,
        }),
      );
      if (check.newer) {
        restartSoon(
          `hub: on-disk code is newer (${check.reason}: ${check.diskVersion ?? "rebuilt dist"}) — restarting onto it`,
        );
      }
      return;
    }
    // /api/settings/* — the ZCode configuration API (ADR-0025), served by the
    // hub itself rather than proxied. The state is machine-level (files under
    // ~/.zcode/) and no backend RPC is involved, so it works with zero bridges
    // registered — the same reason /api/quota is hub-local. The handler is the
    // SAME factory the bridge mounts on its loopback server, so the two routes
    // cannot drift apart.
    if (url.pathname.startsWith("/api/settings/")) {
      if (!authorized(req, url, token)) {
        res.writeHead(401, { "Content-Type": "text/plain" });
        res.end("unauthorized");
        return;
      }
      settingsHandler(req, res);
      return;
    }
    // /api/instances/{id}/settings/... — the per-instance form, proxied to that
    // bridge's loopback mount. Semantics are identical (same factory); the
    // instance form exists so a client that is already addressing one bridge
    // keeps a single base URL.
    const settingsMatch = url.pathname.match(/^\/api\/instances\/([^/]+)(\/settings\/.*)$/);
    if (settingsMatch) {
      if (!authorized(req, url, token)) {
        res.writeHead(401, { "Content-Type": "text/plain" });
        res.end("unauthorized");
        return;
      }
      const entry = instances.get(settingsMatch[1]!);
      if (!entry) {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("unknown instance");
        return;
      }
      // A relay engine mounts no settings routes of its own; its workflow
      // family is answered here so old clients read an empty state (ADR-0040).
      if (answerWithoutWorkflows(res, req, entry, settingsMatch[2]!, url.search)) return;
      relayToBridge(req, res, entry.port, settingsMatch[2]! + url.search);
      return;
    }
    // /api/instances/{id}/backend/restart — the documented spelling of the
    // backend restart (ADR-0025 §needs-restart). It is a bridge-side operation
    // with no settings state of its own, so the documented URL omits the
    // /settings/ segment; map it onto the bridge's /settings/backend/restart
    // rather than making clients guess which prefix carries it.
    const restartMatch = url.pathname.match(/^\/api\/instances\/([^/]+)\/backend\/restart$/u);
    if (restartMatch && req.method === "POST") {
      if (!authorized(req, url, token)) {
        res.writeHead(401, { "Content-Type": "text/plain" });
        res.end("unauthorized");
        return;
      }
      const entry = instances.get(restartMatch[1]!);
      if (!entry) {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("unknown instance");
        return;
      }
      relayToBridge(req, res, entry.port, "/settings/backend/restart");
      return;
    }
    // /api/instances/{id}/fs/... and /status — byte-level proxy to the
    // instance's loopback file/status endpoint (ADR-0004, ADR-0005). The hub
    // routes by instance id only; sessionId, path semantics, and scope checks
    // stay in the bridge.
    const fsMatch = url.pathname.match(/^\/api\/instances\/([^/]+)(\/fs\/.*|\/status)$/);
    if (fsMatch && (req.method === "GET" || req.method === "HEAD")) {
      if (!authorized(req, url, token)) {
        res.writeHead(401, { "Content-Type": "text/plain" });
        res.end("unauthorized");
        return;
      }
      const entry = instances.get(fsMatch[1]!);
      if (!entry) {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("unknown instance");
        return;
      }
      const upstream = httpGet(
        { host: "127.0.0.1", port: entry.port, path: fsMatch[2]! + url.search },
        (up) => {
          // Strip hop-by-hop headers; Node re-frames the proxied body.
          const headers = { ...up.headers };
          delete headers["transfer-encoding"];
          delete headers.connection;
          res.writeHead(up.statusCode ?? 502, headers);
          up.pipe(res);
        },
      );
      upstream.on("error", () => {
        if (res.headersSent) res.destroy();
        else {
          res.writeHead(502, { "Content-Type": "text/plain" });
          res.end("bridge unreachable");
        }
      });
      req.on("close", () => upstream.destroy());
      return;
    }
    // POST /api/instances/{id}/shutdown — the remote "close the session
    // window" gesture (ADR-0016/0017). For a TUI-incubated instance it tears
    // the whole window tree down (see the tuiPid note below); for a headless
    // serve bridge it kills just the bridge. Only instances this hub (or a
    // remote app via it) brought up may be killed — a serve-origin bridge or
    // any incubation-nonce carrier. An editor-origin bridge without a nonce
    // lives inside the user's editor; killing it would take the editor's
    // agent connection down, so those are refused (403).
    const shutdownMatch = url.pathname.match(/^\/api\/instances\/([^/]+)\/shutdown$/);
    if (shutdownMatch && req.method === "POST") {
      req.resume(); // no body — drain so the client connection closes cleanly
      if (!authorized(req, url, token)) {
        res.writeHead(401, { "Content-Type": "text/plain" });
        res.end("unauthorized");
        return;
      }
      const entry = instances.get(shutdownMatch[1]!);
      if (!entry) {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("unknown instance");
        return;
      }
      if (entry.origin !== "serve" && !entry.nonce) {
        res.writeHead(403, { "Content-Type": "text/plain" });
        res.end("instance was not incubated remotely (editor bridge) — refusing shutdown");
        return;
      }
      // Retirement BEFORE the kill (ADR-0006 hardening, 2026-10-29): the
      // remote shutdown gesture is "close everything this instance hosts",
      // not just "kill the pid". Killing alone leaves no retirement memory
      // anywhere, and an auto reconnect ladder re-incubates the workspace and
      // resurrects what the user closed — the same hole the durable close
      // record fixed for per-session close (2026-10-28), reached via the
      // shutdown route old clients still use. Relay the bridge's own close
      // route per advertised session ({force:true} — the gesture is "end
      // it", so an in-flight turn is cancelled instead of refusing), which
      // runs discovery retirement, the durable close record, and the
      // session_closed fan-out (martty drops its tab cleanly), and answers
      // EVERY id spelling of each conversation. A wedged or older bridge
      // falls back to hub-side stamps on the advertised spelling; the
      // tombstone still 409s the auto resume ladder, and the idempotent
      // durable write below covers bridges that predate the record.
      const advertisedSids = entry.sessions
        .map((s) => s.sessionId)
        .filter((sid) => typeof sid === "string" && sid.length > 0);
      if (advertisedSids.length > 0) {
        const relays = await Promise.all(
          advertisedSids.map(async (sid) => (await relayShutdownClose(entry.port, sid)) ?? [sid]),
        );
        const spellings = [...new Set(relays.flat())];
        stampClosedSession(entry.backendKind, spellings);
        recordClosedSessionIds(spellings, entry.backendKind);
        log(
          `hub: instance ${entry.id} shutdown — retired ${advertisedSids.length} session(s), ` +
            `${spellings.length} id spelling(s) stamped`,
        );
      }
      // TUI-incubated instance: the registered bridge is only the LEAF of the
      // window's tree (cli → martty → bridge); killing it alone leaves the
      // terminal window alive on a dead-agent error page (observed live
      // 2026-09-19: shutdown 200'd, the window stayed). tuiPid — the
      // incubation script's $$, exec'd into the CLI — names the whole tree:
      // the group signal covers session-leader terminals (Terminal.app), the
      // direct signals tear tab-hosted launches (Ghostty/Warp, where the
      // group ESRCHs) via tui.ts's SIGTERM forward to martty. Mirrors
      // terminateAfterFlush in session-close-endpoint.ts. Headless serve
      // bridges (no tuiPid) keep the plain bridge kill — they have no tree.
      const tuiPid =
        entry.tuiPid !== undefined &&
        Number.isInteger(entry.tuiPid) &&
        entry.tuiPid > 1 &&
        entry.tuiPid !== process.pid
          ? entry.tuiPid
          : undefined;
      const directPids = [...(tuiPid !== undefined ? [tuiPid] : []), entry.pid].filter(
        (pid, i, all) =>
          Number.isInteger(pid) && pid > 1 && pid !== process.pid && all.indexOf(pid) === i,
      );
      if (tuiPid !== undefined) {
        try {
          process.kill(-tuiPid, "SIGTERM");
          log(`hub: instance ${entry.id} shutdown — SIGTERM to TUI process group ${tuiPid}`);
        } catch {
          // Tab-hosted launch: the group ESRCHs — the direct pids below
          // still tear the tree down.
        }
      }
      if (directPids.length === 0) {
        res.writeHead(409, { "Content-Type": "text/plain" });
        res.end(`instance has no killable pid (${entry.pid})`);
        return;
      }
      for (const pid of directPids) {
        try {
          process.kill(pid, "SIGTERM");
          log(`hub: instance ${entry.id} (pid ${pid}) shut down from remote`);
        } catch (e) {
          // ESRCH = already gone (e.g. the tree died with an earlier signal);
          // anything else is a real failure to report.
          if ((e as NodeJS.ErrnoException).code !== "ESRCH") {
            warn(
              `hub: shutdown of instance ${entry.id} (pid ${pid}) failed: ` +
                `${e instanceof Error ? e.message : String(e)}`,
            );
            res.writeHead(500, { "Content-Type": "text/plain" });
            res.end("kill failed");
            return;
          }
        }
      }
      instances.delete(entry.id);
      idleSince = null; // re-arm the idle clock on membership change
      log(`hub: instance ${entry.id} (pid ${entry.pid}) shut down from remote`);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    // POST /api/instances/{id}/sessions/{sid}/close|rename|delete|archive|unarchive
    // — the remote HTTP write surface (ADR-0006, ADR-0039 B9): forward-and-
    // relay to the bridge's loopback route. The hub still routes by instance
    // id only; semantics (running guard / discovery retirement, title
    // validation + pinning + broadcast, delete tombstoning + live refusal,
    // the archive flag) stay in the bridge. Any request body pipes through
    // untouched.
    const sessionOpMatch = url.pathname.match(
      /^\/api\/instances\/([^/]+)\/sessions\/([^/]+)\/(close|rename|delete|archive|unarchive)$/,
    );
    if (sessionOpMatch && req.method === "POST") {
      const [, instId, sid, op] = sessionOpMatch;
      if (!authorized(req, url, token)) {
        res.writeHead(401, { "Content-Type": "text/plain" });
        res.end("unauthorized");
        return;
      }
      const entry = instances.get(instId!);
      if (!entry) {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("unknown instance");
        return;
      }
      const upstream = httpRequest(
        {
          host: "127.0.0.1",
          port: entry.port,
          path: `/sessions/${sid}/${op}`,
          method: "POST",
        },
        (up) => {
          const headers = { ...up.headers };
          delete headers["transfer-encoding"];
          delete headers.connection;
          res.writeHead(up.statusCode ?? 502, headers);
          if ((op !== "close" && op !== "archive" && op !== "unarchive") || up.statusCode !== 200) {
            up.pipe(res);
            return;
          }
          // Close-200 and archive-200: tee the (tiny) JSON body to learn
          // EVERY spelling of the conversation — the bridge answers
          // {ok, sessionIds}; older bridges without the field fall back to
          // the requested sid alone. The tombstone and the cached-entry drop
          // then cover the whole group, so an auto ladder is refused
          // whichever spelling it quotes (alias vs backend id) and the
          // listing stops offering the conversation, not one spelling of it.
          // An archive is retired like a close — an archived conversation
          // must not be resurrected by a reconnect ladder either.
          const chunks: Buffer[] = [];
          up.on("data", (chunk: Buffer) => chunks.push(chunk));
          up.on("end", () => {
            let spellings = [sid!];
            try {
              const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
                sessionIds?: unknown;
              };
              if (Array.isArray(body.sessionIds)) {
                const extra = body.sessionIds.filter(
                  (s): s is string => typeof s === "string" && s.length > 0 && s !== sid,
                );
                if (extra.length > 0) spellings = [sid!, ...extra];
              }
            } catch {
              // non-JSON body — the requested sid alone (conservative)
            }
            if (op === "unarchive") {
              // The conversation is open again: no tombstone may outlive it.
              for (const s of spellings) clearClosedSession(entry.backendKind, s);
              res.end(Buffer.concat(chunks));
              return;
            }
            stampClosedSession(entry.backendKind, spellings);
            const cached = instances.get(instId!);
            if (cached) {
              instances.set(instId!, {
                ...cached,
                sessions: cached.sessions.filter((s) => !spellings.includes(s.sessionId)),
              });
            }
            res.end(Buffer.concat(chunks));
          });
        },
      );
      upstream.on("error", () => {
        if (res.headersSent) res.destroy();
        else {
          res.writeHead(502, { "Content-Type": "text/plain" });
          res.end("bridge unreachable");
        }
      });
      // Abort the upstream only when the CLIENT side dies mid-response.
      // `req`'s own 'close' fires once the (usually empty) body is drained —
      // typically BEFORE the relayed response finishes writing — so keying on
      // it resets the bridge socket on every request (ECONNRESET → 502).
      res.on("close", () => {
        if (!res.writableEnded) upstream.destroy();
      });
      // Relay any request body through (close sends none, rename carries the
      // JSON title — chunked, since the hub does not forward headers).
      req.pipe(upstream);
      return;
    }
    // POST /api/instances/{id}/push/test — the push-channel verification route
    // (push-backend-requirements §7): strip the instance prefix, forward the
    // /push/test suffix to the bridge's loopback endpoint. Same
    // forward-and-relay shape as the session close/rename block above; the hub
    // parses no body and holds no push state.
    const pushMatch = url.pathname.match(/^\/api\/instances\/([^/]+)\/(push\/test)$/);
    if (pushMatch && req.method === "POST") {
      const [, instId, suffix] = pushMatch;
      if (!authorized(req, url, token)) {
        res.writeHead(401, { "Content-Type": "text/plain" });
        res.end("unauthorized");
        return;
      }
      const entry = instances.get(instId!);
      if (!entry) {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("unknown instance");
        return;
      }
      const upstream = httpRequest(
        {
          host: "127.0.0.1",
          port: entry.port,
          path: `/${suffix}`,
          method: "POST",
        },
        (up) => {
          const headers = { ...up.headers };
          delete headers["transfer-encoding"];
          delete headers.connection;
          res.writeHead(up.statusCode ?? 502, headers);
          up.pipe(res);
        },
      );
      upstream.on("error", () => {
        if (res.headersSent) res.destroy();
        else {
          res.writeHead(502, { "Content-Type": "text/plain" });
          res.end("bridge unreachable");
        }
      });
      res.on("close", () => {
        if (!res.writableEnded) upstream.destroy();
      });
      req.pipe(upstream);
      return;
    }
    if (
      (url.pathname === "/api/register" || url.pathname === "/api/unregister") &&
      req.method === "POST"
    ) {
      const body = await readJson(req);
      if (!body || typeof body.token !== "string" || !tokenEquals(body.token, token)) {
        res.writeHead(401, { "Content-Type": "text/plain" });
        res.end("unauthorized");
        return;
      }
      const id = typeof body.id === "string" ? body.id : "";
      if (!id) {
        res.writeHead(400, { "Content-Type": "text/plain" });
        res.end("missing id");
        return;
      }
      if (url.pathname === "/api/register") {
        const bridgePort = typeof body.port === "number" ? body.port : 0;
        const sessions = validSessions(body.sessions);
        if (!(bridgePort >= 1 && bridgePort <= 65535) || !sessions) {
          res.writeHead(400, { "Content-Type": "text/plain" });
          res.end("invalid register payload");
          return;
        }
        // Which engine this bridge serves (ADR-0040). Taken as reported — the
        // hub routes on it but never second-guesses a bridge — and ZCode for
        // a bridge that sends none: every bridge older than the field is one.
        const backendKind =
          typeof body.backendKind === "string" && body.backendKind ? body.backendKind : ZCODE_KIND;
        const prev = instances.get(id);
        const capability = queuedPurgeCapability(body, backendKind);
        const unsupported = prev?.unsupportedQueuedPurgeGeneration;
        const pid = typeof body.pid === "number" ? body.pid : 0;
        const reportedStart =
          typeof body.startedAt === "number" && Number.isFinite(body.startedAt)
            ? body.startedAt
            : undefined;
        const sameBridge =
          prev?.port === bridgePort &&
          prev?.pid === pid &&
          (reportedStart === undefined || reportedStart === prev.startedAt);
        // A fresh entry drops any unhealthySince probe mark — a bridge alive
        // enough to heartbeat is alive, whatever its port did during a stall.
        instances.set(id, {
          id,
          port: bridgePort,
          pid,
          // The registrant's own start time when it sends one, else the hub's
          // clock. The sender knows its real boot instant; the hub's `Date.now()`
          // is skewed by however long the register took to arrive, and a bridge
          // whose first register is slow (a cold provider sync) would look NEWER
          // than a bridge that actually started after it. That ordering is
          // load-bearing: it is the tie-break when two bridges advertise the
          // same session with the same updatedAt, and the winner is the one
          // clients attach to. A re-registration keeps the first value seen.
          startedAt: reportedStart ?? (sameBridge ? prev.startedAt : Date.now()),
          workspace: typeof body.workspace === "string" ? body.workspace : "",
          sessions,
          lastSeen: Date.now(),
          origin: parseOrigin(body.origin),
          backendKind,
          ...capability,
          ...legacyPurgeLiveness(backendKind, capability.purgeLiveSessionIds, sessions),
          ...(unsupported !== undefined &&
            sameBridge &&
            (capability.queuedPurgeBackendGeneration ?? 0) <= unsupported && {
              unsupportedQueuedPurgeGeneration: unsupported,
            }),
          // Incubation correlation (ADR-0016/0017); absent for hand-started
          // bridges. A re-registration (heartbeat) refreshes it — a bridge's
          // nonce never changes, so this is inert in practice.
          ...(typeof body.nonce === "string" && body.nonce ? { nonce: body.nonce } : {}),
          ...(typeof body.tuiPid === "number" && Number.isInteger(body.tuiPid) && body.tuiPid > 1
            ? { tuiPid: body.tuiPid }
            : {}),
          // Code identity for the reuse staleness check
          // (bridgeRunsStaleCode). A
          // re-registration refreshes it: the value is frozen in the bridge's
          // process, so it only ever changes when the process does.
          ...(typeof body.version === "string" ? { version: body.version } : {}),
          ...(typeof body.codeFingerprint === "string"
            ? { codeFingerprint: body.codeFingerprint }
            : {}),
        });
        // A registration advertising a tombstoned session again is fresh
        // evidence the session is genuinely alive (a client resumed it and
        // the bridge re-advertised) — clear the stone so later autos are not
        // refused off stale history. Guarded by the heartbeat TTL: a
        // heartbeat already in flight when the close landed can still carry
        // the sid from a pre-close snapshot, and that must NOT clear the
        // stone the close just stamped. The clear is per GROUP: a
        // re-advertised spelling revives the whole conversation, so every
        // spelling of it stops being refused.
        for (const s of sessions) {
          const entry = closedSessions.get(sessionKey(backendKind, s.sessionId));
          if (entry && Date.now() - entry.closedAt > HEARTBEAT_TIMEOUT_MS) {
            clearClosedSession(backendKind, s.sessionId);
          }
        }
      } else {
        instances.delete(id);
        idleSince = null; // re-arm the idle clock on membership change
      }
      hubPurge.kick();
      // Self-upgrade: a bridge with a strictly NEWER VERSION just registered,
      // so this process is stale. Reply first (the bridge re-spawns the hub
      // from its own dist when it sees `restarting`), then exit.
      //
      // Content fingerprints are deliberately NOT a vote signal: a hash has
      // no ordering (a lexically-higher fingerprint can be OLDER code), and
      // the hub's respawn source is not guaranteed to be the voting bridge's
      // dist — differing fingerprints could only ever produce a
      // non-converging restart loop (observed live: a coexisting dist voted
      // every respawned hub stale, ~5s churn, all instances wiped).
      // Fingerprint comparison belongs to /api/upgrade ONLY, where the
      // comparison target is the DISK a respawn would load — self-negating
      // by construction.
      //
      // Cooldown: a fresh hub ignores stale votes for the first minute. If
      // the respawn race ever produces another same-age hub, this breaks the
      // loop — at most one restart per STALE_VOTE_COOLDOWN_MS.
      const newerVersion =
        typeof body.version === "string" && compareVersions(body.version, AGENT_INFO.version) > 0;
      const cooledDown = Date.now() - startedAt > staleVoteCooldownMs;
      const stale = url.pathname === "/api/register" && newerVersion && cooledDown;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(stale ? { ok: true, restarting: true } : { ok: true }));
      if (stale) {
        restartSoon(
          `hub: bridge ${body.version} is newer than hub ${AGENT_INFO.version} — restarting to upgrade`,
        );
      } else if (url.pathname === "/api/register" && newerVersion && !cooledDown) {
        log("hub: newer-bridge vote ignored (restart cooldown after a recent restart)");
      }
      return;
    }
    // Same-origin web client (opt-in webDir): mounted AFTER every existing
    // route, so API/WS precedence is untouched. Unauthenticated by design —
    // public frontend bytes; the bearer token remains the /api/* boundary.
    // Static hits deliberately never touch idleSince: a configured webDir
    // must not by itself keep the idle-retire clock from firing.
    if (webRoot !== null && (req.method === "GET" || req.method === "HEAD")) {
      if (await serveStatic(webRoot, url.pathname, req.method ?? "GET", res)) return;
    }
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("not found");
  }

  function startProxy(client: WebSocket, bridge: WebSocket): void {
    const pair = { client, bridge };
    proxyPairs.add(pair);
    // Both legs start pong-responsive; the pinger below re-arms them.
    pongResponsive.add(client);
    pongResponsive.add(bridge);
    client.on("pong", () => pongResponsive.add(client));
    bridge.on("pong", () => pongResponsive.add(bridge));
    // Desktop Presence (amendment to ADR-0016): watch the client's frames
    // until the connection's `initialize` shows up (always the FIRST frame —
    // see initializeClientName) and record whether this pair is the desktop
    // client. Removed at the first decodable frame either way; teardown drops
    // the pair, so presence ends with the connection.
    const watchClientIdentity = (data: RawData, isBinary: boolean): void => {
      if (isBinary) return; // ACP frames are text; the SDK drops binary ones
      const name = initializeClientName(data);
      if (name === undefined) return;
      client.removeListener("message", watchClientIdentity);
      if (name === DESKTOP_CLIENT_NAME) {
        desktopPairs.add(pair);
        // warn (not log): debug-only stderr is invisible under the detached
        // daemon — the diary line is how presence is confirmed in production.
        warn(
          "hub: desktop client connected — new remote sessions incubate headless (Desktop Presence)",
        );
      }
    };
    client.on("message", watchClientIdentity);
    const teardown = (): void => {
      if (!proxyPairs.delete(pair)) return;
      desktopPairs.delete(pair);
      client.close();
      bridge.close();
    };
    // Forward with the frame's binary flag intact: `ws.send(buffer)` defaults
    // to a BINARY frame, and the SDK's WS server drops non-text frames.
    const forward =
      (to: WebSocket) =>
      (data: RawData, isBinary: boolean): void => {
        if (to.readyState === WebSocket.OPEN) to.send(data, { binary: isBinary });
      };
    client.on("message", forward(bridge));
    bridge.on("message", forward(client));
    client.on("close", teardown);
    client.on("error", teardown);
    bridge.on("close", teardown);
    bridge.on("error", teardown);
  }

  // Prune instances whose bridge stopped heartbeating (crash or Zed exit).
  const pruner = setInterval(
    () => {
      const now = Date.now();
      for (const [id, entry] of instances) {
        if (now - entry.lastSeen > heartbeatTimeoutMs) {
          instances.delete(id);
          idleSince = null;
          log(`hub: pruned instance ${id} (heartbeat timeout)`);
        }
      }
    },
    Math.min(heartbeatTimeoutMs / 2, 5_000),
  );
  pruner.unref();
  timers.push(pruner);

  // Keepalive pings on both legs — tunnels (notably Cloudflare) drop idle WS.
  // Pong supervision: a ping alone keeps NAT mappings warm but never detects a
  // dead peer — a phone whose TCP was silently cut (sleep, network change)
  // stays readyState OPEN forever, and every proxied session/update is sent
  // into the void while the app waits for updates that never come (observed
  // 2026-09: app showed a stale transcript until a manual refresh reconnected
  // and replayed). Standard ws keepalive: mark unresponsive on each ping, let
  // the pong re-mark responsive, terminate after one full interval with no
  // pong. terminate (not close) fires the proxy pair's teardown — the bridge
  // leg drops too, and the client's reconnect walks the full session/load
  // replay instead of resuming a zombie link.
  const pongResponsive = new WeakSet<WebSocket>();
  const pinger = setInterval(() => {
    for (const { client, bridge } of proxyPairs) {
      for (const ws of [client, bridge]) {
        if (ws.readyState !== WebSocket.OPEN) continue;
        if (pongResponsive.has(ws)) {
          pongResponsive.delete(ws);
          ws.ping();
        } else {
          log("hub: proxy leg missed a keepalive pong — terminating (dead peer)");
          ws.terminate();
        }
      }
    }
  }, pingIntervalMs);
  pinger.unref();
  timers.push(pinger);

  // Idle exit: with nothing registered and nobody proxied for idleExitMs, the
  // hub checks whether remote access is STILL enabled (live config re-read) —
  // enabled means stay resident (a phone must be able to create/resume at any
  // time, even with zero local bridges); disabled means retire, and the next
  // bridge re-spawns the hub on demand (see endpoint.ts).
  const idleCheck = setInterval(
    () => {
      if (instances.size > 0 || proxyPairs.size > 0 || hubPurge.hasWork) {
        idleSince = null;
        return;
      }
      if (idleSince === null) idleSince = Date.now();
      if (Date.now() - idleSince >= idleExitMs) {
        if (stayAlive()) {
          log("hub: idle with no instances, but remote is still enabled — staying resident");
          idleSince = Date.now();
          return;
        }
        log("hub: idle for too long with no instances and remote disabled — exiting");
        clearInterval(idleCheck);
        void close().finally(() => onIdleExit?.());
      }
    },
    Math.min(idleExitMs / 4, 10_000),
  );
  idleCheck.unref();
  timers.push(idleCheck);

  async function close(): Promise<void> {
    hubPurge.close();
    for (const t of timers) clearInterval(t);
    for (const { client, bridge } of proxyPairs) {
      client.terminate();
      bridge.terminate();
    }
    proxyPairs.clear();
    terminalRelay.close();
    wss.close();
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  return new Promise<HubHandle>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      // port 0 binds an ephemeral port — report the actual one (used by tests).
      const addr = server.address();
      const bound = typeof addr === "object" && addr !== null ? addr.port : port;
      boundPort = bound;
      // A restarting predecessor's registry (hub-handoff.ts): these bridges
      // are alive, they merely have not heartbeated yet.
      let restored = 0;
      for (const handed of takeHubHandoff(bound)) {
        const sessions = validSessions(handed.sessions);
        if (!sessions) continue;
        instances.set(handed.id, {
          ...handed,
          sessions,
          lastSeen: Date.now(),
          ...legacyPurgeLiveness(handed.backendKind, handed.purgeLiveSessionIds, sessions),
        });
        restored++;
      }
      // warn (not log): the daemon's stderr is null in production — the
      // diary line is the only record of when/where a hub came up.
      warn(
        `hub: listening on ${host}:${bound} (instances: ${instances.size}` +
          `${restored > 0 ? `, ${restored} restored from the restarting hub` : ""})`,
      );
      // The Antigravity section's first answer costs a process start (about
      // 4.5 s): pay for it here, where nobody is waiting, rather than on the
      // hub's first quota request.
      void antigravityUsageStats();
      hubPurge.kick();
      resolve({ port: bound, close });
    });
  });
}
