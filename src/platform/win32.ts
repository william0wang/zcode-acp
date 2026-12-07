/**
 * Windows-specific process helpers.
 *
 * Windows has no POSIX process groups: `process.kill(-pid)` cannot reap a
 * tree. Every backend-group kill funnels through `killTree` here — POSIX
 * keeps the group-signal semantics, Windows uses `taskkill /T /F`.
 */

import { spawn } from "node:child_process";

export function isWindows(): boolean {
  return process.platform === "win32";
}

/**
 * Kill the whole process tree rooted at `pid`.
 *
 * POSIX: group SIGKILL (the caller previously used `process.kill(-pid)`).
 * Windows: `taskkill /T /F` — `/T` walks the tree, `/F` force-terminates
 * (console children ignore graceful WM_CLOSE, so the non-/F form is useless
 * for a Node child with piped stdio).
 *
 * `onFailed` fires when the kill did not verifiably happen: taskkill could
 * not spawn AND the last-resort single kill also failed, or taskkill exited
 * nonzero (e.g. "process not found" — the tree died before the kill landed,
 * or a tree member refused). Callers use it for exit attribution (Proposal
 * 0003): a failed or raced kill must not read as an intentional teardown.
 */
export function killTree(pid: number, onFailed?: () => void): void {
  if (!isWindows()) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // group already gone
    }
    return;
  }
  try {
    const tk = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
    // taskkill itself missing (PATH stripped) → last-resort single kill.
    tk.on("error", () => {
      try {
        process.kill(pid);
      } catch {
        // already gone — and the kill did not happen
        onFailed?.();
      }
    });
    // A nonzero exit means taskkill did not verifiably terminate the tree:
    // "not found" = it died before the kill landed (race), access denied = a
    // member refused. Either way the kill request failed → report it.
    tk.on("exit", (code) => {
      if (code !== 0) onFailed?.();
    });
  } catch {
    try {
      process.kill(pid);
    } catch {
      // already gone — and the kill did not happen
      onFailed?.();
    }
  }
}

/** POSIX group-liveness probe; Windows has no group → falls back to the root pid. */
export function groupAlive(pid: number): boolean {
  try {
    process.kill(isWindows() ? pid : -pid, 0);
    return true;
  } catch {
    return false;
  }
}
