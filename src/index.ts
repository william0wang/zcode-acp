#!/usr/bin/env node

/**
 * Entry point: wire the ZcodeAcpServer to a stdio ACP stream.
 *
 * The ACP SDK provides `ndJsonStream(output, input)` which frames newline-
 * delimited JSON-RPC over a pair of web streams. We convert Node's stdin/
 * stdout to web streams and hand them off. Everything else (request/response
 * correlation, param validation, AbortSignal plumbing) is handled by the SDK.
 *
 * Invoked directly (`node dist/index.js`) or via the Unified CLI's `server`
 * subcommand / the `zcode-acp-server` bin alias (both resolve to `dist/cli.js`).
 */

import { Readable, Writable } from "node:stream";

import {
  agentProtocolRouter,
  type AgentConnector,
  type AgentProtocolRouter,
} from "@agentclientprotocol/sdk/experimental/v2";
import type * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import * as acp from "@agentclientprotocol/sdk/unstable";
import { z } from "zod";

import { accountUsageStatsViaHub } from "./handlers/account.js";
import { authenticate } from "./handlers/authenticate.js";
import { installCrashGuards } from "./crash-guards.js";
import {
  cancel,
  finishSessionMenu,
  listSessions,
  loadSession,
  newSession,
  prompt,
  resumeSession,
  setConfigOptionHandler,
} from "./handlers/session.js";
import {
  cancelBackgroundTask,
  compact,
  forkV1,
  goal,
  setMode,
  setModel,
  setThoughtLevel,
} from "./handlers/extensions.js";
import { echoUserPromptToOthers, sendAvailableCommandsDeferred } from "./handlers/io.js";
import { pendingBackgroundWork } from "./handlers/pending-background-work.js";
import { loadEarlier } from "./handlers/replay.js";
import { editUserMessage, retryTurn } from "./handlers/rewind.js";
import { steering } from "./handlers/steering.js";
import { resendPendingInteractions } from "./handlers/server-requests.js";
import { v1SessionParams } from "./config/client-mcp-servers.js";
import { loadPluginCommands } from "./config/plugin-commands.js";
import { loadSkillCommands } from "./config/skill-discovery.js";
import { filterWorkflowCommands } from "./config/workflow-gate.js";
import { isRelayKind, resolveBackendKind } from "./engines/registry.js";
import { trackConnections, trackV2Connections } from "./remote/broadcast.js";
import { parseRemoteConfig } from "./remote/config.js";
import {
  startRemoteEndpoint,
  zcodeBridgeTarget,
  type RemoteEndpointHandle,
} from "./remote/endpoint.js";
import { hasPendingPurgeExecution } from "./remote/purge-executor.js";
import { EngineRouter } from "./relay/engine-router.js";
import { runRelay } from "./relay/run.js";
import { handOver } from "./runtime.js";
import { messages } from "./i18n.js";
import { ZcodeAcpServer } from "./server.js";
import { AGENT_INFO, SLASH_COMMANDS, log, warn } from "./utils.js";
import { buildV2App } from "./v2/app.js";
import { armQuotaResumeWatchdog, hasQuotaResumePendingForCwd } from "./workflow/quota-resume.js";

/**
 * Build the full slash-command list: static bridge commands + dynamic plugin
 * commands + discovered skills. Called once at startup (nothing changes
 * mid-session). Deduplicates by name — static commands take priority, then
 * plugins, then skills.
 */
function buildAllCommands() {
  const pluginCommands = loadPluginCommands();
  const skillCommands = loadSkillCommands();
  // Localize the static commands' descriptions (names/hints stay as-is —
  // they are tokens); plugin/skill descriptions come from their own sources.
  const m = messages();
  const seen = new Set<string>(SLASH_COMMANDS.map((c) => c.name));
  const merged: Array<{ name: string; description: string; input?: { hint: string } }> = [
    ...SLASH_COMMANDS.map((c) => ({
      ...c,
      description: m.slashCommandDescriptions[c.name] ?? c.description,
    })),
  ];
  for (const c of [...pluginCommands, ...skillCommands]) {
    if (!seen.has(c.name)) {
      seen.add(c.name);
      merged.push(c);
    }
  }
  return merged;
}

