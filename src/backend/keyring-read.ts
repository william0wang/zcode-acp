#!/usr/bin/env node

/**
 * OS-keyring read for a compiled executable: print the password of one
 * (service, account) pair, or nothing.
 *
 * A compiled executable must not read the vault itself. macOS grants a
 * keychain item per application signature, and every rebuild of the
 * executable is a new application (ad-hoc signed, no stable identity) — each
 * upgrade would raise a fresh "allow access" prompt, and a bridge nobody is
 * watching would wait on it. `node` and `bun` keep the grant the user gave
 * them once. So the executable runs this file under a real interpreter
 * (src/runtime.ts plainRuntime) and takes the answer from the pipe; the
 * secret never touches an argv.
 *
 *   <interpreter> keyring-read.js <service> <account>
 *
 * Exit 0 with the password on stdout — nothing when the vault is unreachable
 * or holds no key, both of which mean "no key" to the caller. 2 on a misuse.
 */

import process from "node:process";

import { openKeyringEntry } from "./keyring.js";

function main(): void {
  const [service, account] = process.argv.slice(2);
  if (!service || !account) {
    process.stderr.write("keyring-read: usage: keyring-read.js <service> <account>\n");
    process.exit(2);
  }
  const entry = openKeyringEntry(service, account);
  if (!entry) return;
  try {
    const password = entry.getPassword();
    if (password) process.stdout.write(password);
  } catch {
    // no key stored yet (pre-migration store)
  }
}

// Only auto-run when executed — nothing imports this file (the opener it
// uses lives in keyring.ts).
const invokedDirectly = (() => {
  const entry = (process.argv[1] ?? "").replace(/\\/g, "/");
  return entry.endsWith("/backend/keyring-read.js") || entry.endsWith("/backend/keyring-read.ts");
})();

if (invokedDirectly) main();
