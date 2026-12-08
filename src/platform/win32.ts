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
 *
 * Resolves with taskkill's own exit code — the KILL VERDICT, which arrives
 * asynchronously and can land AFTER the target's exit event (a raced kill
 * reports "not found" posthumously). 0 = the tree kill was confirmed; null
 * = unconfirmed (taskkill never spawned / the last-resort single kill was
 * used / POSIX — the group signal's confirmation is the caller's exit
 * wait). Callers collect it within their shutdown budget so an attribution
 * retraction cannot be cut off by process.exit.
 */
export function killTree(pid: number, onFailed?: () => void): Promise<number | null> {
  if (!isWindows()) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // group already gone
    }
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    try {
      const tk = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      // taskkill itself missing (PATH stripped) → last-resort single kill.
      // A bare single-pid kill is NOT a confirmed TREE kill (children can
      // survive) — the verdict stays unconfirmed.
      tk.on("error", () => {
        try {
          process.kill(pid);
        } catch {
          // already gone — and the kill did not happen
        }
        onFailed?.();
        resolve(null);
      });
      // A nonzero exit means taskkill did not verifiably terminate the tree:
      // "not found" = it died before the kill landed (race), access denied =
      // a member refused. Either way the kill request failed → report it.
      tk.on("exit", (code) => {
        if (code !== 0) onFailed?.();
        resolve(code);
      });
    } catch {
      try {
        process.kill(pid);
      } catch {
        // already gone — and the kill did not happen
      }
      onFailed?.();
      resolve(null);
    }
  });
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