export async function main(): Promise<void> {
  // Crash guards FIRST: any later async task that rejects without a catch
  // must warn, not kill the process (the whole editor window dies with us).
  installCrashGuards();
  // Remote config is parsed BEFORE the server exists: a hub-incubated serve
  // bridge arrives with ZCODE_ACP_REMOTE_PIN_CWD=1, and the pin
  // must hold from the very first session/new — not from the endpoint start.
  const remoteConfigEarly = parseRemoteConfig();
  // stdout is the outbound channel to the client; stdin is inbound.
  const outbound = Writable.toWeb(process.stdout);
  const inbound = Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>;

  const server = new ZcodeAcpServer({ serveMode: remoteConfigEarly?.pinCwd === true });
  // The Universal Entry (ADR-0040): a thread bound to another engine with
  // `/engine:<short>` before its first message is routed to a hosted relay of
  // that engine; every other thread reaches the ZCode engine untouched. The
  // stdio connection alone — product clients (WS, V2) pick an engine when
  // they create a thread and never see the command.
  const engineRouter = new EngineRouter({
    hooks: {
      cwd: () => server.projectCwd(),
      retireOnEngine: (sessionId) =>
        zcodeBridgeTarget(server).closeSession(sessionId, { force: true }),
    },
  });
  const stream = engineRouter.wrap(acp.ndJsonStream(outbound, inbound));

  // Load all commands once at startup (they don't change mid-session).
  const allCommands = buildAllCommands();

  log(
    `starting ${AGENT_INFO.name} ${AGENT_INFO.version}, ACP protocol v${acp.PROTOCOL_VERSION} + v2`,
  );

  // Remote access handle (null unless ZCODE_ACP_REMOTE is enabled and the
  // loopback endpoint came up). Declared before shutdown so signal handlers
  // always see the initialized binding.
  let remoteHandle: RemoteEndpointHandle | null = null;

  // Graceful shutdown: ensure the zcode subprocess group is reaped on signal,
  // stdin close (Zed disconnect), or backend death (so no orphans survive).
  // Zed force-kills the bridge on reconnect; without this the SIGTERM handler
  // wouldn't run close() and the detached zcode process group would persist.
  let shuttingDown = false;
  const shutdown = async (reason: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    remoteHandle?.stopPurgeAdmission?.();
    log(`shutting down (${reason})`);
    // Terminal records for in-flight background tasks BEFORE the remote
    // endpoint closes — afterwards the WS/stdio clients are gone and the
    // records could not be delivered (#194).
    await server.emitBackgroundTaskShutdownRecords();
    // Stop the remote endpoint (bounded by its 1.5s unregister timeout);
    // the hub's heartbeat TTL also prunes us if this doesn't complete.
    if (remoteHandle) await remoteHandle.stop();
    // Each hosted relay shuts itself down on the signal, reaping its agent.
    engineRouter.stop();
    if (server.backend) await server.backend.close();
    process.exit(0);
  };
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
    process.on(sig, () => void shutdown(sig));
  }
  // Zed disconnects by closing the bridge's stdin.
  process.stdin.on("close", () => void shutdown("stdin closed"));
  // Backend reader died (zcode subprocess exited) — bridge is useless without it.
  const backendDeathInterval = setInterval(() => {
    if (server.backend?.isDead) void shutdown("backend dead");
  }, 2000);
  backendDeathInterval.unref();

  const faces = buildProtocolRouter(server, allCommands);

  // Quota auto-resume watchdog: waits out usage caps and continues quota-
  // stopped workflow runs. Scans only on an already-live backend, never
  // spawns one; alive for the process lifetime.
  armQuotaResumeWatchdog(server);

  // Register broadcast tracking BEFORE connect so the stdio connection is
  // captured, then wire the stdio transport. The router (both faces) is later
  // shared with the remote WS endpoint.
  trackConnections(faces.v1, server.clients);
  trackV2Connections(faces.v2, server.clients);
  faces.router.connect(stream);

  // Remote access (opt-in via ENV): serve the same faces on a loopback WS/HTTP
  // endpoint and register with the machine-level hub. Failures warn and leave
  // the stdio link untouched.
  if (remoteConfigEarly) {
    remoteHandle = await startRemoteEndpoint(server, faces.router, remoteConfigEarly);
  }
}

/** The two faces and the router that picks one per connection (ADR-0039). */
export interface ProtocolFaces {
  router: AgentConnector;
  v1: acp.AgentApp;
  v2: v2.AgentApp;
}

