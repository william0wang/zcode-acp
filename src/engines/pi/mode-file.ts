/**
 * The session's pi mode as the adapter hands it to its pi child.
 *
 * The adapter owns the mode (the ACP `mode` option); the bundled extension
 * enforces it inside the child. pi's RPC has no host-to-extension message, so
 * the mode travels through one small file per child, named by
 * `ZCODE_ACP_PI_MODE_FILE` in the child's env: the adapter rewrites it on a
 * switch, the extension reads it wherever it enforces the mode (every tool
 * call, every run start) — so a switch lands mid-turn, with no ordering to
 * keep. A read that lands mid-write, or a file that is gone, falls back to
 * `build` in the extension: the asking mode, never the silent one.
 */

import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { PiMode } from "./options.js";

export const MODE_FILE_ENV = "ZCODE_ACP_PI_MODE_FILE";

/** A fresh mode file for one pi child, in a directory of its own. */
export function createModeFile(initial: PiMode): string {
  const dir = mkdtempSync(path.join(tmpdir(), "zcode-acp-pi-mode-"));
  const file = path.join(dir, "mode");
  writeMode(file, initial);
  return file;
}

/** Publish a switch: written beside the file and renamed over it, so a reader never sees a half-written mode. */
export function writeMode(file: string, mode: PiMode): void {
  const next = `${file}.next`;
  writeFileSync(next, mode, "utf8");
  renameSync(next, file);
}

/** Remove a child's mode file with its directory; a missing one is already gone. */
export function removeModeFile(file: string | undefined): void {
  if (!file) return;
  try {
    rmSync(path.dirname(file), { recursive: true, force: true });
  } catch {
    // A directory the OS sweeps anyway (it sits under the temp dir).
  }
}
