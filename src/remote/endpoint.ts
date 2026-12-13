/**
 * Loopback ACP endpoint + hub registration for remote access.
 *
 * When ZCODE_ACP_REMOTE is enabled, the bridge serves the SAME AgentApp that
 * handles the stdio editor connection on a loopback HTTP/WebSocket endpoint
 * (SDK AcpServer transport). Each remote connection gets its own JSON-RPC id
 * space; fan-out to all clients is handled by the broadcast registry, not
 * here. This endpoint is intentionally NOT exposed to the network — the hub
 * (`zcode-acp hub`) is the single public entry and proxies into it.
 *
 * The bridge also registers itself with the hub (spawning one if none is
 * listening) and re-registers every 10s as a heartbeat carrying fresh session
 * summaries. Everything here is best-effort: any failure warns and disables
 * the remote side without touching the stdio link.
 */

import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";

import type { AgentConnector } from "@agentclientprotocol/sdk/experimental/v2";
import { AcpServer } from "@agentclientprotocol/sdk/experimental/server";
import {
  createNodeHttpHandler,
  createNodeWebSocketUpgradeHandler,
} from "@agentclientprotocol/sdk/experimental/node";
import { WebSocketServer } from "ws";
import { isArchivedSession } from "../archive-store.js";

import { packageLaunch } from "../runtime.js";
import { packageFile } from "../standalone.js";
import type { ZcodeAcpServer } from "../server.js";
import { AGENT_INFO, log, warn } from "../utils.js";
import type { AdvertisedSession, RemoteBridgeTarget } from "./bridge-target.js";
import { readCodeFingerprint } from "./code-fingerprint.js";
import { createFileHandler } from "./file-endpoint.js";
import { envWithLoginShell } from "./login-shell-env.js";
import { archiveZcodeSession, createSessionArchiveHandler } from "./session-archive-endpoint.js";
import { createSessionCloseHandler, retireSession } from "./session-close-endpoint.js";
import {
  createQueuedPurgeHandler,
  createSessionDeleteHandler,
  deleteZcodeSession,
} from "./session-delete-endpoint.js";
import { createOrphanArchiveHandler, inspectSessionLiveness } from "./orphan-archive-endpoint.js";
import { purgeQueuedZcodeSession } from "./purge-executor.js";
import { createPushTestHandler } from "./push-test-endpoint.js";
import {
  createSessionListHandler,
  listZcodeHistory,
  liveZcodeSids,
} from "./session-list-endpoint.js";
import { createSessionRenameHandler, renameZcodeSession } from "./session-rename-endpoint.js";
import { createSettingsHandler } from "./settings-endpoint.js";
import { collectStatus, createStatusHandler, runningZcodeSids } from "./status-endpoint.js";
import type { RemoteConfig } from "./config.js";

/** How often the bridge re-registers with the hub (also the heartbeat). */
const HEARTBEAT_MS = 10_000;

/**
 * How long a heartbeat may wait for the discovery refresh before it registers
 * with the previous list. A healthy `collectSessions` takes ~100-300ms; the
 * cap only bites on a stalled one, where waiting further would push the
 * register past the hub's 30s TTL. The in-flight refresh keeps running and
 * its result rides the next heartbeat.
 */
const REFRESH_WAIT_MS = 1_500;

/** Resolve after `ms`, without pinning the event loop (the heartbeat is unref'd). */
function sleepUnref(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  });
}

/**
 * This process's boot instant, in epoch ms.
 *
 * Captured once at module load and read through `uptime()` rather than sampled
 * with `Date.now()` at first register: `Date.now()` there measures when the
 * register ARRIVED, not when the bridge started, and the gap is exactly what
 * makes two bridges' start order ambiguous (see the register payload).
 */
const processStartTime = Date.now() - process.uptime() * 1000;
/** Minimum spacing between hub spawn attempts (avoids spawn storms). */
const SPAWN_THROTTLE_MS = 60_000;
/** Cap for the 401-spawn backoff ladder (starts at SPAWN_THROTTLE_MS, doubles). */
const AUTH_SPAWN_MAX_BACKOFF_MS = 10 * 60_000;
/** Max ports probed above ZCODE_ACP_REMOTE_PORT before giving up. */
const MAX_PORT_PROBES = 100;