/**
 * One router over the two faces: a connection's face is chosen by its
 * `initialize` (external editors speak V1, the app's own clients V2). Since
 * SDK 2.13.1 the router negotiates a REPEATED `initialize` again, until the
 * client sends any other request: a connection that re-initializes with the
 * other version moves to that face, and the retired face's connection closes
 * by itself (`trackConnections` / `trackV2Connections`, remote/broadcast.ts),
 * so both registries follow the move.
 */
export function buildProtocolRouter(
  server: ZcodeAcpServer,
  allCommands: ReturnType<typeof buildAllCommands>,
): ProtocolFaces {
  const v1 = buildV1App(server, allCommands);
  const v2 = buildV2App(server, allCommands);
  const router: AgentProtocolRouter = agentProtocolRouter().withV1(v1).withV2(v2);
  return { router, v1, v2 };
}

/**
 * The V1 ACP method surface (spec + ZCode extensions), shared verbatim by the
 * stdio server (`main`) and the headless serve bridge (`runHeadless`) — one
 * build, two transports. Its behavior is an invariant of the V2 work:
 * external editors stay on it (ADR-0039).
 */
export function buildV1App(
  server: ZcodeAcpServer,
  allCommands: ReturnType<typeof buildAllCommands>,
) {
  // Exposed for the gate-aware menu catch-up (resendMenuAfterGateSettled in
  // handlers/session.ts) — a cold bridge's menu snapshot predates the verdict.
  server.allCommands = allCommands;
  /** Passthrough params parser for the ZCode-specific extension methods. */
  const extParams = z.object({ sessionId: z.string() }).passthrough();
  // session/new, resume, load and fork take `mcpServers`, and both its
  // spellings are the bridge's to parse (config/client-mcp-servers.ts): the
  // SDK's 2.12.0 schema dropped the SDK 1.x one every V1 client written
  // against it sends. The rest of each request keeps the SDK's own required
  // fields.
  const newSessionParams = v1SessionParams({ cwd: z.string() });
  const resumeSessionParams = v1SessionParams({ sessionId: z.string(), cwd: z.string() });
  const forkSessionParams = v1SessionParams({ sessionId: z.string() });

  return (
    acp
      .agent({ name: AGENT_INFO.name })
      .onRequest("initialize", (ctx) => server.initialize(ctx.params, ctx.client))
      // Spec auth method (#344): Xcode calls it on sign-in; without a handler
      // it answered -32601. Readiness check only — the bridge never takes
      // editor-side credentials (see handlers/authenticate.ts).
      .onRequest("authenticate", (ctx) => authenticate(ctx.params))
      .onRequest("session/new", newSessionParams, async (ctx) => {
        const writes: Promise<void>[] = [];
        const result = await newSession(
          server,
          ctx.params as acp.NewSessionRequest,
          ctx.client,
          writes,
        );
        // Holder bookkeeping (ADR-0039 B5): a V2 session/close stops the work
        // only when no connection of either face still holds the conversation.
        server.clients.attach(ctx.client, result.sessionId);
        // A concurrent close must see this holder even under alias lock contention.
        await finishSessionMenu(server, result.sessionId, result, writes);
        for (const sid of server.sessionAliases(result.sessionId)) {
          sendAvailableCommandsDeferred(
            server.clients,
            sid,
            filterWorkflowCommands(server, allCommands),
          );
        }
        return result;
      })
      .onRequest("session/list", (ctx) => listSessions(server, ctx.params))
      .onRequest("session/resume", resumeSessionParams, async (ctx) => {
        const params = ctx.params as acp.ResumeSessionRequest;
        // Replays target the REQUESTING connection only (ctx.client, not the
        // broadcast proxy): a replay is per-client rendering state, and
        // fanning it out appends the whole history to every OTHER attached
        // client's transcript at the bottom — the "replay disorder" report
        // (editor + app sharing one bridge through the hub). Live turn
        // updates keep fanning out via prompt()'s broadcast cx.
        const writes: Promise<void>[] = [];
        const result = await resumeSession(server, params, ctx.client, writes);
        server.clients.attach(ctx.client, params.sessionId);
        await finishSessionMenu(server, params.sessionId, result, writes);
        for (const sid of server.sessionAliases(params.sessionId)) {
          sendAvailableCommandsDeferred(
            server.clients,
            sid,
            filterWorkflowCommands(server, allCommands),
          );
        }
        // A client that (re)connects catches up via resume/load; any interaction
        // request still waiting for an answer is re-sent to it so a question
        // fired while it was offline becomes answerable there.
        resendPendingInteractions(server, ctx.client, params.sessionId);
        return result;
      })
      .onRequest("session/load", resumeSessionParams, async (ctx) => {
        const params = ctx.params as acp.LoadSessionRequest;
        // Targeted replay — see the session/resume comment above.
        const writes: Promise<void>[] = [];
        const result = await loadSession(server, params, ctx.client, { aliasWrites: writes });
        server.clients.attach(ctx.client, params.sessionId);
        await finishSessionMenu(server, params.sessionId, result, writes);
        for (const sid of server.sessionAliases(params.sessionId)) {
          sendAvailableCommandsDeferred(
            server.clients,
            sid,
            filterWorkflowCommands(server, allCommands),
          );
        }
        resendPendingInteractions(server, ctx.client, params.sessionId);
        return result;
      })
      // Tail-replay pagination (non-standard; Proposal 0001) — params stay
      // top-level because the parser below is ours, unlike spec methods where
      // bridge extensions must ride in `_meta.zcode`.
      // Targeted replay — see the session/resume comment above.
      .onRequest(
        "session/load_earlier",
        z
          .object({ sessionId: z.string(), before: z.string(), limit: z.number().optional() })
          .passthrough(),
        (ctx) => loadEarlier(server, ctx.params, ctx.client),
      )
      // Account-level plan quota for remote clients (non-standard; Proposal
      // 0002). Pull-only, no session required; errors carry the failure kind in
      // `data.kind` so clients can hide the quota UI. Hub-first: converge on
      // the hub's cached /api/quota when remote is on, local query otherwise.
      .onRequest("account/usage_stats", z.object({}).passthrough(), () => accountUsageStatsViaHub())
      .onRequest("session/prompt", (ctx) => {
        // Mirror the user's message to every other client before the turn
        // starts — the prompting client renders it locally, the others only
        // ever see the agent's output.
        echoUserPromptToOthers(server, ctx.client, ctx.params);
        server.clients.attach(ctx.client, ctx.params.sessionId);
        // JSON-RPC requests always carry a non-null id; the SDK types it as the
        // wider JsonRpcId, hence the narrowing cast.
        return prompt(
          server,
          ctx.params,
          server.clients.broadcast(),
          ctx.requestId as number | string,
          ctx.client,
        );
      })
      .onRequest("session/set_config_option", (ctx) =>
        setConfigOptionHandler(server, ctx.params, server.clients.broadcast()),
      )
      // ZCode-specific extensions (non-standard ACP methods). Use a passthrough
      // zod parser so all param fields survive into the handler.
      // session/steer, session/rewind, session/rewindCascade were removed in
      // zcode app-server 0.16+ (steer/rewind moved to the v4 conversation API);
      // the bridge dropped its passthroughs accordingly. Steer came back over
      // v4 sendText (#352, `_session/steering`); rewind comes back as
      // edit-and-resend / regenerate over v4 editUserQuery / retryTurn
      // (handlers/rewind.ts), capability-gated by `_meta.zcode.rewind`.
      // session/fork is the one entry here that is also an ACP draft method:
      // its request takes the draft's params and its response the draft's shape.
      // `mcpServers` is parsed here exactly as session/new's, and the passthrough
      // keeps the bridge extension params (`target`, `checkpointId`).
      .onRequest("session/fork", forkSessionParams, async (ctx) => {
        const writes: Promise<void>[] = [];
        const result = await forkV1(
          server,
          ctx.params as acp.ForkSessionRequest,
          ctx.client,
          writes,
        );
        server.clients.attach(ctx.client, result.sessionId);
        await finishSessionMenu(server, result.sessionId, result, writes);
        for (const sid of server.sessionAliases(result.sessionId)) {
          sendAvailableCommandsDeferred(
            server.clients,
            sid,
            filterWorkflowCommands(server, allCommands),
          );
        }
        return result;
      })
      .onRequest("session/edit_user_message", extParams, (ctx) =>
        editUserMessage(server, ctx.params),
      )
      .onRequest("session/retry_turn", extParams, (ctx) => retryTurn(server, ctx.params))
      .onRequest("session/goal", extParams, (ctx) => goal(server, ctx.params))
      .onRequest("session/compact", extParams, (ctx) =>
        compact(server, ctx.params, server.clients.broadcast()),
      )
      .onRequest("session/cancelBackgroundTask", extParams, (ctx) =>
        cancelBackgroundTask(server, ctx.params),
      )
      .onRequest("session/setThoughtLevel", extParams, (ctx) =>
        setThoughtLevel(server, ctx.params, server.clients.broadcast()),
      )
      // session/updateRuntimeModelConfig was removed 2026-09: the method is
      // absent from the app-server 0.16.9 enum (every call answered -32601);
      // setModel + applyModelSwitch cover the switch path on all builds.
      .onRequest("session/setModel", extParams, (ctx) =>
        setModel(server, ctx.params, server.clients.broadcast()),
      )
      .onRequest("session/setMode", extParams, (ctx) =>
        setMode(server, ctx.params, server.clients.broadcast()),
      )
      // Spec spelling of the same call (ACP session-modes uses snake_case with
      // `modeId`); the handler normalizes the param. Without this route, spec-only
      // clients (e.g. Paseo) get -32601 and cannot create agents in a non-default
      // mode.
      .onRequest("session/set_mode", extParams, (ctx) =>
        setMode(server, ctx.params, server.clients.broadcast()),
      )
      // Read-only pending-background-work probe (t3code idle-teardown
      // contract, 2026-11-30): answers whether background subagent work is
      // still outstanding so a host releasing an idle session can pin it
      // instead of tearing the bridge + backend tree down under the work.
      // Strictly read-only — an unknown session answers empty, never
      // materializes a lazy placeholder. Declared in _meta.zcode (server.ts
      // initialize, value = this method's name).
      .onRequest("_zcode/pendingBackgroundWork", extParams, (ctx) =>
        pendingBackgroundWork(server, ctx.params),
      )
      // Cross-adapter steering extension (codex-acp / claude-agent-acp
      // convention, #352): inject text into the running turn via the v4
      // command API — the successor to the v3 session/steer removed in 0.16+.
      .onRequest("_session/steering", extParams, (ctx) => steering(server, ctx.params, ctx.client))
      .onNotification("session/cancel", (ctx) => cancel(server, ctx.params))
  );
}

