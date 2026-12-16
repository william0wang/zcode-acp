/**
 * The catalog probe's interpreter rule (src/config/deferred-probe-capability.ts)
 * in a process whose own interpreter has no file any more — a compiled
 * executable whose entry a later build swept while the bridge kept running.
 * The rule is judged, not thrown: the throw read as "not verified", and cost
 * that bridge the catalog probe — with it the full model list (#491) — for the
 * rest of its life.
 */

import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { parseEntryIndex } from "../src/config/deferred-probe-capability.js";
import { resetResolveMemosForTests, resolveZcodeCommand } from "../src/backend/resolve.js";

/** The interpreter the tests run on — captured before a test takes its file away. */
const realNode = process.execPath;
const realExecPath = Object.getOwnPropertyDescriptor(process, "execPath")!;
const versions = process.versions as { bun?: string };

let tmp: string;

beforeEach(() => {
  tmp = mkdtempSync(path.join(realpathSync(tmpdir()), "swept-exe-"));
});

afterEach(() => {
  Object.defineProperty(process, "execPath", realExecPath);
  delete versions.bun;
  vi.unstubAllEnvs();
  resetResolveMemosForTests();
  rmSync(tmp, { recursive: true, force: true });
});

/** This process answers as a compiled executable whose entry a later build swept. */
function asSweptExecutable(): void {
  Object.defineProperty(process, "execPath", {
    value: path.join(tmp, "acp-compiled", "0".repeat(32), "zcode-acp"),
    configurable: true,
  });
}

/** A JS backend entry under a real path (the rule demands `realpathSync(entry) === entry`). */
function makeEntry(): string {
  const entry = path.join(tmp, "zcode.cjs");
  writeFileSync(entry, "#!/usr/bin/env node\n");
  return realpathSync(entry);
}

describe("the catalog probe's interpreter rule in an executable whose file is gone", () => {
  it("is judged on a Node host — refused for any interpreter but this process's own", () => {
    const other = makeEntry();
    asSweptExecutable();
    // before the fix the rule threw ENOENT here
    expect(parseEntryIndex([other, "x", "app-server", "--stdio"], "x")).toBe(-1);
  });

  it("still trusts this process's own interpreter while it has a file", () => {
    const entry = makeEntry();
    expect(parseEntryIndex([realNode, entry, "app-server", "--stdio"], entry)).toBe(1);
  });

  it("still trusts the Node the resolver picked on a Bun host — what an executable is", () => {
    const entry = makeEntry();
    vi.stubEnv("ZCODE_BIN", entry);
    vi.stubEnv("ZCODE_NODE", realNode);
    versions.bun = "1.4.5";
    asSweptExecutable();
    const picked = resolveZcodeCommand({ catalogProbe: true })[0];
    expect(picked).toBe(realNode);
    expect(parseEntryIndex([picked!, entry, "app-server", "--stdio"], entry)).toBe(1);
  });
});
