#!/usr/bin/env node

/**
 * Standalone zcode-acp hub daemon entry.
 *
 * Usually spawned detached by the first bridge that enables remote access
 * (see src/remote/endpoint.ts); running it manually is also fine, e.g. under
 * launchd/systemd or directly for debugging:
 *
 *   ZCODE_ACP_REMOTE_TOKEN=<secret> zcode-acp hub
 *
 * Refuses to start without ZCODE_ACP_REMOTE_TOKEN — the hub is the only public
 * entry point and never runs unauthenticated. Exits 0 on EADDRINUSE: another
 * hub already owns the port, which is the desired machine-singleton behaviour.
 *
 * If the hub finds itself INSIDE our Seatbelt wrap (ZCODE_ACP_SANDBOX_ACTIVE,
 * birth-marked onto every sandboxed backend spawn and inherited down the
 * chain), it relaunches itself via launchd — which lives OUTSIDE the sandbox —
 * before binding: a sandboxed hub cannot open the visible session terminal
 * (macOS TCC refuses the request attributed to "Sandbox"), and Seatbelt can
 * never be escaped from within. See src/remote/hub-sandbox.ts.
 */

import { spawn } from "node:child_process";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { installCrashGuards } from "../crash-guards.js";
import { parseHubConfig } from "../remote/config.js";
import { sandboxBorn, selfRelaunchOutsideSandbox } from "../remote/hub-sandbox.js";
import { startHub } from "../remote/hub-server.js";
import { diskCliLaunch, distFileLaunch, handOver, packageLaunch } from "../runtime.js";
import { isStandalone, packageFile } from "../standalone.js";
import { log, warn } from "../utils.js";

/** dist/bin/hub.js — or, inside a compiled executable, the one of the package it was built from. */
function hubFile(): string {
  return packageFile("dist/bin/hub.js", fileURLToPath(new URL("../bin/hub.js", import.meta.url)));
}

/**
 * Re-exec the hub from the freshest code there is and exit. Runs after
 * close() released the port, so the child binds cleanly; bridges racing to
 * re-spawn the hub lose politely via the EADDRINUSE singleton behaviour.
 * stdio is fully ignored — the parent exits immediately, and a piped stderr
 * would EPIPE the child on its first log line.
 */
function respawnSelf(): void {
  try {
    // The compiled executable this hub runs in while its dist is current —
    // once that moved on, the dist's entry (it finds the executable of the
    // day): this one's place in the cache is the next build's to sweep.
    const launch = packageLaunch(hubFile());
    const child = spawn(launch.command, launch.args, {
      detached: true,
      stdio: ["ignore", "ignore", "ignore"],
      env: launch.env,
    });
    child.unref();
    log(`hub: respawned from ${launch.command} (pid ${child.pid})`);
  } catch (e) {
    warn(
      `hub: respawn failed (${e instanceof Error ? e.message : String(e)})` +
        " — bridges will re-spawn the hub on their next heartbeat",
    );
  }
  process.exit(0);
}

export async function main(): Promise<void> {
  // Crash guards first — the hub is a long-lived daemon whose death takes
  // every remote connection with it (see src/crash-guards.ts).
  installCrashGuards();
  // Inside a compiled executable this is the hub's whole startup handover:
  // run here, unless the dist the executable was built from has moved on.
  if (isStandalone() && (await handOver("", ["hub"]))) return;
  const config = parseHubConfig();
  if (!config) process.exit(1);
  // Born inside our Seatbelt wrap (a sandboxed backend spawned this hub and
  // the marker was inherited): relaunch via launchd, which lives OUTSIDE the
  // sandbox. The port is not bound yet, so the relaunched instance binds
  // cleanly. If the relaunch fails, keep running degraded — everything but
  // the visible terminal still works — and say so loudly.
  if (sandboxBorn()) {
    // From disk, never the executable's own path in the cache: the job
    // outlives builds, and that path is the next build's to sweep. An
    // ordinary run keeps the entry it always had; an executable goes through
    // the dist's CLI entry, which finds the executable of the day — and hands
    // over to it in place, so the process macOS holds responsible for the hub
    // tree is that executable, a new code identity with every build (the
    // keychain rule in AGENTS.md rests on the same fact).
    const launch = isStandalone() ? diskCliLaunch("hub") : distFileLaunch(hubFile(), "hub");
    // `env` is set only for the act-as-Bun last resort, which a launchd job
    // cannot carry.
    const relaunched =
      launch.env === undefined &&
      selfRelaunchOutsideSandbox({ argv: [launch.command, ...launch.args] });
    if (relaunched) process.exit(0);
    if (launch.env !== undefined) {
      warn("hub: no JavaScript interpreter left on this machine to relaunch the hub with");
    }
    warn(
      "hub: running INSIDE a Seatbelt sandbox — macOS will refuse this hub's " +
        "open of the visible session terminal (TCC), so remote session-create " +
        "falls back to a headless bridge",
    );
  }
  const hub = await startHub({
    port: config.hubPort,
    host: config.hubHost,
    token: config.token,
    webDir: config.webDir,
    onIdleExit: () => process.exit(0),
    onRestart: respawnSelf,
  });
  process.on("SIGTERM", () => void hub.close().then(() => process.exit(0)));
  process.on("SIGINT", () => void hub.close().then(() => process.exit(0)));
}

// Only auto-run when invoked directly (not when imported by the Unified CLI
// dispatcher). The hub file itself is also spawned by absolute path from
// src/remote/endpoint.ts, so dist/bin/hub.js must keep working standalone —
// including on Windows, where argv[1] is a backslash path.
const invokedDirectly = (() => {
  const entry = (process.argv[1] ?? "").replace(/\\/g, "/");
  return entry.endsWith("bin/hub.js") || entry.endsWith("bin/hub.ts");
})();

if (invokedDirectly) {
  main().catch((err) => {
    const message = err instanceof Error ? err.message : String(err);
    if ((err as NodeJS.ErrnoException)?.code === "EADDRINUSE") {
      // Another hub already listens on this port — nothing to do.
      process.exit(0);
    }
    warn(`hub: fatal: ${message}`);
    process.exit(1);
  });
}