// ---------- headless serve bridge (remote session-create, ADR-0014) ----------

/** How long a serve bridge stays up with no clients attached and no turn running. */
const SERVE_IDLE_MS = 10 * 60_000;
const SERVE_IDLE_CHECK_MS = 30_000;

/**
 * Pure idle decision for the serve bridge: exit only when nothing is attached
 * (no ACP clients, no in-flight turns) AND that has been true for `idleMs`.
 * Busy ticks refresh `lastBusy` at the call site, so a long turn with all
 * clients gone still exits one idle window after it finishes — never mid-turn.
 */
export function serveIdleDecision(
  clients: number,
  pendingTurns: number,
  lastBusy: number,
  now: number,
  idleMs: number,
  purgePending = false,
): boolean {
  if (clients > 0 || pendingTurns > 0 || purgePending) return false;
  return now - lastBusy >= idleMs;
}

/**
 * Headless bridge for remote session-create (`zcode-acp serve`): the same ACP
 * surface as `main`, minus the stdio editor. Spawned detached by the hub with
 * cwd = the chosen project; its lifecycle is the mirror of ADR-0001 — instead
 * of following the editor's stdio, it follows remote interest: stays alive
 * while any client is attached or any turn runs, exits SERVE_IDLE_MS after
 * the last of those ends. Remote access is not optional here — without the
 * endpoint the process has no reason to exist, so a missing config or failed
 * endpoint exits instead of degrading.
 */