export interface RemoteEndpointHandle {
  /** Actual loopback port the endpoint bound (may differ from config). */
  port: number;
  purgePending?(): boolean;
  stopPurgeAdmission?(): void;
  /** Stop the endpoint and unregister from the hub (best-effort). */
  stop(): Promise<void>;
}

/** Probe one loopback port; false = taken or otherwise unusable. */
function tryListen(server: Server, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => resolve(true));
  });
}

/**
 * Session summaries for the hub's discovery API. Two gates, in the user's
 * words: the conversation must be CURRENTLY RUNNING, and it must be
 * ACCESSIBLE through the bridge that lists it.
 *
 * - Running: membership comes only from this bridge's live registrations
 *   (`sessionSummaries` with `hasActivity`) — open editor tabs and remote
 *   attachments that ran a turn. The backend store also holds every retired
 *   conversation of the project (dozens of same-titled test runs included),
 *   so deriving membership from `session/list` floods the list with
 *   duplicates; the list only ENRICHES members with the store's authoritative
 *   title and a cross-bridge updatedAt (which also steers the hub's dedupe
 *   toward the instance actually driving the session).
 * - Accessible: every member is a registered acp→zcode mapping here, so a
 *   remote `session/load` resolves and resumes it on demand. Lazy
 *   placeholders without a backend session never ran a turn and stay
 *   invisible — except REMOTE-created ones (`remoteCreatedSessions`), which
 *   the phone must see in its active list right after creating them (for as
 *   long as the hosting CLI bridge lives).
 *
 * Advertised ids are the ACP session ids the EDITOR uses (placeholder ids,
 * stable across bridges via Zed's own storage and the durable alias store) —
 * NOT raw backend session ids. A remote client that attaches under the same
 * id as the editor tab shares the conversation's notification stream, so
 * turns driven from either side stream live to both; advertising backend ids
 * instead silently split the two views (Zed stopped seeing remote-driven
 * turns). Sessions known here only under a backend id (no placeholder) are
 * advertised under that backend id — still loadable via pass-through resume.
 * Bridges of the same project derive the same id for the same conversation,
 * which is what lets the hub dedupe across instances.
 *
 * A failed `session/list` degrades to summaries-only so a backend hiccup
 * never blanks the discovery list.
 */
