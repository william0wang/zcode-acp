#!/usr/bin/env node
/**
 * Cross-platform postinstall hook.
 *
 * Runs `dist/remote/hub-upgrade-notify.js` if it exists: it builds the
 * executable of the dist just installed, then pokes a running hub. The module
 * runs its work on import and exits this process itself once that settles —
 * exiting here cut the poke off before it left.
 * Any errors (e.g. unbuilt dist during development or hub unreachable)
 * are completely silent and always exit 0.
 */

import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import path from "node:path";
import { fileURLToPath } from "node:url";

const distTarget = path.resolve(
  fileURLToPath(import.meta.url),
  "../../dist/remote/hub-upgrade-notify.js",
);

if (existsSync(distTarget)) {
  try {
    await import(pathToFileURL(distTarget).href);
  } catch {
    // Best-effort notification; swallow errors silently.
  }
}
