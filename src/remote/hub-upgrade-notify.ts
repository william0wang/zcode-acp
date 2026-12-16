/**
 * What runs right after the code on disk changed — `pnpm build`'s last step
 * (a local rebuild) and the npm postinstall hook (a consumer upgrading the
 * package): build the executable of the dist just written, then poke the
 * local hub with `POST /api/upgrade`.
 *
 * The poke is the "updater owns the restart" half of the staleness design
 * (apt postinst convention): the process that just changed the code on disk
 * tells the running daemon to re-check itself. The hub still makes its own
 * decision (content fingerprint / version / mtime comparison) — this script
 * never forces anything.
 *
 * The build comes FIRST and runs with or without a hub. The first launch
 * after an upgrade is usually a long-lived one — the hub's own restart, a
 * serve bridge, an editor's agent — and a build left to that launch leaves
 * exactly those interpreted until their next restart. A launch that still
 * finds no executable (scripts skipped, a failed build here) builds in the
 * background as the fallback.
 *
 * Every failure is silent by design: no Bun, a failed build, no hub running,
 * no token — nothing to do, exit 0.
 */

import process from "node:process";

import { loadUserConfig } from "../config/user-config.js";
import { compileInChild } from "../runtime.js";

/** A build takes seconds; this cap only catches a build that hangs. */
const NOTIFY_BUILD_WAIT_MS = 60_000;

function quietHubTarget(env: NodeJS.ProcessEnv): { token: string; port: number } | null {
  const file = loadUserConfig(env).remote ?? {};
  const token = file.token ?? (env.ZCODE_ACP_REMOTE_TOKEN ?? "").trim();
  if (!token) return null;
  const port = file.hubPort ?? (Number.parseInt(env.ZCODE_ACP_HUB_PORT ?? "", 10) || 8377);
  return { token, port };
}

async function main(): Promise<void> {
  // In a bounded child — this runs inside `npm install` and `pnpm build`,
  // which must not wait on a build for minutes. Best-effort like the rest:
  // no Bun, a failed build or a refused cache only means the next launch
  // runs the dist and builds in the background, as it would without an
  // update.
  try {
    compileInChild(NOTIFY_BUILD_WAIT_MS);
  } catch (e) {
    process.stderr.write(
      `hub-upgrade-notify: compile failed (${e instanceof Error ? e.message : String(e)})\n`,
    );
  }
  const target = quietHubTarget(process.env);
  if (!target) return; // no hub configured — the build was all there is to do
  try {
    const res = await fetch(`http://127.0.0.1:${target.port}/api/upgrade`, {
      method: "POST",
      headers: { Authorization: `Bearer ${target.token}` },
      signal: AbortSignal.timeout(3000),
    });
    // Any answer (restart decision or refusal) is the hub's call — even a
    // 401 just means a token rotation the hub itself will resolve.
    if (!res.ok) return;
  } catch {
    /* hub not running / not reachable — nothing to upgrade */
  }
}

void main().finally(() => process.exit(0));
