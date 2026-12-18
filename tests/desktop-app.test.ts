/**
 * Desktop workbench launcher (src/desktop-app.ts): the bare `zcode-acp`
 * invocation launches the ZCode ACP desktop app instead of the retired
 * embedded Martty TUI.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { desktopAppCandidates, launchDesktopApp } from "../src/desktop-app.js";

describe("desktop app launcher", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function tempDir(): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), "zcode-acp-desktop-"));
    dirs.push(dir);
    return dir;
  }

  it("puts ZCODE_ACP_APP_PATH first on every platform", () => {
    const env = { ZCODE_ACP_APP_PATH: "/custom/ZCode-acp", HOME: "/home/u" };
    for (const platform of ["darwin", "linux", "win32"] as const) {
      expect(desktopAppCandidates(platform, env)[0]).toBe(path.resolve("/custom/ZCode-acp"));
    }
  });

  it("probes the per-platform install locations", () => {
    expect(desktopAppCandidates("darwin", { HOME: "/Users/u" })).toEqual([
      "/Users/u/Applications/ZCode-acp.app",
      "/Applications/ZCode-acp.app",
    ]);
    expect(desktopAppCandidates("linux", { HOME: "/home/u", ZCODE_ACP_APP_PATH: "" })).toEqual([
      "/home/u/.local/bin/ZCode-acp",
      "/usr/local/bin/ZCode-acp",
      "/opt/ZCode-acp/ZCode-acp",
    ]);
    expect(
      desktopAppCandidates("win32", {
        HOME: "C:\\Users\\u",
        LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local",
        ProgramFiles: "C:\\Program Files",
      }),
    ).toEqual([
      "C:\\Users\\u\\AppData\\Local\\Programs\\ZCode ACP\\ZCode-acp.exe",
      "C:\\Program Files\\ZCode ACP\\ZCode-acp.exe",
    ]);
  });

  it("reports not-installed without spawning when the app is absent", async () => {
    const dir = tempDir();
    const result = await launchDesktopApp("linux", {
      ZCODE_ACP_APP_PATH: path.join(dir, "missing"),
      HOME: dir,
    });
    expect(result.ok).toBe(false);
    expect(result).toMatchObject({ reason: "not-installed" });
  });

  it("reports spawn-failed when the executable cannot start", async () => {
    const dir = tempDir();
    const app = path.join(dir, "ZCode-acp");
    // exists (satisfies the probe) but not executable → EACCES on spawn
    writeFileSync(app, "not executable");
    const result = await launchDesktopApp("linux", { ZCODE_ACP_APP_PATH: app, HOME: dir });
    if (process.platform === "win32") return;
    expect(result.ok).toBe(false);
    expect(result).toMatchObject({ reason: "spawn-failed" });
  });
});
