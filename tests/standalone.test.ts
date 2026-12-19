/**
 * What a compiled executable knows about itself (src/standalone.ts).
 *
 * The build-time constant cannot be produced here — a test process is an
 * ordinary run — so the seam answers as an executable would.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** `which node` is answered here, so the Node candidates can be told apart. */
const fake = vi.hoisted(() => ({ whichNode: "/fake/bin/node" }));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const real = actual.execFileSync as (...args: unknown[]) => unknown;
  return {
    ...actual,
    execFileSync: (file: string, args: readonly string[], ...rest: unknown[]) =>
      file === "which" && args[0] === "node" ? `${fake.whichNode}\n` : real(file, args, ...rest),
  };
});

import { candidateNodeBinaries } from "../src/backend/resolve.js";
import { readCodeFingerprint } from "../src/remote/code-fingerprint.js";
import {
  isStandalone,
  packageFile,
  packageRequireAnchor,
  setStandaloneForTests,
  standaloneInfo,
  standaloneIsStale,
  type StandaloneInfo,
} from "../src/standalone.js";

const FP = "3".repeat(64);
let source: string;

const fingerprintFile = (): string => path.join(source, "dist", "code-fingerprint.json");
const writeFingerprint = (fingerprint: string): void => {
  writeFileSync(fingerprintFile(), JSON.stringify({ fingerprint }));
};
const asExecutable = (): StandaloneInfo => {
  const info: StandaloneInfo = {
    sourceRoot: source,
    fingerprint: FP,
    version: "0.0.0",
    launcher: { command: "/real/node", preArgs: [] },
  };
  setStandaloneForTests(info);
  return info;
};

beforeEach(() => {
  source = mkdtempSync(path.join(tmpdir(), "zacp-standalone-"));
  mkdirSync(path.join(source, "dist"), { recursive: true });
  writeFingerprint(FP);
});

afterEach(() => {
  setStandaloneForTests(null);
  vi.unstubAllEnvs();
  rmSync(source, { recursive: true, force: true });
});

describe("a compiled executable is no Node (the backend's candidates)", () => {
  it("offers the interpreter its first launch ran on where the executable itself stood", () => {
    vi.stubEnv("ZCODE_NODE", "");
    // Windows searches PATH directly instead of calling the mocked "which".
    if (process.platform === "win32") {
      fake.whichNode = path.join(source, "node.exe");
      writeFileSync(fake.whichNode, "");
      vi.stubEnv("PATH", source);
      vi.stubEnv("PATHEXT", ".EXE");
    }
    asExecutable();
    const candidates = candidateNodeBinaries();
    expect(candidates).toContain(fake.whichNode);
    // the Node the editor started the package with, which no PATH may name
    expect(candidates).toContain("/real/node");
    expect(candidates).not.toContain(process.execPath);
  });
});

describe("inside a compiled executable", () => {
  it("finds its package's files in the package it was built from", () => {
    expect(asExecutable()).toBe(standaloneInfo());
    expect(isStandalone()).toBe(true);
    // the module URLs point into the bundle and are good for nothing
    expect(packageFile("dist/cli.js", "file:///$bunfs/root/cli.js")).toBe(
      path.join(source, "dist", "cli.js"),
    );
    expect(packageRequireAnchor()).toBe(path.join(source, "package.json"));
  });

  it("is stale once the dist it was built from carries another fingerprint", () => {
    asExecutable();
    expect(standaloneIsStale()).toBe(false);
    writeFingerprint("4".repeat(64));
    expect(standaloneIsStale()).toBe(true);
  });

  it("is stale when nothing is left at its own path, its dist unchanged — but not once that dist is gone", () => {
    asExecutable();
    const real = Object.getOwnPropertyDescriptor(process, "execPath")!;
    // swept by a later build while this process kept running from it
    const swept = path.join(source, "swept-away", "zcode-acp");
    Object.defineProperty(process, "execPath", { value: swept, configurable: true });
    try {
      expect(standaloneIsStale()).toBe(true);

      // nothing to hand to: an uninstalled package must not take its last executable with it
      rmSync(path.join(source, "dist"), { recursive: true, force: true });
      expect(standaloneIsStale()).toBe(false);
    } finally {
      Object.defineProperty(process, "execPath", real);
    }
  });

  it("reports the fingerprint it runs, never the one on disk", () => {
    asExecutable();
    writeFingerprint("4".repeat(64));
    expect(readCodeFingerprint()).toBe(FP);
    // asked about a dist on disk, it answers from the disk like anyone
    expect(readCodeFingerprint(path.join(source, "dist"))).toBe("4".repeat(64));
  });
});
