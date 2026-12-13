/**
 * What a compiled executable knows about itself.
 *
 * `src/compiled.ts` builds `dist/cli.js` into an executable on the user's own
 * machine (`bun build --compile`, once per build) and `src/runtime.ts` hands
 * every later launch to it. Inside the executable the module graph IS the
 * bundle: `import.meta.url` is a virtual path (`/$bunfs/root/...`), so nothing
 * may be located relative to a module any more, and neither the dependencies
 * nor the assets sit beside it on disk. The launcher bakes the facts below
 * into the executable with `--define` — the one build-time constant this
 * package has — and this module is the only reader.
 */

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

/** Inlined by `bun build --compile --define=__ZCODE_ACP_STANDALONE__=<JSON string literal>`. */
declare const __ZCODE_ACP_STANDALONE__: string | undefined;

export interface StandaloneInfo {
  /** The package this executable was compiled from: it still holds dist/, assets/ and node_modules/. */
  sourceRoot: string;
  /**
   * Content fingerprint of what the bundle was built from — the dist and the
   * package facts beside it, the version included (scripts/write-code-fingerprint.mjs).
   */
  fingerprint: string;
  version: string;
  /** The interpreter that ran the first launch — a real Node or Bun, never an executable. */
  launcher: { command: string; preArgs: string[] };
}

function bakedInfo(): StandaloneInfo | null {
  if (typeof __ZCODE_ACP_STANDALONE__ !== "string") return null;
  try {
    const info = JSON.parse(__ZCODE_ACP_STANDALONE__) as Partial<StandaloneInfo>;
    if (
      typeof info.sourceRoot !== "string" ||
      typeof info.fingerprint !== "string" ||
      typeof info.version !== "string" ||
      !info.launcher ||
      typeof info.launcher.command !== "string" ||
      !Array.isArray(info.launcher.preArgs)
    ) {
      return null;
    }
    return {
      sourceRoot: info.sourceRoot,
      fingerprint: info.fingerprint,
      version: info.version,
      launcher: {
        command: info.launcher.command,
        preArgs: info.launcher.preArgs.filter((a): a is string => typeof a === "string"),
      },
    };
  } catch {
    return null;
  }
}

let standalone: StandaloneInfo | null = bakedInfo();

/** The executable this process is, or null in an ordinary run (a dist on disk). */
export function standaloneInfo(): StandaloneInfo | null {
  return standalone;
}

export function isStandalone(): boolean {
  return standalone !== null;
}

/** Test seam: make this process answer as an executable built from `info` (null: an ordinary run). */
export function setStandaloneForTests(info: StandaloneInfo | null): void {
  standalone = info;
}

/**
 * Whether the dist this executable was built from has moved on — a rebuild,
 * an upgrade, a downgrade. It then hands the launch back to the dist entry,
 * which picks up or builds the executable of the current dist, and names its
 * own path to no child any more: the next build sweeps this executable's
 * entry while the process keeps running (the bundle needs nothing from
 * disk). A dist that is gone altogether is NOT stale: an uninstalled package
 * must not take its last executable with it.
 *
 * Stale too when nothing is left at the executable's own path although its
 * dist is still there — what a rollback finds: the newer dist's build swept
 * this entry under processes still running from it, and the rollback's own
 * install script did not run. The fingerprints agree again, so the executable
 * would read as current and name a path that starts nothing.
 */
export function standaloneIsStale(): boolean {
  if (!standalone) return false;
  try {
    const parsed = JSON.parse(
      readFileSync(path.join(standalone.sourceRoot, "dist", "code-fingerprint.json"), "utf8"),
    ) as { fingerprint?: unknown };
    if (typeof parsed.fingerprint === "string" && parsed.fingerprint !== standalone.fingerprint) {
      return true;
    }
    return !existsSync(process.execPath);
  } catch {
    return false;
  }
}

/**
 * The package file `rootRelative` names (from the package root: `dist/cli.js`,
 * `assets/...`, `package.json`). `ordinary` is where an ordinary run finds it;
 * inside an executable — whose module URLs point nowhere — it is the same file
 * of the package the executable was compiled from.
 */
export function packageFile(rootRelative: string, ordinary: string): string {
  return standalone ? path.join(standalone.sourceRoot, rootRelative) : ordinary;
}

/**
 * `createRequire` anchor that resolves this package's dependencies. Native
 * addons and packages that resolve files at runtime must come from disk: an
 * executable carries only the modules the bundler could follow.
 */
export function packageRequireAnchor(): string {
  return standalone ? path.join(standalone.sourceRoot, "package.json") : import.meta.url;
}
