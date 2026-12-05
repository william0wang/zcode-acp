/**
 * Entry of the pi Engine Adapter (ADR-0040): ACP v1 agent over stdio on one
 * side, pi's RPC protocol on the other. This is the file the engine registry
 * launches (`process.execPath dist/engines/pi/adapter-main.js`), so the relay
 * can serve the pi coding agent like any other ACP v1 stdio agent.
 *
 * stdout is the ACP JSON-RPC stream — every log line goes to stderr.
 */

import process from "node:process";
import { Readable, Writable } from "node:stream";

import * as acp from "@agentclientprotocol/sdk/unstable";

import { installCrashGuards } from "../../crash-guards.js";
import { log, warn } from "../../utils.js";
import { PiAgent } from "./agent.js";

export async function runPiAdapter(): Promise<void> {
  // Crash guards FIRST: a stray unhandled rejection must warn, not kill the
  // process mid-session (same rule as the other entries).
  installCrashGuards();

  const agent = new PiAgent();
  const app = agent.buildApp();
  const outbound = Writable.toWeb(process.stdout);
  const inbound = Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>;
  app.connect(acp.ndJsonStream(outbound, inbound));
  log("pi adapter: serving ACP v1 over stdio");

  let shuttingDown = false;
  const shutdown = async (reason: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`pi adapter: shutting down (${reason})`);
    try {
      await agent.shutdown();
    } catch (e) {
      warn(`pi adapter: shutdown failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    process.exit(0);
  };
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
    process.on(sig, () => void shutdown(sig));
  }
  // The client disconnects by closing our stdin.
  process.stdin.on("close", () => void shutdown("stdin closed"));
}

// Only auto-run when invoked directly (tests import the module for the app
// builder) — the same entry-path heuristic src/index.ts uses.
const invokedDirectly = (() => {
  const entry = (process.argv[1] ?? "").replace(/\\/g, "/");
  return (
    entry.endsWith("dist/engines/pi/adapter-main.js") ||
    entry.endsWith("src/engines/pi/adapter-main.ts")
  );
})();

if (invokedDirectly) {
  runPiAdapter().catch((err: unknown) => {
    warn(`fatal: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    process.exit(1);
  });
}
