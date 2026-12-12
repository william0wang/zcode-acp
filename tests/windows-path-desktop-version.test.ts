import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { join, win32 } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resetResolveMemosForTests, resolveZcodeCommand } from "../src/backend/resolve.js";
import {
  catalogProbeDiagnostic,
  deferredProbeCapabilityVerified,
  desktopBundleEntryPath,
  desktopBundleVersion,
  resetDeferredProbeMemosForTests,
} from "../src/config/deferred-probe-capability.js";

// Synthetic Windows paths on every host. Only metadata and entry contents
// used by the real readers are backed by files, under the hermetic test home.
const { files, aliases } = vi.hoisted(() => ({
  files: new Map<string, string | undefined>(),
  aliases: new Map<string, string>(),
}));

vi.mock("node:path", async (getOriginal) => {
  const original = await getOriginal<typeof import("node:path")>();
  return { ...original, default: original.win32 };
});

vi.mock("node:child_process", async (getOriginal) => ({
  ...(await getOriginal<typeof import("node:child_process")>()),
  execFileSync: vi.fn(() => ""),
}));

vi.mock("node:crypto", async (getOriginal) => {
  const original = await getOriginal<typeof import("node:crypto")>();
  return { ...original, createHash: vi.fn(original.createHash) };
});

vi.mock("node:fs", async (getOriginal) => {
  const original = await getOriginal<typeof import("node:fs")>();
  const absent = () => Object.assign(new Error("fixture is absent"), { code: "ENOENT" });
  return {
    ...original,
    existsSync: vi.fn((file: string) => files.has(file) || aliases.has(file)),
    statSync(file: string) {
      return { isFile: () => files.has(file) };
    },
    realpathSync(file: string) {
      const alias = aliases.get(file);
      if (alias !== undefined) return alias;
      if (files.has(file)) return file;
      throw absent();
    },
    openSync(file: string, flags: number) {
      const stored = files.get(aliases.get(file) ?? file);
      if (stored === undefined) throw absent();
      return original.openSync(stored, flags);
    },
  };
});

const localAppData = "C:\\profile";
const installedResources = win32.join(localAppData, "Programs", "ZCode", "resources");
const installedEntry = win32.join(installedResources, "glm", "zcode.cjs");
const customResources = "D:\\desktop\\resources";
const customDir = win32.join(customResources, "glm");
const customEntry = win32.join(customDir, "zcode.cjs");
const earlierDir = "C:\\earlier";
const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;

function sourceFile(name: string, content: string): string {
  const diskPath = join(process.env.HOME!, name);
  writeFileSync(diskPath, content);
  return diskPath;
}

function desktopMetadata(resources: string): string {
  return win32.join(resources, "app", "package.json");
}

