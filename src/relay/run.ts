/**
 * Entry points of a Relay Bridge (ADR-0040): the stdio form (`zcode-acp server
 * --backend <kind>`) and the headless serve form the hub incubates (`zcode-acp
 * serve --backend <kind>`). Both expose the two protocol faces over the shared
 * remote layer; the ZCode engine's own entries (src/index.ts) are untouched.
 */

import process from "node:process";
import { Readable, Writable } from "node:stream";

import {
  agentProtocolRouter,
  type AgentProtocolRouter,
} from "@agentclientprotocol/sdk/experimental/v2";
import * as acp from "@agentclientprotocol/sdk/unstable";

import { installCrashGuards } from "../crash-guards.js";
import { AntigravityHistory } from "../engines/antigravity/history.js";
import type { EngineHistory } from "../engines/history.js";
import { PiHistory } from "../engines/pi/history.js";
import {
  ANTIGRAVITY_KIND,
  loadEngineRegistry,
  PI_KIND,
  type EngineProfile,
} from "../engines/registry.js";
import { trackConnections, trackV2Connections } from "../remote/broadcast.js";
import { parseRemoteConfig } from "../remote/config.js";
import { startBridgeEndpoint, type RemoteEndpointHandle } from "../remote/endpoint.js";
import { envWithLoginShell } from "../remote/login-shell-env.js";
import { AGENT_INFO, log, warn, withoutBridgePlumbing } from "../utils.js";
import { AcpRelayServer } from "./server.js";

export type RelayMode = "server" | "serve";

/** How long a relay serve bridge stays up with no clients attached and no prompt running. */
const SERVE_IDLE_MS = 10 * 60_000;
const SERVE_IDLE_CHECK_MS = 30_000;
/**
 * A hosted relay (spawned by the Universal Entry's engine router with
 * `ZCODE_ACP_RELAY_HOSTED=1`) exits this long after its last guest left and
 * nothing ran: the host starts a fresh one the next time the engine is needed.
 */
export const HOSTED_IDLE_MS = 10 * 60_000;

/** Set by the host on a relay it spawned for itself (see {@link HOSTED_IDLE_MS}). */
export function isHostedRelay(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.ZCODE_ACP_RELAY_HOSTED === "1";
}

/**
 * The engine a `--backend <kind>` / `ZCODE_ACP_BACKEND` spelling names.
 * Throws for an unknown kind, naming the ones that exist.
 */
export function relayProfileFor(kind: string): EngineProfile {
  const registry = loadEngineRegistry();
  const profile = registry.get(kind);
  if (!profile) {
    throw new Error(`unknown backend "${kind}" — known: ${registry.kinds().join(", ")}`);
  }
  return profile;
}

/**
 * The relay's two faces under one router: a connection's face is fixed by
 * its `initialize` — protocolVersion 1 routes to the V1 face, anything newer
 * to V2 — and both land in the same client registry before their first
 * message.
 */
export function relayRouter(relay: AcpRelayServer): AgentProtocolRouter {
  const v1 = relay.buildV1App();
  const v2 = relay.buildApp();
  // Track connections before any transport connects, so every client lands in
  // the registry from its first message.
  trackConnections(v1, relay.clients);
  trackV2Connections(v2, relay.clients);
  // With both faces the router negotiates the way each client expects (-32022
  // + the supported list for an unknown version) instead of a bare schema
  // rejection.
  return agentProtocolRouter().withV1(v1).withV2(v2);
}

/**
 * The hosted relay's idle rule: calls `onIdle` once the relay has had no
 * guest connection and nothing running for `idleMs` — once, then stops.
 * Returns the stop.
 */
export function watchHostedIdle(
  relay: AcpRelayServer,
  onIdle: () => void,
  idleMs = HOSTED_IDLE_MS,
  checkMs = SERVE_IDLE_CHECK_MS,
): () => void {
  let lastBusy = Date.now();
  const timer = setInterval(() => {
    if (relay.busy() || relay.hasGuestClients()) {
      lastBusy = Date.now();
      return;
    }
    if (Date.now() - lastBusy >= idleMs) {
      clearInterval(timer);
      onIdle();
    }
  }, checkMs);
  timer.unref();
  return () => clearInterval(timer);
}

/**
 * The engine's own conversation store, for an engine that keeps one
 * (src/engines/history.ts): the history a client attaching mid-turn gets,
 * which its agent is never asked to replay. An engine without one keeps the
 * relay's notice.
 *
 * pi's store is looked up under the environment its children get — built the
 * way `launchUpstream` builds it, `options.env` included: pi files a session
 * where that env says, and a reader under the bare launch env would find
 * none where only the login shell exports the setting.
 */