export async function collectSessions(server: ZcodeAcpServer): Promise<AdvertisedSession[]> {
  // zcodeSid → freshest live entry (an editor tab and a remote attachment
  // can hold two acpSids for the same conversation).
  const live = new Map<string, { sessionId: string; title?: string; updatedAt: number }>();
  const running = runningZcodeSids(server);
  for (const [acpSid, summary] of server.sessionSummaries) {
    if (!summary.hasActivity) continue;
    const zcodeSid = server.resolveSid(acpSid);
    if (!zcodeSid) continue; // pure placeholder — no backend session behind it
    const prev = live.get(zcodeSid);
    if (prev && summary.updatedAt <= prev.updatedAt) continue;
    live.set(zcodeSid, {
      sessionId: acpSid,
      ...(summary.title !== undefined ? { title: summary.title } : {}),
      updatedAt: summary.updatedAt,
    });
  }
  // Remote-created conversations with zero turns: a phone has no editor-side
  // session storage, so the ACTIVE list must show its own fresh session at
  // once. Visibility is bound to the CLI bridge that hosts it (the in-memory
  // set dies with the process): the window closing ends the empty session's
  // list presence, while the phone app sleeping/reconnecting does not — the
  // bridge keeps heartbeating either way. Still-pure placeholders only —
  // once the first turn materializes it, the loop above takes over under the
  // zcodeSid key and the skips here prevent a duplicate row. Locally minted
  // placeholders stay invisible.
  const advertised = new Set(Array.from(live.values(), (s) => s.sessionId));
  for (const acpSid of server.remoteCreatedSessions) {
    if (server.resolveSid(acpSid)) continue; // materialized — covered above
    if (advertised.has(acpSid)) continue;
    const summary = server.sessionSummaries.get(acpSid);
    live.set(acpSid, { sessionId: acpSid, updatedAt: summary?.updatedAt ?? Date.now() });
  }

  const backend = server.backend;
  if (backend && !backend.isDead && live.size > 0) {
    try {
      // The backend filters by workspace server-side (verified live: a bogus
      // path returns zero sessions).
      const cwd = server.projectCwd();
      const resp = await backend.request(
        server.nextId(),
        "session/list",
        { workspace: { workspacePath: cwd, workspaceKey: cwd } },
        10_000,
      );
      if (!resp.error) {
        const sessions =
          (
            (resp.result ?? {}) as {
              sessions?: Array<{
                sessionId?: string;
                title?: string;
                updatedAt?: unknown;
              }>;
            }
          ).sessions ?? [];
        for (const s of sessions) {
          if (!s.sessionId) continue;
          const cur = live.get(s.sessionId);
          if (!cur) continue; // not running here — the store entry is history
          // The store is the title authority (adoptStoredTitle reads it) and
          // its updatedAt moves when ANY bridge drives the session. The
          // advertised id stays the local acpSid the entry was keyed under.
          const storeTitle = typeof s.title === "string" && s.title ? s.title : undefined;
          const title = storeTitle ?? cur.title;
          live.set(s.sessionId, {
            sessionId: cur.sessionId,
            ...(title !== undefined ? { title } : {}),
            updatedAt: Math.max(cur.updatedAt, toMillis(s.updatedAt)),
          });
        }
      }
    } catch {
      /* best-effort: keep summaries-only values */
    }
  }

  // `status` rides along on every heartbeat so /api/instances carries a
  // coarse running indicator without a per-instance status round-trip
  // (heartbeat granularity: up to 10s stale; /status serves it live).
  return (
    Array.from(live.entries())
      // Archived conversations stay out of discovery until unarchived (ADR-0039 B9).
      .filter(([zcodeSid]) => !isArchivedSession(zcodeSid))
      .sort(([, a], [, b]) => b.updatedAt - a.updatedAt)
      .map(([zcodeSid, s]) => ({ ...s, status: running.has(zcodeSid) ? "running" : "idle" }))
  );
}

/** session/list timestamps: ms epoch (observed) or ISO string (defensive). */
function toMillis(v: unknown): number {
  if (typeof v === "number") return v;
  if (typeof v === "string") {
    const t = Date.parse(v);
    if (!Number.isNaN(t)) return t;
  }
  return 0;
}

async function postJson(url: string, body: unknown, timeoutMs = 3000): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
}

/**
 * The ZCode Bridge's view of {@link RemoteBridgeTarget} (ADR-0040): every hook
 * wraps an endpoint function this layer already owns, so `ZcodeAcpServer`
 * itself carries no remote-layer surface.
 */
export function zcodeBridgeTarget(server: ZcodeAcpServer): RemoteBridgeTarget {
  return {
    backendKind: server.backendKind,
    clients: server.clients,
    sessionCwds: server.sessionCwds,
    workspaceLabel: () => server.workspaceLabel(),
    collectAdvertisedSessions: () => collectSessions(server),
    collectSessionStatuses: () => collectStatus(server).sessions,
    closeSession: (sessionId, opts) => retireSession(server, sessionId, opts),
    archiveSession: (sessionId, archive) => archiveZcodeSession(server, sessionId, archive),
    listHistorySessions: (query) => listZcodeHistory(server, query),
    renameSession: (sessionId, title) => renameZcodeSession(server, sessionId, title),
    deleteSession: (sessionId, opts, checkLive) =>
      deleteZcodeSession(server, sessionId, opts.purge, checkLive),
    purgeQueuedSession: (request, checkLive) => {
      if (!checkLive)
        return Promise.resolve({ kind: "store_unavailable", error: "hub liveness unavailable" });
      return purgeQueuedZcodeSession(
        server,
        request,
        server.serveMode ? process.cwd() : server.projectCwd(),
        checkLive,
      );
    },
    queuedPurgeGeneration: () => server.backendGeneration,
    collectPurgeLiveSessionIds: () => [...liveZcodeSids(server)],
    inspectSessions: (items) => inspectSessionLiveness(server, items),
  };
}

