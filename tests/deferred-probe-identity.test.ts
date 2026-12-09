import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

/** Counts real fs calls so the bundle-state memo is observable: a cold state
 * read opens the entry for the chunked sha256 plus one metadata read (the
 * asar header on Windows/Linux, Info.plist on macOS — both fd-based, so no
 * readFileSync); a memoized check opens nothing. */
const reads = vi.hoisted(() => ({ count: 0, opens: 0 }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    readFileSync: (...args: unknown[]) => {
      reads.count++;
      return (actual.readFileSync as (...a: unknown[]) => unknown)(...args);
    },
    openSync: (...args: unknown[]) => {
      reads.opens++;
      return (actual.openSync as (...a: unknown[]) => unknown)(...args);
    },
  };
});

import {
  auditedBundleMatches,
  boundDeferredProbeCommand,
  catalogProbeDiagnostic,
  deferredProbeCapabilityVerified,
  desktopBundleEntryPath,
  readAsarPackageVersion,
  resetDeferredProbeMemosForTests,
} from "../src/config/deferred-probe-capability.js";

const entry = desktopBundleEntryPath();
const oldDigest = "26785f28ab8fb9f8b0f3821f2bf71d294f4d0b8bf28108785292f86c7e14090d";
const newDigest = "08726b5ef69e1e9072828baa4656713cb3aac93bb096938681278c5600312b2c";
const fourDigest = "0de95ddd65d7712a3beeccc8ee6de53ea0ce96338eb427e52b2717ba2f3afe19";
const fourOneTwoDigest = "4d21a0e0fce9d961c80de5f11045cf56d7ccc890aae76f513f3437901e284b1d";
const fourTwoDigest = "cef22d5b7c8fd5dcc068a6638fe1c588b07c65a1e84b75565d5b221569357c9b";
const installedDigest = existsSync(entry)
  ? createHash("sha256").update(readFileSync(entry)).digest("hex")
  : "";
const installed =
  installedDigest === oldDigest ||
  installedDigest === newDigest ||
  installedDigest === fourDigest ||
  installedDigest === fourOneTwoDigest ||
  installedDigest === fourTwoDigest;
// Two-tier execution: the probe runs only from the FIXED published directories.
// A Registry-discovered install (user-writable HKCU keys) is discovery-only —
// the diagnostic says so, and the probe tests below read that verdict rather
// than assuming every installed bundle is probe-eligible.
const probeEligible = / probe=path-eligible$/.test(catalogProbeDiagnostic());