export async function relayHistory(
  profile: EngineProfile,
  cwd: string,
  options: { env?: NodeJS.ProcessEnv } = {},
): Promise<EngineHistory | undefined> {
  if (profile.kind === ANTIGRAVITY_KIND) return new AntigravityHistory();
  if (profile.kind !== PI_KIND) return undefined;
  const base = { ...(options.env ?? process.env), ...profile.spawn?.env };
  return new PiHistory({
    cwd,
    env: withoutBridgePlumbing(options.env ? base : await envWithLoginShell(base)),
  });
}

/**
 * Run a relay bridge for a non-zcode engine, until the process exits. A relay
 * whose upstream agent cannot start exits at once: with no upstream it has
 * nothing to serve.
 */
export async function runRelay(kind: string, mode: RelayMode): Promise<void> {
  let profile: EngineProfile;
  try {
    profile = relayProfileFor(kind);
  } catch (e) {
    // A misspelt kind is a usage error, not a crash: one line, no stack.
    const message = e instanceof Error ? e.message : String(e);
    process.stderr.write(`zcode-acp: ${message}\n`);
    process.exit(1);
    throw new Error(message); // exit never returns; this keeps the types and the tests honest
  }
  // Crash guards FIRST: a stray unhandled rejection must warn, not kill the
  // process (same rule as the ZCode entries).
  installCrashGuards();
  const relay = new AcpRelayServer(profile, process.cwd());
  // The engine's own store answers the history its agent cannot replay. The
  // upstream inherits this process's working directory (launchUpstream passes
  // none), which is the one the agent titles a file read relative to.
  relay.history = await relayHistory(profile, relay.workspace);
  try {
    await relay.start();
  } catch (e) {
    warn(`relay: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }

  const router = relayRouter(relay);
  log(
    `starting ${AGENT_INFO.name} ${AGENT_INFO.version} ${mode} (relay, engine ${profile.kind}), ` +
      `project=${relay.workspace}`,
  );

  let remoteHandle: RemoteEndpointHandle | null = null;
  let shuttingDown = false;
  const shutdown = async (reason: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`relay: shutting down (${reason})`);
    if (remoteHandle) await remoteHandle.stop();
    await relay.shutdown();
    process.exit(0);
  };
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
    process.on(sig, () => void shutdown(sig));
  }
  // The upstream agent's process went away: the bridge serves nothing without it.
  relay.onUpstreamDead = () => void shutdown("upstream dead");

  if (mode === "server") {
    const outbound = Writable.toWeb(process.stdout);
    const inbound = Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>;
    router.connect(acp.ndJsonStream(outbound, inbound));
    // The client disconnects by closing the bridge's stdin.
    process.stdin.on("close", () => void shutdown("stdin closed"));
    if (isHostedRelay()) {
      // Up only for the host that spawned it (the Universal Entry's engine
      // router): no guest left and nothing running, it exits — the host
      // starts a fresh one the next time the engine is needed.
      watchHostedIdle(
        relay,
        () => void shutdown("hosted — no guest connected and nothing running"),
      );
    }
    // Remote access stays opt-in; a failure there never touches stdio.
    const remoteConfig = parseRemoteConfig();
    if (remoteConfig) {
      remoteHandle = await startBridgeEndpoint(relay, router, remoteConfig);
    }
    return;
  }

  const remoteConfig = parseRemoteConfig();
  if (!remoteConfig) {
    warn(
      "serve: remote access is required for a headless bridge — set " +
        "ZCODE_ACP_REMOTE=1 and ZCODE_ACP_REMOTE_TOKEN",
    );
    await relay.shutdown();
    process.exit(2);
  }
  remoteHandle = await startBridgeEndpoint(relay, router, {
    ...remoteConfig,
    origin: "serve",
  });
  if (!remoteHandle) {
    warn("serve: remote endpoint failed to start — exiting");
    await relay.shutdown();
    process.exit(1);
  }

  // Idle lifecycle, mirroring the ZCode serve bridge: alive while any client
  // is attached or any prompt runs or waits, SERVE_IDLE_MS after the last of
  // those ends. The only keep-alive: the endpoint's timers are all unref'd.
  let lastBusy = Date.now();
  const idleCheck = setInterval(() => {
    if (relay.clients.size > 0 || relay.busy()) {
      lastBusy = Date.now();
      return;
    }
    if (Date.now() - lastBusy >= SERVE_IDLE_MS) {
      void shutdown("idle — no clients attached and no prompt running");
    }
  }, SERVE_IDLE_CHECK_MS);
  void idleCheck;
}