export async function runHeadless(): Promise<void> {
  // Crash guards FIRST, mirroring main(): a serve bridge is a long-lived hub
  // child driving live remote sessions — a stray unhandled rejection must
  // warn, not kill every session it hosts.
  installCrashGuards();
  const remoteConfig = parseRemoteConfig();
  if (!remoteConfig) {
    warn(
      "serve: remote access is required for a headless bridge — set " +
        "ZCODE_ACP_REMOTE=1 and ZCODE_ACP_REMOTE_TOKEN",
    );
    process.exit(2);
  }
  const server = new ZcodeAcpServer({ serveMode: true });
  const allCommands = buildAllCommands();
  log(
    `starting ${AGENT_INFO.name} ${AGENT_INFO.version} serve (headless), project=${server.projectCwd()}`,
  );

  let remoteHandle: RemoteEndpointHandle | null = null;
  let shuttingDown = false;
  const shutdown = async (reason: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    remoteHandle?.stopPurgeAdmission?.();
    log(`serve: shutting down (${reason})`);
    // Records first, endpoint second — remote-only clients ride the WS link
    // that remoteHandle.stop() tears down (#194).
    await server.emitBackgroundTaskShutdownRecords();
    if (remoteHandle) await remoteHandle.stop();
    if (server.backend) await server.backend.close();
    process.exit(0);
  };
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
    process.on(sig, () => void shutdown(sig));
  }
  // Backend reader died (zcode subprocess exited) — bridge is useless without it.
  const backendDeathInterval = setInterval(() => {
    if (server.backend?.isDead) void shutdown("backend dead");
  }, 2000);
  backendDeathInterval.unref();
  // No stdin lifecycle here by design: the hub spawns the serve bridge with
  // stdin ignored, and ADR-0001's "editor closed stdin" signal has no editor
  // to come from — idle exit below is this mode's shutdown path.

  const faces = buildProtocolRouter(server, allCommands);
  // Quota auto-resume watchdog (see main) — a serve bridge hosts remote
  // sessions the app started; it must not depend on the app being awake.
  armQuotaResumeWatchdog(server);
  // Track connections BEFORE the endpoint accepts any WS client so every
  // remote connection lands in the broadcast registry from its first message.
  trackConnections(faces.v1, server.clients);
  trackV2Connections(faces.v2, server.clients);

  remoteHandle = await startRemoteEndpoint(server, faces.router, {
    ...remoteConfig,
    origin: "serve",
  });
  if (!remoteHandle) {
    warn("serve: remote endpoint failed to start — exiting");
    process.exit(1);
  }

  // Idle lifecycle + the process's only keep-alive: the endpoint's HTTP server
  // and heartbeat timers are all unref'd (ADR-0001), so without this interval
  // the process would exit immediately. Deliberately NOT unref'd.
  let lastBusy = Date.now();
  const cwd = server.projectCwd();
  const idleCheck = setInterval(() => {
    // A live /auto loop counts as busy even between rounds: a quota wait
    // sleeps for the window reset while registering neither a client nor a
    // turn — exiting here would kill the wait the bridge exists to serve
    // (same rationale as the pending quota resume below). Outstanding
    // background subagent work counts too: after the user stopped waiting or
    // closed the app, this serve bridge is the only actor able to push the
    // completion turn.
    const purgePending = hasPendingPurgeExecution(server) || remoteHandle?.purgePending?.();
    if (
      server.clients.size > 0 ||
      server.pendingTurns.size > 0 ||
      purgePending ||
      (server.goalLoops?.size ?? 0) > 0 ||
      [...server.backgroundListeners.values()].some((l) => l.subagentWorkOutstanding())
    ) {
      lastBusy = Date.now();
      return;
    }
    // A pending quota auto-resume keeps the backend (and this wait) alive:
    // exiting now would lose the only actor able to continue the run while
    // the app is asleep — the case the watchdog exists for.
    if (hasQuotaResumePendingForCwd(cwd)) {
      lastBusy = Date.now();
      return;
    }
    if (
      serveIdleDecision(
        server.clients.size,
        server.pendingTurns.size,
        lastBusy,
        Date.now(),
        SERVE_IDLE_MS,
        purgePending,
      )
    ) {
      void shutdown("idle — no clients attached and no turn running");
    }
  }, SERVE_IDLE_CHECK_MS);
  void idleCheck;
}

// Only auto-run when invoked directly (not when imported by the Unified CLI
// dispatcher). In an ESM build there is no `require.main`, so fall back to an
// entry-path heuristic like src/bin/quota.ts uses. Backslashes are normalized
// because argv[1] on Windows is a backslash path.
const invokedDirectly = (() => {
  const entry = (process.argv[1] ?? "").replace(/\\/g, "/");
  return entry.endsWith("dist/index.js") || entry.endsWith("src/index.ts");
})();

if (invokedDirectly) {
  // Editors configured with `node dist/index.js` get the same startup handover
  // as the Unified CLI entry (see src/runtime.ts) — the compiled executable,
  // else `bun --smol`, never a re-exec under Bun itself.
  handOver(process.argv[1] ?? "", process.argv.slice(2)).then((handed) => {
    if (handed) return;
    const fatal = (err: unknown): void => {
      warn(`fatal: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
      process.exit(1);
    };
    // A relay engine named in the environment (ADR-0040) is served by the
    // relay entry — never silently by the ZCode engine.
    const backendKind = resolveBackendKind(undefined);
    if (isRelayKind(backendKind)) {
      runRelay(backendKind, "server").catch(fatal);
      return;
    }
    main().catch(fatal);
  });
}