describe("deferred capability identity", () => {
  it("reports bundle diagnostics without starting a backend", () => {
    expect(catalogProbeDiagnostic()).toMatch(
      /^catalog probe: (desktop bundle unavailable|version=.* sha256=[a-f0-9]{64} pin=(match|mismatch) probe=path-(eligible|ineligible))$/,
    );
  });
  it("only trusts audited version and digest pairs", () => {
    expect(auditedBundleMatches("3.18.0", oldDigest)).toBe(true);
    expect(auditedBundleMatches("3.18.2", newDigest)).toBe(true);
    expect(auditedBundleMatches("4.0.0", fourDigest)).toBe(true);
    expect(auditedBundleMatches("4.1.2", fourOneTwoDigest)).toBe(true);
    expect(auditedBundleMatches("4.2.0", fourTwoDigest)).toBe(true);
    expect(auditedBundleMatches("3.18.2", oldDigest)).toBe(false);
    expect(auditedBundleMatches("3.18.0", newDigest)).toBe(false);
    expect(auditedBundleMatches("4.0.0", newDigest)).toBe(false);
    expect(auditedBundleMatches("4.1.2", fourDigest)).toBe(false);
    expect(auditedBundleMatches("4.2.0", fourOneTwoDigest)).toBe(false);
    expect(auditedBundleMatches("3.18.3", newDigest)).toBe(false);
    expect(auditedBundleMatches("__proto__", newDigest)).toBe(false);
  });
  it.runIf(installed)(
    "accepts only the exact audited desktop bundle selected by the launch argv",
    () => {
      const argv = [process.execPath, entry, "app-server", "--stdio"];
      expect(deferredProbeCapabilityVerified(argv)).toBe(probeEligible);
      if (!probeEligible) {
        // A Registry-discovered location stays discovery-only: byte-identical
        // audited bytes from there still must not execute the probe.
        expect(boundDeferredProbeCommand(argv)).toBeNull();
      }
    },
  );
  it.runIf(installed && probeEligible)(
    "reads the bundle state once per process across capability checks",
    () => {
      resetDeferredProbeMemosForTests();
      reads.count = 0;
      reads.opens = 0;
      const argv = [process.execPath, entry, "app-server", "--stdio"];
      expect(deferredProbeCapabilityVerified(argv)).toBe(true);
      // The entry bytes are hashed once (one open) plus the metadata opens:
      // the plist on macOS, the unpacked package.json OR the archive
      // (a missing unpacked manifest costs its own open attempt) elsewhere —
      // and no readFileSync: every metadata read is fd-based.
      const unpackedPkg = path.join(path.dirname(path.dirname(entry)), "app", "package.json");
      const metadataOpens = process.platform === "darwin" ? 1 : existsSync(unpackedPkg) ? 1 : 2;
      const expectedOpens = 1 + metadataOpens;
      const expectedReads = 0;
      expect(reads.opens).toBe(expectedOpens);
      expect(reads.count).toBe(expectedReads);
      expect(deferredProbeCapabilityVerified(argv)).toBe(true);
      expect(boundDeferredProbeCommand(argv)).not.toBeNull();
      expect(reads.opens).toBe(expectedOpens);
      expect(reads.count).toBe(expectedReads);
      resetDeferredProbeMemosForTests();
    },
  );
  it("reads package.json version from an Electron app.asar header", () => {
    const dir = mkdtempSync(path.join(process.env.HOME!, "asar-ver-"));
    const asarPath = path.join(dir, "app.asar");
    const pkgBytes = Buffer.from(JSON.stringify({ name: "zcode", version: "3.18.2" }), "utf8");
    const headerJson = Buffer.from(
      JSON.stringify({ files: { "package.json": { size: pkgBytes.length, offset: "0" } } }),
      "utf8",
    );
    const alignedLen = (headerJson.length + 3) & ~3;
    const sizeBuf = Buffer.alloc(16);
    sizeBuf.writeUInt32LE(4, 0);
    sizeBuf.writeUInt32LE(8 + alignedLen, 4);
    sizeBuf.writeUInt32LE(4 + alignedLen, 8);
    sizeBuf.writeUInt32LE(headerJson.length, 12);
    const pad = Buffer.alloc(alignedLen - headerJson.length);
    writeFileSync(asarPath, Buffer.concat([sizeBuf, headerJson, pad, pkgBytes]));

    expect(readAsarPackageVersion(asarPath)).toBe("3.18.2");
  });
  it("rejects wrappers, unknown executables, and misleading command arguments", () => {
    for (const argv of [
      ["zcode", "app-server", "--stdio"],
      ["/usr/local/bin/node", "/tmp/zcode.cjs", "app-server", "--stdio"],
      [
        "/usr/bin/env",
        "node",
        "/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs",
        "app-server",
        "--stdio",
      ],
      [process.execPath, entry, "app-server", "--stdio", "--require", "/tmp/hook.js"],
      [
        "/usr/local/bin/node",
        "--require",
        "/tmp/hook.js",
        "/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs",
        "app-server",
        "--stdio",
      ],
      [],
    ])
      expect(deferredProbeCapabilityVerified(argv)).toBe(false);
  });
  it.runIf(installed && probeEligible)(
    "executes only the bytes checked in the child and preserves entry identity",
    () => {
      const dir = mkdtempSync(path.join(process.env.HOME!, "bound-loader-"));
      const fixture = path.join(dir, "entry.cjs");
      const source =
        "process.stdout.write(JSON.stringify([__filename, require.main === module, process.argv.slice(1)]))";
      writeFileSync(fixture, source);
      const hash = createHash("sha256").update(source).digest("hex");
      const command = boundDeferredProbeCommand([
        process.execPath,
        entry,
        "app-server",
        "--stdio",
      ])!;
      const script = command[2]!
        .replace(JSON.stringify(entry), JSON.stringify(fixture))
        .replace(installedDigest, hash);
      const run = () =>
        spawnSync(process.execPath, ["-e", script, fixture, "app-server", "--stdio"], {
          encoding: "utf8",
          env: { PATH: process.env.PATH },
        });
      const valid = run();
      expect(valid.status).toBe(0);
      expect(JSON.parse(valid.stdout)).toEqual([fixture, true, [fixture, "app-server", "--stdio"]]);
      writeFileSync(fixture, 'process.stdout.write("unexpected execution")');
      const tampered = run();
      expect(tampered.status).toBe(78);
      expect(tampered.stdout).toBe("");
    },
  );
});
