/**
 * Entry points of a Relay Bridge (ADR-0040): the stdio form (`zcode-acp server
 * --backend <kind>`) and the headless serve form the hub incubates (`zcode-acp
 * serve --backend <kind>`). Both expose the V2-only face over the shared
 * remote layer; the ZCode engine's own entries (src/index.ts) are untouched.
 */

import process from "node:process";
import { Readable, Writable } from "node:stream";

import { agentProtocolRouter } from "@agentclientprotocol/sdk/experimental/v2";
import * as acp from "@agentclientprotocol/sdk/unstable";

import { installCrashGuards } from "../crash-guards.js";
import { loadEngineRegistry, type EngineProfile } from "../engines/registry.js";
import { trackV2Connections } from "../remote/broadcast.js";
import { parseRemoteConfig } from "../remote/config.js";
import { startBridgeEndpoint, type RemoteEndpointHandle } from "../remote/endpoint.js";
import { AGENT_INFO, log, warn } from "../utils.js";
import { AcpRelayServer } from "./server.js";

export type RelayMode = "server" | "serve";

/** How long a relay serve bridge stays up with no clients attached and no prompt running. */
const SERVE_IDLE_MS = 10 * 60_000;
const SERVE_IDLE_CHECK_MS = 30_000;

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
  try {
    await relay.start();
  } catch (e) {
    warn(`relay: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }

  const app = relay.buildApp();
  // The SDK router with a V2 face alone negotiates the protocol version the
  // way V2 clients expect (-32022 + `supported: [2]` for a v1 `initialize`)
  // instead of a bare schema rejection.
  const router = agentProtocolRouter().withV2(app);
  // Track connections before any transport connects, so every client lands in
  // the registry from its first message.
  trackV2Connections(app, relay.clients);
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