describe("Windows PATH desktop selection", () => {
  beforeEach(() => {
    Object.defineProperty(process, "platform", { value: "win32" });
    vi.stubEnv("LOCALAPPDATA", localAppData);
    vi.stubEnv("ProgramFiles", "C:\\programs");
    vi.stubEnv("SystemRoot", undefined);
    vi.stubEnv("ZCODE_BIN", undefined);
    vi.stubEnv("ZCODE_NODE", process.execPath);
    vi.stubEnv("PATH", customDir);
    vi.stubEnv("PATHEXT", ".EXE;.CMD;.Js;.cJs");
    files.set(installedEntry, undefined);
    files.set(
      desktopMetadata(installedResources),
      sourceFile("installed.json", '{"version":"3.13.0"}'),
    );
    files.set(customEntry, sourceFile("custom.cjs", "// Fake entry"));
    files.set(desktopMetadata(customResources), sourceFile("custom.json", '{"version":"4.2.0"}'));
    files.set(process.execPath, undefined);
  });

  afterEach(() => {
    Object.defineProperty(process, "platform", originalPlatform);
    vi.unstubAllEnvs();
    vi.clearAllMocks();
    files.clear();
    aliases.clear();
    resetResolveMemosForTests();
    resetDeferredProbeMemosForTests();
  });

  it.each(["zcode", "zcode.exe", "zcode.cmd", "zcode.js"])(
    "honors the first match %s even beside a desktop entry",
    (name) => {
      const earlierHit = win32.join(customDir, name);
      // A JS alias with the wrong raw spelling is still a CLI candidate.
      if (name.endsWith(".js")) aliases.set(earlierHit, customEntry);
      else files.set(earlierHit, undefined);
      expect(desktopBundleVersion()).toBe("3.13.0");
      expect(resolveZcodeCommand()).toContain(earlierHit);
    },
  );

  it("selects zcode.cjs when PATHEXT orders it before a wrapper in the same directory", () => {
    files.set(win32.join(customDir, "zcode.cmd"), undefined);
    vi.stubEnv("PATHEXT", ".cJs;.CMD");
    expect(desktopBundleVersion()).toBe("4.2.0");
    expect(resolveZcodeCommand()).toContain(customEntry);
  });

  it("does not read a later bundle when the first zcode.cjs lacks desktop metadata", () => {
    const invalidEntry = win32.join(earlierDir, "zcode.cjs");
    files.set(invalidEntry, undefined);
    vi.stubEnv("PATH", `${earlierDir};${customDir}`);
    expect(desktopBundleEntryPath()).toBe(installedEntry);
    expect(resolveZcodeCommand()).toContain(invalidEntry);
  });

  it.each([
    { bin: "" },
    { bin: "zcode.cmd" },
    { extensions: ".EXE;.CMD" },
    { extensions: undefined },
  ])("keeps published discovery without a PATH walk for %j", ({ bin, extensions }) => {
    if (bin !== undefined) vi.stubEnv("ZCODE_BIN", bin);
    else vi.stubEnv("PATHEXT", extensions);
    expect(desktopBundleEntryPath()).toBe(installedEntry);
    expect(existsSync).not.toHaveBeenCalled();
  });

  it("keeps the explicit desktop override without looking at PATH", () => {
    vi.stubEnv("ZCODE_BIN", customEntry);
    expect(desktopBundleEntryPath()).toBe(customEntry);
    expect(existsSync).not.toHaveBeenCalled();
  });

  it("keeps published discovery on POSIX with no Windows PATH walk", () => {
    Object.defineProperty(process, "platform", { value: "linux" });
    const linuxEntry = "/opt/ZCode/resources/glm/zcode.cjs";
    files.set(linuxEntry, undefined);
    expect(desktopBundleEntryPath()).toBe(linuxEntry);
    expect(existsSync).not.toHaveBeenCalled();
  });

  it.each(["\\\\some-host\\share", ".\\relative", "\\rooted", "D:drive-relative"])(
    "stops before touching the uncheckable PATH directory %s",
    (uncheckable) => {
      vi.stubEnv("PATH", `;${earlierDir};${uncheckable};${customDir}`);
      expect(desktopBundleEntryPath()).toBe(installedEntry);
      expect(
        vi.mocked(existsSync).mock.calls.map(([candidate]) => win32.dirname(String(candidate))),
      ).toEqual(Array.from({ length: 5 }, () => earlierDir));
      expect(execFileSync).not.toHaveBeenCalled();

      expect(resolveZcodeCommand()).toContain(customEntry);
      vi.mocked(existsSync).mockClear();
      expect(desktopBundleEntryPath()).toBe(installedEntry);
      expect(existsSync).not.toHaveBeenCalled();
    },
  );

  it("skips an inaccessible candidate like the normal launcher", () => {
    vi.mocked(existsSync).mockImplementationOnce(() => {
      throw Object.assign(new Error("not accessible"), { code: "EACCES" });
    });
    expect(desktopBundleVersion()).toBe("4.2.0");
    expect(execFileSync).not.toHaveBeenCalled();
    expect(resolveZcodeCommand()).toContain(customEntry);
  });

  it("honors a previously chosen wrapper even after it has disappeared", () => {
    const wrapper = win32.join(earlierDir, "zcode.cmd");
    files.set(wrapper, undefined);
    vi.stubEnv("PATH", `${earlierDir};${customDir}`);
    expect(resolveZcodeCommand()[0]).toBe(wrapper);
    files.delete(wrapper);
    vi.mocked(existsSync).mockClear();
    expect(desktopBundleEntryPath()).toBe(installedEntry);
    expect(existsSync).not.toHaveBeenCalled();
  });

  it.each([true, false])("observes a late PATH install only before launch (%s)", (installFirst) => {
    const entrySource = files.get(customEntry);
    files.delete(customEntry);
    expect(desktopBundleVersion()).toBe("3.13.0");
    if (!installFirst) expect(resolveZcodeCommand()).toContain(installedEntry);
    files.set(customEntry, entrySource);
    expect(resolveZcodeCommand()).toContain(installFirst ? customEntry : installedEntry);
    expect(desktopBundleVersion()).toBe(installFirst ? "4.2.0" : "3.13.0");
  });

  it("keeps the published entry chosen by the launcher if an earlier install appears", () => {
    files.delete(customEntry);
    files.delete(installedEntry);
    const machineResources = "C:\\programs\\ZCode\\resources";
    const machineEntry = win32.join(machineResources, "glm", "zcode.cjs");
    files.set(machineEntry, undefined);
    files.set(desktopMetadata(machineResources), sourceFile("machine.json", '{"version":"4.2.0"}'));
    expect(resolveZcodeCommand()).toContain(machineEntry);

    files.set(installedEntry, undefined);
    expect(desktopBundleEntryPath()).toBe(machineEntry);
    expect(desktopBundleVersion()).toBe("4.2.0");
  });

  it("retries metadata validation for a PATH entry already selected by the launcher", () => {
    const metadata = desktopMetadata(customResources);
    const source = files.get(metadata);
    files.delete(metadata);
    expect(resolveZcodeCommand()).toContain(customEntry);
    expect(desktopBundleVersion()).toBe("3.13.0");

    files.set(metadata, source);
    expect(desktopBundleVersion()).toBe("4.2.0");
  });

  it("rechecks a gate-first match after the launcher chooses an earlier wrapper", () => {
    const wrapper = win32.join(earlierDir, "zcode.cmd");
    vi.stubEnv("PATH", `${earlierDir};${customDir}`);
    expect(desktopBundleVersion()).toBe("4.2.0");
    files.set(wrapper, undefined);
    expect(resolveZcodeCommand()[0]).toBe(wrapper);
    expect(desktopBundleVersion()).toBe("3.13.0");
  });

  it("keeps the version unknown when the selected bundle's metadata is unreadable", () => {
    files.set(desktopMetadata(customResources), sourceFile("broken.json", "{"));
    expect(resolveZcodeCommand()).toContain(customEntry);
    expect(desktopBundleVersion()).toBeUndefined();
    expect(desktopBundleEntryPath()).toBe(customEntry);
  });

  it("reads metadata at the validated path even when the PATH alias has moved", () => {
    files.set(installedEntry, files.get(customEntry));
    aliases.set(customEntry, installedEntry);
    expect(resolveZcodeCommand()).toContain(customEntry);
    expect(catalogProbeDiagnostic()).toContain("version=3.13.0");

    const unrelatedEntry = win32.join(customResources, "cli", "wrapper.cjs");
    files.set(unrelatedEntry, files.get(customEntry));
    aliases.set(customEntry, unrelatedEntry);
    expect(desktopBundleVersion()).toBe("3.13.0");
  });

  it("rejects probe state if a fixed-layout alias is replaced after version selection", () => {
    const installedDir = win32.dirname(installedEntry);
    vi.stubEnv("PATH", installedDir);
    aliases.set(installedEntry, customEntry);
    expect(resolveZcodeCommand()).toContain(installedEntry);
    expect(desktopBundleVersion()).toBe("4.2.0");

    aliases.delete(installedEntry);
    aliases.set(installedDir, installedDir);
    files.set(installedEntry, files.get(customEntry));
    expect(catalogProbeDiagnostic()).toBe("catalog probe: desktop bundle unavailable");
    expect(createHash).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "keeps the custom launch path ineligible with a matching pin (alias=%s)",
    (alias) => {
      if (alias) {
        files.set(installedEntry, files.get(customEntry));
        files.set(desktopMetadata(installedResources), files.get(desktopMetadata(customResources)));
        aliases.set(customEntry, installedEntry);
      }
      const hash = createHash("sha256");
      const pin = "cef22d5b7c8fd5dcc068a6638fe1c588b07c65a1e84b75565d5b221569357c9b";
      vi.spyOn(hash, "digest").mockReturnValueOnce(pin);
      vi.mocked(createHash).mockReturnValueOnce(hash);
      expect(resolveZcodeCommand()).toContain(customEntry);
      expect(catalogProbeDiagnostic()).toContain(`sha256=${pin} pin=match probe=path-ineligible`);
      expect(
        deferredProbeCapabilityVerified([process.execPath, customEntry, "app-server", "--stdio"]),
      ).toBe(false);
    },
  );
});
