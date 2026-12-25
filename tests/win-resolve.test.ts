/**
 * Windows discovery unit tests for backend/resolve.ts.
 *
 * These pin the win32 branches added for the Windows adaptation: the
 * PATHEXT-aware PATH scan, the platform-aware node candidate list, and the
 * desktop bundle locations (both the per-user LOCALAPPDATA layout and the
 * machine-wide Program Files layout this machine actually uses).
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

import {
  bundledZcodeCandidates,
  candidateNodeBinaries,
  nodeSupportsBackendRuntime,
  parseRegUninstallLocations,
  resetResolveMemosForTests,
  resolveZcodeCommand,
  windowsPathWhich,
} from "../src/backend/resolve.js";
import {
  catalogProbeDiagnostic,
  deferredProbeCapabilityVerified,
  desktopBundleAtLeast,
  desktopBundleVersion,
  resetDeferredProbeMemosForTests,
} from "../src/config/deferred-probe-capability.js";
import { v2AgentCapabilities } from "../src/v2/initialize.js";

const isWin = process.platform === "win32";

describe("windowsPathWhich", () => {
  it.skipIf(!isWin)("finds node on PATH with its real extension", () => {
    const found = windowsPathWhich("node");
    expect(found).toBeTruthy();
    expect(found!.toLowerCase()).toMatch(/node\.exe$/);
    expect(existsSync(found!)).toBe(true);
  });

  it.skipIf(!isWin)("resolves a .cmd shim (zcode-style launcher)", () => {
    // A temp dir with a fake .cmd on PATH proves the PATHEXT scan works.
    const tmp = mkdtempSync(path.join(os.tmpdir(), "which-"));
    const shim = path.join(tmp, "fakebin.cmd");
    writeFileSync(shim, "@echo ok\r\n");
    const prevPath = process.env.PATH;
    const prevExt = process.env.PATHEXT;
    process.env.PATH = tmp;
    process.env.PATHEXT = ".COM;.EXE;.BAT;.CMD";
    try {
      const found = windowsPathWhich("fakebin");
      expect(found?.toLowerCase()).toBe(shim.toLowerCase());
    } finally {
      process.env.PATH = prevPath;
      process.env.PATHEXT = prevExt;
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it.skipIf(!isWin)("returns null for a binary that does not exist", () => {
    expect(windowsPathWhich("definitely-not-a-real-bin-xyz")).toBeNull();
  });
});

describe("candidateNodeBinaries", () => {
  it.skipIf(!isWin)("includes the bridge's own executable first (non-Electron)", () => {
    // Isolate from ambient ZCODE_NODE (e.g. fnm/host env), which intentionally
    // takes precedence over process.execPath when set.
    vi.stubEnv("ZCODE_NODE", undefined);
    try {
      const cands = candidateNodeBinaries();
      // On this machine the system node IS the Program Files install, so the
      // dedupe may legitimately collapse the list to one entry.
      expect(cands[0]).toBe(process.execPath);
      expect(cands.length).toBeGreaterThanOrEqual(1);
      expect(cands.some((c) => /nodejs[/\\]node\.exe$/i.test(c))).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.skipIf(!isWin)("places ZCODE_NODE ahead of the bridge's own executable when set", () => {
    const customNode = path.join(os.tmpdir(), "custom-zcode-node.exe");
    vi.stubEnv("ZCODE_NODE", customNode);
    try {
      const cands = candidateNodeBinaries();
      expect(cands[0]).toBe(customNode);
      expect(cands[1]).toBe(process.execPath);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("never repeats a candidate", () => {
    const seen = new Set(candidateNodeBinaries());
    expect(seen.size).toBe(candidateNodeBinaries().length);
  });
});

describe("nodeSupportsBackendRuntime", () => {
  it("accepts the running node (sqlite + sea both load)", () => {
    expect(nodeSupportsBackendRuntime(process.execPath)).toBe(true);
  });

  // A fake interpreter that exits 1 on the -e probe stands in for bun's node
  // shim: it answers --version but dies on `require('node:sea')` ("No such
  // built-in module", observed bun 1.4.3/1.4.5 against the 4.0 CLI).
  it.skipIf(isWin)("rejects an interpreter that fails the module probe", () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "sea-probe-"));
    const fake = path.join(tmp, "fake-node");
    writeFileSync(fake, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    try {
      resetResolveMemosForTests();
      expect(nodeSupportsBackendRuntime(fake)).toBe(false);
    } finally {
      resetResolveMemosForTests();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("rejects a missing binary path", () => {
    expect(nodeSupportsBackendRuntime("/nonexistent/node-xyz")).toBe(false);
  });
});

describe("bundledZcodeCandidates", () => {
  it.skipIf(!isWin)("covers both Windows install layouts", () => {
    const cands = bundledZcodeCandidates();
    expect(
      cands.some((c) => c.toLowerCase().includes("localappdata") || /appdata[/\\]local/i.test(c)),
    ).toBe(true);
    expect(cands.some((c) => /program files[/\\]zcode/i.test(c))).toBe(true);
  });

  it.skipIf(!isWin)("deduplicates candidates", () => {
    const cands = bundledZcodeCandidates();
    // Exact NORMALIZED uniqueness — the aggregate dedupe no longer folds
    // case (a folded duplicate could make the list disagree with what the
    // tiered scans select), so case-variant Registry entries may both
    // appear; only same-spelling duplicates may not.
    const norm = cands.map((c) => path.normalize(c));
    expect(new Set(norm).size).toBe(cands.length);
  });
});

describe("parseRegUninstallLocations", () => {
  it("extracts InstallLocation from ZCode registry query output", () => {
    const output = `
HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\268ce9e6-a30b-5890-ad18-d4b3ebba5377
    DisplayName    REG_SZ    ZCode 3.18.2
    InstallLocation    REG_SZ    D:\\Develop\\Agent\\Zcode
    UninstallString    REG_SZ    "D:\\Develop\\Agent\\Zcode\\Uninstall ZCode.exe"

HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\OtherApp
    DisplayName    REG_SZ    Some Other App
    InstallLocation    REG_SZ    C:\\OtherApp
`;
    const locations = parseRegUninstallLocations(output);
    expect(locations).toEqual(["D:\\Develop\\Agent\\Zcode"]);
  });

  it("returns empty array for output without ZCode", () => {
    const output = `
HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\OtherApp
    DisplayName    REG_SZ    Some Other App
    InstallLocation    REG_SZ    C:\\OtherApp
`;
    expect(parseRegUninstallLocations(output)).toEqual([]);
  });

  it("handles empty or garbage output gracefully", () => {
    expect(parseRegUninstallLocations("")).toEqual([]);
    expect(
      parseRegUninstallLocations(
        "ERROR: The system was unable to find the specified registry key or value.",
      ),
    ).toEqual([]);
  });
});

describe("resolveZcodeCommand", () => {
  it("launches a .cjs entry through an explicit sqlite-capable node", { timeout: 30000 }, () => {
    // Deterministic inputs (tests/resolve.test.ts pattern): bare discovery
    // depends on the machine having the desktop app or zcode on PATH — a
    // CI runner has neither, so the resolver legitimately falls back to the
    // bare `zcode` name and the node assertion below would fail there.
    const prevBin = process.env.ZCODE_BIN;
    const prevNode = process.env.ZCODE_NODE;
    process.env.ZCODE_BIN = "/nonexistent/zcode.cjs";
    process.env.ZCODE_NODE = process.execPath;
    try {
      const argv = resolveZcodeCommand();
      expect(argv.length).toBeGreaterThanOrEqual(4);
      expect(argv[0]!.toLowerCase()).toMatch(/node(\.exe)?$/);
      expect(argv).toContain("app-server");
      expect(argv).toContain("--stdio");
      expect(argv.some((a) => /zcode(\.cjs)?$/i.test(a))).toBe(true);
    } finally {
      if (prevBin === undefined) delete process.env.ZCODE_BIN;
      else process.env.ZCODE_BIN = prevBin;
      if (prevNode === undefined) delete process.env.ZCODE_NODE;
      else process.env.ZCODE_NODE = prevNode;
    }
  });

  it.skipIf(!isWin)("resolves the real desktop zcode.cjs on this machine layout", () => {
    const desktop = "C:\\Program Files\\ZCode\\resources\\glm\\zcode.cjs";
    if (!existsSync(desktop)) return; // layout guard for other machines
    const prev = process.env.ZCODE_BIN;
    process.env.ZCODE_BIN = desktop;
    try {
      const argv = resolveZcodeCommand();
      expect(argv[0]!.toLowerCase()).toMatch(/node(\.exe)?$/);
      expect(argv.some((a) => a.toLowerCase() === desktop.toLowerCase())).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.ZCODE_BIN;
      else process.env.ZCODE_BIN = prev;
    }
  });
});

describe.skipIf(!isWin)("Windows PATH desktop version", () => {
  const versions = [
    { pathVersion: "4.2.0", installedVersion: "3.13.0", meetsBackendFloor: true },
    { pathVersion: "3.13.0", installedVersion: "4.2.0", meetsBackendFloor: false },
  ];
  it.each(versions.flatMap((pair) => ["gate", "launch"].map((first) => ({ ...pair, first }))))(
    "uses $pathVersion when $first runs first",
    ({ first, pathVersion, installedVersion, meetsBackendFloor }) => {
      const root = mkdtempSync(path.join(os.tmpdir(), "zacp desktop version "));
      function expectVersionAndCapabilities(): void {
        expect(desktopBundleVersion()).toBe(pathVersion);
        // ensureBackend warns below this floor and continues with the selected bundle.
        expect(desktopBundleAtLeast("4.0.0")).toBe(meetsBackendFloor);
        expect(v2AgentCapabilities()).not.toHaveProperty("_meta.zcode.rewind");
      }
      function writeBundle(resources: string, version: string): string {
        const entryDir = path.join(resources, "glm");
        const appDir = path.join(resources, "app");
        mkdirSync(entryDir, { recursive: true });
        mkdirSync(appDir, { recursive: true });
        writeFileSync(path.join(appDir, "package.json"), JSON.stringify({ version }));
        const entry = path.join(entryDir, "zcode.cjs");
        writeFileSync(
          entry,
          `process.stdout.write(JSON.stringify([${JSON.stringify(version)}, ...process.argv.slice(2, 4)]));`,
        );
        return entry;
      }
      try {
        const localAppData = path.join(root, "local");
        const entry = writeBundle(path.join(root, "custom", "resources"), pathVersion);
        writeBundle(path.join(localAppData, "Programs", "ZCode", "resources"), installedVersion);
        vi.stubEnv("LOCALAPPDATA", localAppData);
        vi.stubEnv("ProgramFiles", root);
        vi.stubEnv("ZCODE_BIN", undefined);
        vi.stubEnv("ZCODE_NODE", process.execPath);
        vi.stubEnv("NODE_OPTIONS", undefined);
        vi.stubEnv("NODE_PATH", undefined);
        vi.stubEnv("PATH", path.dirname(entry));
        vi.stubEnv("PATHEXT", ".COM;.EXE;.CMD;.cJs");
        resetResolveMemosForTests();
        resetDeferredProbeMemosForTests();

        if (first === "gate") expectVersionAndCapabilities();
        const argv = resolveZcodeCommand();
        const backend = spawnSync(argv[0]!, argv.slice(1), { encoding: "utf8", timeout: 10000 });
        expect(argv).toContain(entry);
        expect(backend.status, backend.error?.message ?? backend.stderr).toBe(0);
        expect(JSON.parse(backend.stdout)).toEqual([pathVersion, "app-server", "--stdio"]);
        expectVersionAndCapabilities();
        expect(catalogProbeDiagnostic()).toContain("probe=path-ineligible");
        expect(deferredProbeCapabilityVerified(argv)).toBe(false);
      } finally {
        vi.unstubAllEnvs();
        resetResolveMemosForTests();
        resetDeferredProbeMemosForTests();
        rmSync(root, { recursive: true, force: true });
      }
    },
    30000,
  );
});

describe("builtinProviderEnv", () => {
  it.skipIf(!isWin)("injects both provider-table env vars next to the desktop bundle", async () => {
    const desktop = "C:\\Program Files\\ZCode\\resources\\glm\\zcode.cjs";
    if (!existsSync(desktop)) return;
    const { builtinProviderEnv } = await import("../src/backend/resolve.js");
    const env = builtinProviderEnv(desktop);
    expect(env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE?.toLowerCase()).toContain(
      "config\\provider\\zcode-builtin.json",
    );
    expect(env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE ?? "").toBeTruthy();
  });
});

afterAll(() => {
  // env restoration is per-test; nothing global to clean
});
