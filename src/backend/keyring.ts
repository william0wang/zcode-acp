/**
 * The OS-keyring entry the desktop and the CLI store a credential key under,
 * opened the way they open it. Shared by the bridge's own reader
 * (credential-store.ts) and by the helper a compiled executable spawns in its
 * place (keyring-read.ts) — the platform rule below must never exist twice.
 */

import { createRequire } from "node:module";

/** The desktop/CLI store the OS-keyring key under this service (bundle-verified 2026-11-11). */
export const KEYRING_SERVICE = "ZCode Credential Encryption";

/** The part of the native module's `Entry` this package uses. */
export interface KeyringEntry {
  getPassword(): string | null;
}

/**
 * Open one entry, or null when the vault cannot be reached from this machine
 * (no native binding for the platform) — callers then fall back to the
 * legacy cipher path. Reading the password is the caller's: a vault that is
 * reachable but holds no key yet is a different answer.
 */
export function openKeyringEntry(service: string, account: string): KeyringEntry | null {
  try {
    const req = createRequire(import.meta.url);
    const { Entry } = req("@napi-rs/keyring") as {
      Entry: new (
        service: string,
        account: string,
        options?: { linux?: { store?: string } },
      ) => KeyringEntry;
    };
    // Linux MUST pin the same store the desktop pinned ("secret-service" —
    // upstream systemCredentialCipher) or the bridge reads a different vault
    // than the one the desktop wrote; macOS/Windows have a single store.
    return new Entry(service, account, { linux: { store: "secret-service" } });
  } catch {
    return null; // native module unavailable on this platform
  }
}