export interface BridgeEndpointOptions {
  /**
   * Loopback `/settings*` handler. The ZCode bridge passes its settings API
   * (ADR-0025); a bridge that serves none leaves the routes unmounted (404).
   */
  settingsHandler?: (req: IncomingMessage, res: ServerResponse) => void;
}

/**
 * Start the loopback endpoint and hub registration for any bridge kind. Never
 * throws — failures warn and leave the bridge running stdio-only. `agent` is
 * the protocol router (both faces, ADR-0039) in production; tests pass a bare
 * app.
 */
export async function startBridgeEndpoint(
  target: RemoteBridgeTarget,
  agent: AgentConnector,
  config: RemoteConfig,
  options: BridgeEndpointOptions = {},
): Promise<RemoteEndpointHandle | null> {
  const acpServer = new AcpServer({ agent });
  const acpHttpHandler = createNodeHttpHandler(acpServer);
  const wss = new WebSocketServer({ noServer: true });
  const upgradeHandler = createNodeWebSocketUpgradeHandler(acpServer, wss);
  const fileHandler = createFileHandler(target);
  const statusHandler = createStatusHandler(target);
  const settingsHandler = options.settingsHandler;
  const sessionCloseHandler = createSessionCloseHandler(target);
  const sessionArchiveHandler = createSessionArchiveHandler(target, true);
  const sessionUnarchiveHandler = createSessionArchiveHandler(target, false);
  const pushTestHandler = createPushTestHandler();
  // Capability-gated routes (ADR-0040): mounted only for an engine that
  // advertises the operation — otherwise the path falls through to 404.
  const sessionRenameHandler = target.renameSession ? createSessionRenameHandler(target) : null;
  // This is a registry precheck, not a reservation against future activity.
  // The guarded backend execute still verifies runtime presence and revision.
  const checkPurgeLive = async (ids: readonly string[]): Promise<boolean> => {
    for (let at = 0; at < ids.length; at += 64) {
      const reply = await fetch("http://127.0.0.1:" + config.hubPort + "/api/projects/purge-live", {
        method: "POST",
        headers: {
          authorization: "Bearer " + config.token,
          "content-type": "application/json",
        },
        body: JSON.stringify({ ids: ids.slice(at, at + 64) }),
        signal: AbortSignal.timeout(3000),
      });
      const value = (await reply.json()) as { live?: unknown } | null;
      if (!reply.ok || typeof value?.live !== "boolean")
        throw new Error("hub liveness unavailable");
      if (value.live) return true;
    }
    return false;
  };
  let purgeRelays = 0;
  let acceptingPurges = true;
  async function trackPurge<T>(run: () => Promise<T>): Promise<T> {
    purgeRelays++;
    try {
      return await run();
    } finally {
      purgeRelays--;
    }
  }
  const sessionDeleteHandler = target.deleteSession
    ? createSessionDeleteHandler(
        {
          ...target,
          deleteSession: async (id, opts, check) => {
            if (!opts.purge) return target.deleteSession!(id, opts, check);
            if (!acceptingPurges) return { code: 503, body: "bridge shutting down" };
            return trackPurge(() => target.deleteSession!(id, opts, check));
          },
        },
        checkPurgeLive,
      )
    : null;
  const queuedPurgeHandler = target.purgeQueuedSession
    ? createQueuedPurgeHandler(
        (request) =>
          acceptingPurges
            ? trackPurge(() => target.purgeQueuedSession!(request, checkPurgeLive))
            : Promise.resolve({ kind: "store_unavailable", error: "bridge shutting down" }),
        config.token,
      )
    : null;
  const orphanArchiveHandler = target.inspectSessions ? createOrphanArchiveHandler(target) : null;
  const sessionListHandler = createSessionListHandler(target);

  const httpServer = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    const closeMatch = path.match(/^\/sessions\/([^/]+)\/close$/);
    const archiveMatch = path.match(/^\/sessions\/([^/]+)\/(archive|unarchive)$/);
    const renameMatch = path.match(/^\/sessions\/([^/]+)\/rename$/);
    const deleteMatch = path.match(/^\/sessions\/([^/]+)\/delete$/);
    const queuedPurgeMatch = path.match(/^\/sessions\/([^/]+)\/purge-queued$/);
    // Settings lives under a prefix so the routes above stay unambiguous, and
    // so the hub can strip the same prefix when it re-serves them (ADR-0025).
    if (path === "/acp") acpHttpHandler(req, res);
    else if (settingsHandler && path.startsWith("/settings")) settingsHandler(req, res);
    else if (path === "/push/test") pushTestHandler(req, res);
    else if (path.startsWith("/fs/")) fileHandler(req, res);
    else if (path === "/status") statusHandler(req, res);
    else if (closeMatch) sessionCloseHandler(req, res, closeMatch[1]!);
    else if (archiveMatch)
      (archiveMatch[2] === "archive" ? sessionArchiveHandler : sessionUnarchiveHandler)(
        req,
        res,
        archiveMatch[1]!,
      );
    else if (renameMatch && sessionRenameHandler) {
      sessionRenameHandler(req, res, renameMatch[1]!);
    } else if (deleteMatch && sessionDeleteHandler) {
      sessionDeleteHandler(req, res, deleteMatch[1]!);
    } else if (queuedPurgeMatch && queuedPurgeHandler) {
      queuedPurgeHandler(req, res, queuedPurgeMatch[1]!);
    } else if (path === "/sessions/orphan-archives" && orphanArchiveHandler) {
      orphanArchiveHandler(req, res);
    } else if (path === "/sessions") sessionListHandler(req, res);
    else {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("not found");
    }
  });
  httpServer.on("upgrade", (req, socket, head) => {
    const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (path === "/acp") upgradeHandler(req, socket, head);
    else socket.destroy();
  });

  // Port scan: several Zed windows spawn several bridges, each takes the next
  // free port starting at ZCODE_ACP_REMOTE_PORT.
  let port = 0;
  for (let probe = 0; probe < MAX_PORT_PROBES; probe++) {
    if (await tryListen(httpServer, config.bridgePort + probe)) {
      port = config.bridgePort + probe;
      break;
    }
  }
  if (!port) {
    warn(
      `remote: no free loopback port in ${config.bridgePort}..${config.bridgePort + MAX_PORT_PROBES - 1} — remote disabled`,
    );
    wss.close();
    return null;
  }
  // The listener must not keep the process alive on its own (ADR-0001: the
  // bridge's lifetime follows the stdio editor, not remote clients).
  httpServer.unref();
  httpServer.on("error", (e) => warn(`remote: endpoint error: ${e.message}`));
  log(`remote: ACP endpoint listening on 127.0.0.1:${port}/acp`);

  // ---- hub registration (heartbeat loop) ----
  const instanceId = String(process.pid);
  let stopped = false;
  let authRejected = false;
  // 401-spawn schedule: an independent ladder from the unreachable-path
  // throttle, because a mixed-token fleet can keep the mismatched hub alive
  // indefinitely (its own bridges keep re-registering) — every spawn before
  // that hub dies is a lost port race, so the attempts back off to a cap.
  let nextAuthSpawnAt = 0;
  let authSpawnBackoffMs = SPAWN_THROTTLE_MS;
  // Last non-2xx/non-401 register status we warned about (once per stretch).
  let unexpectedStatus: number | null = null;
  let spawnThrottledUntil = 0;

  // The incubated TUI tree this bridge belongs to (ZCODE_ACP_TUI_CLI_PID —
  // the .command script's $$, exec'd into the CLI): lets the hub's instance
  // shutdown tear the whole window down, not just this leaf bridge. Serve
  // origin only — an editor bridge inheriting the var from a TUI-launched
  // shell must never name another tree.
  const tuiPidRaw = Number.parseInt((process.env.ZCODE_ACP_TUI_CLI_PID ?? "").trim(), 10);
  const tuiPid =
    config.origin === "serve" && Number.isInteger(tuiPidRaw) && tuiPidRaw > 1
      ? tuiPidRaw
      : undefined;

  // Read ONCE, at startup: this is the code this process is running, and it
  // must not drift if a rebuild lands while the bridge lives — that drift is
  // exactly what the hub's reuse check needs to see.
  const processCodeFingerprint = readCodeFingerprint();

  const payload = (sessions: AdvertisedSession[]) => ({
    token: config.token,
    id: instanceId,
    port,
    pid: process.pid,
    // This process's own boot instant, for the hub's session-dedupe tie-break.
    // The hub would otherwise stamp its `Date.now()` at first register, which
    // is skewed by however long that first register took to arrive — a bridge
    // whose cold start is slow (provider sync) would rank as NEWER than a
    // bridge that really started after it, and win a session the other is
    // driving. A heartbeat re-registration carries the same value, so the
    // ranking is stable across the bridge's whole life.
    startedAt: processStartTime,
    workspace: target.workspaceLabel(),
    sessions,
    // "editor" (stdio bridge) or "serve" (headless, hub-spawned, ADR-0014):
    // lets the hub dedupe headless instances per workspace and label them.
    origin: config.origin,
    // Engine kind, fixed for this bridge process at startup (ADR-0040). A hub
    // that does not know the field ignores it.
    backendKind: target.backendKind,
    ...(target.purgeQueuedSession && {
      queuedPurgeVersion: 1,
      queuedPurgeBackendGeneration: target.queuedPurgeGeneration?.(),
      purgeLiveSessionIds: target.collectPurgeLiveSessionIds?.(),
    }),
    ...(tuiPid !== undefined ? { tuiPid } : {}),
    // Hub-incubation correlation (ADR-0016/0017): the hub generates a nonce
    // per spawn and matches its registration poll against it — several
    // incubations can race for one workspace, and without this one's poll
    // could claim another's bridge. Bridges started by hand carry none.
    ...(process.env.ZCODE_ACP_SPAWN_NONCE ? { nonce: process.env.ZCODE_ACP_SPAWN_NONCE } : {}),
    // Lets the hub detect that it is older than this bridge and restart
    // itself (we then re-spawn it from this dist — see registerOnce).
    version: AGENT_INFO.version,
    // Frozen code identity of THIS process, for the hub's reuse staleness
    // check: a bridge whose fingerprint differs from the dist on disk is
    // running other code than a fresh spawn would load, so new sessions must
    // not be routed to it (`bridgeRunsStaleCode` in hub-server.ts). Null on a
    // build without the fingerprint step — the hub then falls back to version/mtime.
    ...(processCodeFingerprint ? { codeFingerprint: processCodeFingerprint } : {}),
  });

  const spawnHub = async (): Promise<void> => {
    try {
      // The hub entry of this package — the compiled executable when this
      // launch may use one, else dist/bin/hub.js on disk.
      const launch = packageLaunch(
        packageFile("dist/bin/hub.js", fileURLToPath(new URL("../bin/hub.js", import.meta.url))),
      );
      // The hub is detached and long-lived; it spawns the terminal windows,
      // serve bridges and (through them) the backends. If IT starts with a
      // bare launchd PATH, every one of those inherits it and a remotely
      // opened session cannot find the user's toolchain — so complete the
      // environment here, once, at the root of the tree. Awaited (async probe)
      // so this bridge's own event loop never freezes for the probe's timeout.
      const shellEnv = await envWithLoginShell();
      const child = spawn(launch.command, launch.args, {
        detached: true,
        // Surface the daemon's stderr through the bridge's diagnostics — a
        // detached "ignore" pipe silently eats startup failures.
        stdio: ["ignore", "ignore", "pipe"],
        env: {
          ...shellEnv,
          ...launch.env,
          ZCODE_ACP_HUB_PORT: String(config.hubPort),
          ZCODE_ACP_HUB_HOST: config.hubHost,
          ZCODE_ACP_REMOTE_TOKEN: config.token,
        },
      });
      child.stderr?.on("data", (d: Buffer) => {
        for (const line of d.toString().split("\n")) {
          if (line.trim()) warn(`remote: hub: ${line}`);
        }
      });
      // Spawn failures (ENOENT when run from src without a build) arrive as an
      // async 'error' event — without a listener Node crashes the bridge.
      child.once("error", (e) => {
        warn(`remote: hub spawn failed: ${e.message}`);
      });
      child.unref();
      log(`remote: spawned hub on port ${config.hubPort} (pid ${child.pid})`);
    } catch (e) {
      warn(`remote: hub spawn failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  // Last-good session list: an unexpected collectSessions failure must not
  // blank the discovery payload, so we keep advertising the previous one.
  let lastSessions: AdvertisedSession[] = [];
  // Single-flight guard for the discovery refresh. The heartbeat MUST NOT wait
  // on it: collectSessions awaits a backend `session/list` (10s cap), and a
  // busy backend holds that RPC for the whole wait — the register POST then
  // slips past the hub's 30s TTL, the instance is pruned, and every WS
  // upgrade for it answers "unknown instance" until a register lands again
  // (observed 2026-10-21: a serve bridge stuck 2.5+ min mid-turn). The
  // heartbeat races a bounded wait against the in-flight refresh and sends
  // the previous list when it loses; discovery staleness is harmless (the hub
  // re-reads live state through /api/instances?probe=1 and session/load).
  let refreshing: Promise<void> | null = null;
  let refreshedOnce = false;
  const refreshSessions = (): Promise<void> => {
    if (refreshing) return refreshing;
    refreshing = (async () => {
      try {
        lastSessions = await target.collectAdvertisedSessions();
      } catch {
        /* keep lastSessions */
      } finally {
        refreshedOnce = true;
        refreshing = null;
      }
    })();
    return refreshing;
  };

  const registerOnce = async (): Promise<void> => {
    if (stopped) return;
    // Discovery refresh, decoupled from the register itself. Skipped while
    // token-rejected: the payload would be refused anyway, so keep advertising
    // lastSessions until a hub accepts us again.
    //
    // Only the FIRST registration (nothing advertised yet) waits, and only for
    // a bounded moment; every later heartbeat registers at once with the
    // previous list while the refresh runs in the background — its result
    // rides the next heartbeat. A backend-busy collectSessions (it awaits a
    // `session/list` with a 10s cap) must never delay a heartbeat past the
    // hub's 30s TTL: that prunes the instance, and every WS upgrade for it
    // answers "unknown instance" until a register lands again (observed
    // 2026-10-21: a serve bridge stuck 2.5+ min mid-turn).
    if (!authRejected) {
      if (refreshedOnce) {
        void refreshSessions();
      } else {
        await Promise.race([refreshSessions(), sleepUnref(REFRESH_WAIT_MS)]);
      }
    }
    try {
      const res = await postJson(
        `http://127.0.0.1:${config.hubPort}/api/register`,
        payload(lastSessions),
      );
      if (res.status === 401) {
        // Token mismatch — typically the token was rotated while this bridge
        // (or the running hub) kept the old value. Never poison permanently:
        // keep heartbeating so the bridge heals the moment a hub with a
        // matching token answers, and spawn a replacement hub carrying OUR
        // token. While a mismatched hub still holds the port the spawn loses
        // the singleton race and exits; once that hub stops answering (it
        // idle-exits once no bridge can register with it) the next spawn
        // installs one that accepts us. Spawn spacing backs off to the cap —
        // see nextAuthSpawnAt above.
        if (!authRejected) {
          authRejected = true;
          warn(
            "remote: hub rejected the token (401) — registration keeps retrying; " +
              "a replacement hub is spawned (with backoff) until one accepts this token",
          );
        }
        if (Date.now() >= nextAuthSpawnAt) {
          nextAuthSpawnAt = Date.now() + authSpawnBackoffMs;
          authSpawnBackoffMs = Math.min(authSpawnBackoffMs * 2, AUTH_SPAWN_MAX_BACKOFF_MS);
          void spawnHub();
          const retry = setTimeout(() => void registerOnce(), 1500);
          retry.unref();
        }
        return;
      }
      if (res.ok) {
        if (authRejected) {
          authRejected = false;
          // Fresh ladder for any future rejection stretch — BOTH the backoff
          // and the next-spawn timestamp, or the next stretch's first 401
          // would inherit the old schedule and skip its own replacement
          // spawn for up to the 10min cap.
          authSpawnBackoffMs = SPAWN_THROTTLE_MS;
          nextAuthSpawnAt = 0;
          log("remote: hub registration recovered after 401 rejection");
        }
        unexpectedStatus = null;
      } else if (unexpectedStatus !== res.status) {
        // Neither 2xx nor 401 — e.g. the port is held by a non-hub service.
        // Without this the endpoint would be silently dead; warn once per
        // stretch so the 10s heartbeat can't spam it.
        unexpectedStatus = res.status;
        warn(`remote: hub answered registration with unexpected status ${res.status}`);
      }
      // Version handshake: the hub saw a newer bridge and is exiting. It is
      // gone by now (it exits ~0.5s after replying) — re-spawn it from THIS
      // dist (the upgraded code) and re-register. Throttled like the spawn
      // below so a hub that keeps answering `restarting` can't loop us.
      if (res.ok) {
        const body = (await res.json().catch(() => null)) as { restarting?: boolean } | null;
        if (body?.restarting) {
          log("remote: hub is older than this bridge — respawning upgraded hub");
          const respawn = setTimeout(() => {
            if (stopped || authRejected) return;
            if (Date.now() < spawnThrottledUntil) return;
            spawnThrottledUntil = Date.now() + SPAWN_THROTTLE_MS;
            void spawnHub();
            const retry = setTimeout(() => void registerOnce(), 1500);
            retry.unref();
          }, 2000);
          respawn.unref();
        }
      }
    } catch {
      // Hub unreachable: (re)spawn it, throttled so a failing spawn can't
      // storm, then retry registration shortly after the daemon warms up
      // instead of waiting a full heartbeat cycle.
      if (Date.now() >= spawnThrottledUntil) {
        spawnThrottledUntil = Date.now() + SPAWN_THROTTLE_MS;
        void spawnHub();
        const retry = setTimeout(() => void registerOnce(), 1500);
        retry.unref();
      }
    }
  };

  void registerOnce();
  const heartbeat = setInterval(() => void registerOnce(), HEARTBEAT_MS);
  heartbeat.unref();

  return {
    port,
    purgePending: () => purgeRelays > 0,
    stopPurgeAdmission: () => {
      acceptingPurges = false;
    },
    async stop(): Promise<void> {
      acceptingPurges = false;
      stopped = true;
      clearInterval(heartbeat);
      try {
        await postJson(
          `http://127.0.0.1:${config.hubPort}/api/unregister`,
          { token: config.token, id: instanceId },
          1500,
        );
      } catch {
        // Hub gone or unreachable — its heartbeat TTL will drop us anyway.
      }
      for (const client of wss.clients) client.terminate();
      wss.close();
      await acpServer.close().catch(() => undefined);
      httpServer.closeAllConnections?.();
      httpServer.close();
    },
  };
}

/**
 * Start the loopback endpoint and hub registration for a ZCode bridge: the
 * generic endpoint over {@link zcodeBridgeTarget}, plus the settings API.
 */
export function startRemoteEndpoint(
  server: ZcodeAcpServer,
  agent: AgentConnector,
  config: RemoteConfig,
): Promise<RemoteEndpointHandle | null> {
  return startBridgeEndpoint(zcodeBridgeTarget(server), agent, config, {
    settingsHandler: createSettingsHandler(server),
  });
}
