/**
 * Desktop workbench launcher: bare `zcode-acp` opens the ZCode ACP desktop
 * app (the gpui workbench, `ZCode-acp.app` / `ZCode-acp`), which has replaced
 * the retired embedded Martty TUI.
 *
 * The app is a separately built product (repo `zcode-acp-app`, script
 * `scripts/build-macos-gpui.sh`); this module only locates and starts it.
 * `ZCODE_ACP_APP_PATH` overrides the probe list so a non-standard install (or
 * a test) can point somewhere explicit.
 *
 * Probe order per platform:
 *   - macOS: `~/Applications/ZCode-acp.app`, `/Applications/ZCode-acp.app`
 *   - Linux: `~/.local/bin/ZCode-acp`, `/usr/local/bin/ZCode-acp`,
 *     `/opt/ZCode-acp/ZCode-acp`
 *   - Windows: `%LOCALAPPDATA%\Programs\ZCode ACP\ZCode-acp.exe`,
 *     `%ProgramFiles%\ZCode ACP\ZCode-acp.exe`
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import process from "node:process";

/** Candidate install paths for a platform (explicit override first). */
export function desktopAppCandidates(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const join = platform === "win32" ? path.win32.join : path.posix.join;
  const candidates: string[] = [];
  const explicit = env.ZCODE_ACP_APP_PATH?.trim();
  if (explicit) candidates.push(path.resolve(explicit));
  const home = env.HOME || env.USERPROFILE || "";
  if (platform === "darwin") {
    if (home) candidates.push(join(home, "Applications", "ZCode-acp.app"));
    candidates.push("/Applications/ZCode-acp.app");
  } else if (platform === "win32") {
    const local = env.LOCALAPPDATA ?? (home ? join(home, "AppData", "Local") : "");
    if (local) {
      candidates.push(join(local, "Programs", "ZCode ACP", "ZCode-acp.exe"));
    }
    const programFiles = env.ProgramFiles ?? env.PROGRAMFILES ?? "C:\\Program Files";
    candidates.push(join(programFiles, "ZCode ACP", "ZCode-acp.exe"));
  } else {
    if (home) candidates.push(join(home, ".local", "bin", "ZCode-acp"));
    candidates.push("/usr/local/bin/ZCode-acp");
    candidates.push("/opt/ZCode-acp/ZCode-acp");
  }
  return candidates;
}

/** First existing candidate, or null when the desktop app is not installed. */
export function findDesktopApp(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  for (const candidate of desktopAppCandidates(platform, env)) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/** Human-facing hint when the desktop app cannot be found. */
export function desktopAppMissingMessage(platform: NodeJS.Platform = process.platform): string {
  const buildHint =
    "build it from the zcode-acp-app repo (macOS: ./scripts/build-macos-gpui.sh -> dist/ZCode-acp.app; " +
    "Linux: scripts/build-linux-gpui.sh; Windows: scripts/build-windows-gpui.ps1)";
  const where =
    platform === "darwin"
      ? "Expected at /Applications/ZCode-acp.app or ~/Applications/ZCode-acp.app."
      : platform === "win32"
        ? "Expected at %LOCALAPPDATA%\\Programs\\ZCode ACP\\ZCode-acp.exe."
        : "Expected at ~/.local/bin/ZCode-acp, /usr/local/bin/ZCode-acp or /opt/ZCode-acp/ZCode-acp.";
  return (
    `zcode-acp: the ZCode ACP desktop app is not installed. ${where}\n` +
    `Set ZCODE_ACP_APP_PATH to its location, or ${buildHint}.\n` +
    `Run with a subcommand for headless/CLI use — e.g. 'zcode-acp hub', 'zcode-acp serve', 'zcode-acp agents'.`
  );
}

export type LaunchDesktopResult =
  | { ok: true; appPath: string }
  | { ok: false; reason: "not-installed" | "spawn-failed"; message: string };

/**
 * Start the desktop app detached. A macOS `.app` goes through `open`, so the
 * bundle's own launch services handle it; a plain executable is spawned
 * directly. Resolves once the launch is handed off; the CLI exits right away.
 */
export async function launchDesktopApp(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): Promise<LaunchDesktopResult> {
  const appPath = findDesktopApp(platform, env);
  if (!appPath) {
    return { ok: false, reason: "not-installed", message: desktopAppMissingMessage(platform) };
  }
  const command = platform === "darwin" && appPath.endsWith(".app") ? "open" : appPath;
  const args = command === "open" ? [appPath] : [];
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: LaunchDesktopResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    try {
      const child = spawn(command, args, { detached: true, stdio: "ignore" });
      child.once("error", (err) => {
        finish({
          ok: false,
          reason: "spawn-failed",
          message: `zcode-acp: failed to start the desktop app (${command}): ${err.message}`,
        });
      });
      child.once("spawn", () => {
        child.unref();
        finish({ ok: true, appPath });
      });
    } catch (err) {
      finish({
        ok: false,
        reason: "spawn-failed",
        message:
          `zcode-acp: failed to start the desktop app (${command}): ` +
          `${err instanceof Error ? err.message : String(err)}`,
      });
    }
  });
}
