/**
 * Runtime read of the build-time content fingerprint
 * (scripts/write-code-fingerprint.mjs → dist/code-fingerprint.json): the
 * dist and the package facts beside it — what a compiled executable bakes.
 *
 * Null when absent: running from src (dev), or a dist built before the
 * fingerprint step existed — callers must fall back to the legacy
 * version-number comparison then, never treat null as a mismatch.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { isStandalone, standaloneInfo } from "../standalone.js";

/** dist/remote/x.js → dist/code-fingerprint.json (dist/ root in tests). */
export function codeFingerprintPath(distDir?: string): string {
  return distDir
    ? `${distDir.replace(/\/$/, "")}/code-fingerprint.json`
    : fileURLToPath(new URL("../code-fingerprint.json", import.meta.url));
}

/**
 * Read the fingerprint; null when the file is missing or malformed.
 *
 * Without `distDir` the question is "which code does THIS process run" — the
 * answer a bridge registers with the hub. A compiled executable cannot read
 * its bundle's fingerprint from disk, and must not report the dist's either
 * (a rebuild lands a new one while the executable keeps running the old
 * code): it carries its own, baked by the launcher.
 */
export function readCodeFingerprint(distDir?: string): string | null {
  const own = !distDir && isStandalone() ? standaloneInfo()?.fingerprint : undefined;
  if (own) return own;
  try {
    const parsed = JSON.parse(readFileSync(codeFingerprintPath(distDir), "utf8")) as {
      fingerprint?: unknown;
    };
    return typeof parsed.fingerprint === "string" ? parsed.fingerprint : null;
  } catch {
    return null;
  }
}
