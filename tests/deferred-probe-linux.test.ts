/**
 * Linux desktop-bundle gate (src/config/deferred-probe-capability.ts).
 *
 * Linux bundles carry no Info.plist: the audited entry is one of the bundled
 * locations, and the desktop version is the package.json inside app.asar —
 * the read the Windows branch already does. The locations are absolute
 * constants (/opt, /usr/lib), so a path overlay stands in for the packages: a
 * virtual path resolves to a real fixture file under the hermetic HOME.
 * `existsSync` answers from the overlay ALONE for the audited locations, so a
 * desktop bundle installed on the test machine cannot leak into a case.
 */

import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The audited locations, hoisted with the overlay: vi.mock factories run
// before the module body, so they cannot read consts declared below them.
const { fs, DEB_ENTRY, SHARE_ENTRY, ARCH_ENTRY, MACOS_ENTRY } = vi.hoisted(() => ({
  fs: {
    /** Virtual path -> the real file that stands in for it. */
    files: new Map<string, string>(),
    /** While set, the audited locations answer from `files` alone. */
    masked: true,
    /** Virtual paths whose open answers EACCES (present, but unreadable). */
    denied: new Set<string>(),
    /** While set, a Registry query answers this text instead of "". */
    regOutput: "",
  },
  DEB_ENTRY: "/opt/ZCode/resources/glm/zcode.cjs",
  SHARE_ENTRY: "/usr/share/zcode/resources/glm/zcode.cjs",
  ARCH_ENTRY: "/usr/lib/zcode/glm/zcode.cjs",
  MACOS_ENTRY: "/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs",
}));
// The gate's candidate list must not consult the host Registry (an exec with
// a 3s timeout, and host-dependent content — this machine's own custom
// install would leak into the derived lists). The resolver calls its own
// windowsRegistryZcodeLocations internally, so the mock must intercept the
// exec itself — by ABSOLUTE path on win32 (F4: %SystemRoot%\System32\reg.exe)
// and bare `reg` elsewhere: `reg query` answers `fs.regOutput` ("" unless a
// case sets it), everything else real.
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const real = actual.execFileSync as (...args: unknown[]) => unknown;
  const isRegQuery = (file: unknown) =>
    typeof file === "string" &&
    (file === "reg" || file.toLowerCase().replace(/\\/g, "/").endsWith("system32/reg.exe"));
  return {
    ...actual,
    execFileSync: (file: unknown, ...rest: unknown[]) => {
      execs.push(String(file));
      if (isRegQuery(file)) return fs.regOutput;
      return real(file, ...rest);
    },
  };
});
// Every execFileSync the flows under test attempt — a Registry query must not
// happen at all where a drive-qualified path or an earlier tier answers first.
const { execs } = vi.hoisted(() => ({ execs: [] as string[] }));
// warn() is the pin-mismatch signal: asserting it stays SILENT for a
// custom-install entry proves the execution allow-list is consulted BEFORE
// the pin check (if the pin ran first, the unaudited bytes would warn).
const { warns } = vi.hoisted(() => ({ warns: [] as string[] }));
vi.mock("../src/utils.js", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    warn: (msg: string) => {
      warns.push(String(msg));
    },
  };
});
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const real = (name: string) => actual[name] as (...args: unknown[]) => unknown;
  const audited = new Set([DEB_ENTRY, SHARE_ENTRY, ARCH_ENTRY, MACOS_ENTRY]);
  // Virtual keys are POSIX spellings, but the module derives sibling paths
  // with the host's path.join — which backslash-ifies them on win32.
  // Normalizing separators on every lookup keeps the overlay hit either way.
  const norm = (p: unknown): string => String(p).replace(/\\/g, "/");
  const standIn = (p: unknown) => fs.files.get(norm(p)) ?? p;
  return {
    ...actual,
    existsSync: (p: unknown) => {
      const key = norm(p);
      if (fs.files.has(key)) return true;
      if (fs.masked && audited.has(key)) return false;
      return real("existsSync")(p) as boolean;
    },
    readFileSync: (p: unknown, ...rest: unknown[]) => real("readFileSync")(standIn(p), ...rest),
    openSync: (p: unknown, ...rest: unknown[]) => {
      const key = norm(p);
      if (fs.denied.has(key)) {
        throw Object.assign(new Error(`EACCES: permission denied, open '${key}'`), {
          code: "EACCES",
        });
      }
      return real("openSync")(standIn(p), ...rest);
    },
    statSync: (p: unknown, ...rest: unknown[]) => {
      const key = norm(p);
      // The REGULAR-file scans stat their candidates: an unseeded audited
      // location answers ENOENT — the same host-install mask the existsSync
      // mock applies (the opt-in live case clears fs.masked first).
      if (fs.masked && audited.has(key) && !fs.files.has(key)) {
        throw Object.assign(new Error(`ENOENT: no such file or directory, stat '${key}'`), {
          code: "ENOENT",
        });
      }
      return real("statSync")(standIn(p), ...rest);
    },
    // An overlaid path is a fixture: it is its own real path, answered at
    // the spelling the module built it with (backslashes on a win32 host) —
    // the argv identity checks compare it against a host path.resolve.
    realpathSync: (p: unknown, ...rest: unknown[]) =>
      fs.files.has(norm(p)) ? String(p) : real("realpathSync")(p, ...rest),
  };
});

import {
  boundDeferredProbeCommand,
  catalogProbeDiagnostic,
  deferredProbeCapabilityVerified,
  desktopBundleAtLeast,
  desktopBundleEntryPath,
  desktopBundleEntryPaths,
  desktopBundleVersion,
  parseEntryIndex,
  resetDeferredProbeMemosForTests,
} from "../src/config/deferred-probe-capability.js";
import {
  bundledZcodeProbeCandidates,
  resetResolveMemosForTests,
  windowsRegistryZcodeLocations,
} from "../src/backend/resolve.js";

const realPlatform = process.platform;
function onPlatform(platform: string, body: () => void): void {
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
  try {
    body();
  } finally {
    Object.defineProperty(process, "platform", { value: realPlatform, configurable: true });
  }
}

/** Whether this machine has an audited Linux bundle, for one live case. */
function installedAuditedEntry(): string {
  if (realPlatform !== "linux") return "";
  fs.masked = false;
  let entry = "";
  try {
    entry = desktopBundleEntryPath();
    const PINS = new Set([
      "26785f28ab8fb9f8b0f3821f2bf71d294f4d0b8bf28108785292f86c7e14090d",
      "08726b5ef69e1e9072828baa4656713cb3aac93bb096938681278c5600312b2c",
      "0de95ddd65d7712a3beeccc8ee6de53ea0ce96338eb427e52b2717ba2f3afe19",
      "4d21a0e0fce9d961c80de5f11045cf56d7ccc890aae76f513f3437901e284b1d",
      "cef22d5b7c8fd5dcc068a6638fe1c588b07c65a1e84b75565d5b221569357c9b",
    ]);
    const digest = createHash("sha256").update(readFileSync(entry)).digest("hex");
    return PINS.has(digest) ? entry : "";
  } catch {
    return "";
  } finally {
    fs.masked = true;
  }
}
const localEntry = installedAuditedEntry();

let fixtures: string;
const savedBin = process.env.ZCODE_BIN;

beforeEach(() => {
  fixtures = mkdtempSync(path.join(process.env.HOME!, "linux-bundle-"));
  fs.files.clear();
  fs.masked = true;
  fs.denied.clear();
  fs.regOutput = "";
  warns.length = 0;
  execs.length = 0;
  delete process.env.ZCODE_BIN;
  resetDeferredProbeMemosForTests();
  // The Registry query result is TTL-cached in the resolver — a case must
  // not inherit the previous case's query.
  resetResolveMemosForTests();
});

afterEach(() => {
  fs.files.clear();
  fs.masked = true;
  resetDeferredProbeMemosForTests();
  resetResolveMemosForTests();
  if (savedBin === undefined) delete process.env.ZCODE_BIN;
  else process.env.ZCODE_BIN = savedBin;
});

function writeFixture(name: string, bytes: string | Buffer): string {
  const file = path.join(fixtures, name);
  writeFileSync(file, bytes);
  return file;
}

/** The minimal Electron archive `readAsarPackageVersion` accepts; `offset`
 * defaults to the decimal string a real asar carries, and a case may pass a
 * MALFORMED value to prove the reader rejects it. */
function buildAsarBytes(version: string, offset: unknown = "0"): Buffer {
  const pkgBytes = Buffer.from(JSON.stringify({ name: "@zcode/desktop", version }), "utf8");
  const headerJson = Buffer.from(
    JSON.stringify({ files: { "package.json": { size: pkgBytes.length, offset } } }),
    "utf8",
  );
  const alignedLen = (headerJson.length + 3) & ~3;
  const sizeBuf = Buffer.alloc(16);
  sizeBuf.writeUInt32LE(4, 0);
  sizeBuf.writeUInt32LE(8 + alignedLen, 4);
  sizeBuf.writeUInt32LE(4 + alignedLen, 8);
  sizeBuf.writeUInt32LE(headerJson.length, 12);
  return Buffer.concat([
    sizeBuf,
    headerJson,
    Buffer.alloc(alignedLen - headerJson.length),
    pkgBytes,
  ]);
}

function writeAsar(version: string, dir = fixtures): string {
  const bytes = buildAsarBytes(version);
  if (dir === fixtures) return writeFixture(`app-${version}.asar`, bytes);
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "app.asar");
  writeFileSync(file, bytes);
  return file;
}

/** A real custom-install tree under the hermetic HOME: the published shape
 * `<root>/resources/glm/zcode.cjs` with the archive beside the glm directory
 * — no overlay involved, so the override cases run on every host. */
function makeCustomTree(name: string, version: string, bytes = "console.log('custom')"): string {
  const resources = path.join(fixtures, name, "resources");
  mkdirSync(path.join(resources, "glm"), { recursive: true });
  const entry = path.join(resources, "glm", "zcode.cjs");
  writeFileSync(entry, bytes);
  writeAsar(version, resources);
  return entry;
}

const VALID_PLIST =
  '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleShortVersionString</key><string>4.1.2</string></dict></plist>';

/** A real user-level macOS tree under the hermetic HOME, removed afterwards:
 * the fixed `~/Applications/ZCode.app` path must not leak into other cases. */
function withHomeMacTree(plist: string, body: (entry: string) => void): void {
  const contents = path.join(os.homedir(), "Applications", "ZCode.app", "Contents");
  const resources = path.join(contents, "Resources");
  mkdirSync(path.join(resources, "glm"), { recursive: true });
  const entry = path.join(resources, "glm", "zcode.cjs");
  writeFileSync(entry, "console.log('home')");
  writeFileSync(path.join(contents, "Info.plist"), plist);
  try {
    body(entry);
  } finally {
    rmSync(path.join(os.homedir(), "Applications"), { recursive: true, force: true });
  }
}

/** Stand in for an installed Linux desktop app. The entry bytes are NOT an audited pin. */
function installBundle(layout: "deb" | "arch", version: string): void {
  const resources = layout === "deb" ? "/opt/ZCode/resources" : "/usr/lib/zcode";
  const entry = layout === "deb" ? DEB_ENTRY : ARCH_ENTRY;
  fs.files.set(entry, writeFixture(`${layout}-zcode.cjs`, "console.log('not the audited bundle')"));
  fs.files.set(`${resources}/app.asar`, writeAsar(version));
}

describe("Linux desktop bundle gate", () => {
  it("audits the deb/pacman and Arch locations in discovery order", () => {
    onPlatform("linux", () => {
      expect(desktopBundleEntryPaths()).toEqual([DEB_ENTRY, SHARE_ENTRY, ARCH_ENTRY]);
    });
  });

  it("derives the macOS entries from the resolver's candidates", () => {
    onPlatform("darwin", () => {
      expect(desktopBundleEntryPaths()).toEqual([
        MACOS_ENTRY,
        path.join(process.env.HOME!, "Applications/ZCode.app/Contents/Resources/glm/zcode.cjs"),
      ]);
      expect(desktopBundleEntryPath()).toBe(MACOS_ENTRY);
    });
  });

  it("derives the win32 entries from the resolver's candidates (S3)", () => {
    // Drive-qualified virtual spellings mapped onto real fixtures through the
    // overlay: a fixture-relative stub would be dropped as non-drive-qualified
    // (the same check the initialize-time scan enforces), and the case must
    // run on every host.
    const localEntry = path.join("C:\\lad", "Programs", "ZCode", "resources", "glm", "zcode.cjs");
    fs.files.set(
      "C:/lad/Programs/ZCode/resources/glm/zcode.cjs",
      writeFixture("win-lad-zcode.cjs", "console.log('lad')"),
    );
    onPlatform("win32", () => {
      vi.stubEnv("LOCALAPPDATA", "C:\\lad");
      vi.stubEnv("ProgramFiles", "C:\\pf");
      try {
        expect(desktopBundleEntryPaths()).toEqual([
          localEntry,
          path.join("C:\\pf", "ZCode", "resources", "glm", "zcode.cjs"),
        ]);
        expect(desktopBundleEntryPath()).toBe(localEntry);
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });

  it("picks the first audited entry on disk, else the first", () => {
    onPlatform("linux", () => {
      expect(desktopBundleEntryPath()).toBe(DEB_ENTRY);
      installBundle("arch", "4.0.0");
      // The selection is kept for the process once made (the version and
      // digest memos already are) — drop the memos to observe a bundle that
      // appears mid-process.
      resetDeferredProbeMemosForTests();
      expect(desktopBundleEntryPath()).toBe(ARCH_ENTRY);
      installBundle("deb", "4.0.0");
      resetDeferredProbeMemosForTests();
      expect(desktopBundleEntryPath()).toBe(DEB_ENTRY);
    });
  });

  it("re-scans after a total miss, so a later install is found without a memo reset", () => {
    onPlatform("linux", () => {
      // Nothing installed: the miss answers the display fallback and is NOT
      // kept — and no version read goes through it.
      expect(desktopBundleEntryPath()).toBe(DEB_ENTRY);
      expect(desktopBundleVersion()).toBeUndefined();
      // An install at ANOTHER layout is found on the next flight…
      installBundle("arch", "4.0.0");
      expect(desktopBundleEntryPath()).toBe(ARCH_ENTRY);
      expect(desktopBundleVersion()).toBe("4.0.0");
      resetDeferredProbeMemosForTests();
      // …and an install at the FALLBACK path itself is not poisoned by the
      // miss either: no unknown-version memo was written for it.
      installBundle("deb", "4.1.2");
      expect(desktopBundleEntryPath()).toBe(DEB_ENTRY);
      expect(desktopBundleVersion()).toBe("4.1.2");
    });
  });

  it("follows an explicit ZCODE_BIN when it validates as a bundle entry", () => {
    installBundle("deb", "4.0.0");
    installBundle("arch", "3.18.2");
    onPlatform("linux", () => {
      // A published location is a valid entry: it wins over first-on-disk.
      process.env.ZCODE_BIN = ARCH_ENTRY;
      expect(desktopBundleEntryPath()).toBe(ARCH_ENTRY);
      expect(desktopBundleVersion()).toBe("3.18.2");
    });
  });

  it("honors a custom-install ZCODE_BIN entry with its own version", () => {
    const entry = makeCustomTree("custom-version", "4.2.0");
    onPlatform("linux", () => {
      process.env.ZCODE_BIN = entry;
      // The canonical (realpath-resolved) spelling is what the gates read.
      expect(desktopBundleEntryPath()).toBe(realpathSync(entry));
      expect(desktopBundleVersion()).toBe("4.2.0");
      expect(desktopBundleAtLeast("3.14.3")).toBe(true);
      expect(desktopBundleAtLeast("99.0.0")).toBe(false);
    });
  });

  it("falls back to the published list when ZCODE_BIN is not a bundle entry (F1)", () => {
    installBundle("deb", "4.0.0");
    onPlatform("linux", () => {
      // A CLI or wrapper: the env var's other, older meaning — the gates keep
      // the fallback's behavior (main's), they do not switch off.
      process.env.ZCODE_BIN = "/usr/local/bin/zcode";
      expect(desktopBundleEntryPath()).toBe(DEB_ENTRY);
      expect(desktopBundleVersion()).toBe("4.0.0");
      expect(desktopBundleAtLeast("3.14.3")).toBe(true);
      // The same answer as with the variable unset.
      delete process.env.ZCODE_BIN;
      expect(desktopBundleEntryPath()).toBe(DEB_ENTRY);
    });
  });

  it("never borrows an installed bundle's version for a valid unreadable entry", () => {
    installBundle("deb", "4.0.0"); // an installed bundle with a readable version
    const resources = path.join(fixtures, "broken", "resources");
    mkdirSync(path.join(resources, "glm"), { recursive: true });
    const entry = path.join(resources, "glm", "zcode.cjs");
    writeFileSync(entry, "console.log('custom')");
    writeAsar("4.2.0", resources);
    // Corrupt the archive before the first gate read: the entry still
    // validates (metadata present), but its version is unreadable.
    writeFileSync(path.join(resources, "app.asar"), "not an asar");
    process.env.ZCODE_BIN = entry;
    onPlatform("linux", () => {
      // The canonical (realpath-resolved) spelling, as everywhere else: a
      // tmpdir under /var resolves to /private/var on macOS.
      expect(desktopBundleEntryPath()).toBe(realpathSync(entry));
      // The selected entry answers unknown — never the installed bundle's
      // version beside it (the no-borrow rule for real bundle entries).
      expect(desktopBundleVersion()).toBeUndefined();
      expect(desktopBundleAtLeast("3.14.3")).toBe(false);
    });
  });

  it("keeps the catalog probe off for a custom-install override entry", () => {
    const entry = makeCustomTree("custom-probe", "4.0.0");
    onPlatform("linux", () => {
      process.env.ZCODE_BIN = entry;
      const argv = [process.execPath, entry, "app-server", "--stdio"];
      // The entry sits outside the probe-eligible fixed layouts: the
      // execution boundary refuses before any pin check — the unaudited
      // bytes would have warned had the pin run first.
      expect(deferredProbeCapabilityVerified(argv)).toBe(false);
      expect(boundDeferredProbeCommand(argv)).toBeNull();
      expect(warns).toEqual([]);
    });
  });

  it("reads the machine-wide tree without any Registry query, and never probes it (S3)", () => {
    // A machine-wide install stands in through the overlay at the
    // drive-qualified Program Files spelling (a fixture-relative stub would
    // be dropped as non-drive-qualified): the gates READ it (discovery
    // widens) and the registry-free tier answers BEFORE the Registry is
    // consulted (execs stays empty); the probe still never executes there
    // (the execution surface stays main's five fixed layouts).
    const entry = path.join("C:\\Program Files", "ZCode", "resources", "glm", "zcode.cjs");
    fs.files.set(
      "C:/Program Files/ZCode/resources/glm/zcode.cjs",
      writeFixture("win-pf-zcode.cjs", "console.log('pf')"),
    );
    fs.files.set("C:/Program Files/ZCode/resources/app.asar", writeAsar("4.1.2"));
    onPlatform("win32", () => {
      vi.stubEnv("ProgramFiles", "C:\\Program Files");
      vi.stubEnv("LOCALAPPDATA", "C:\\absent-local");
      try {
        expect(desktopBundleEntryPath()).toBe(entry);
        expect(desktopBundleVersion()).toBe("4.1.2");
        expect(execs).toEqual([]);
        const argv = [process.execPath, entry, "app-server", "--stdio"];
        // Precondition (a win32 host only — a POSIX host cannot exercise the
        // win32 argv-identity branch with a virtual spelling): the argv
        // passes entry identity, so the denial below comes from the
        // EXECUTION ALLOW-LIST alone, not from argv identity.
        if (realPlatform === "win32") expect(parseEntryIndex(argv, entry)).toBe(1);
        expect(deferredProbeCapabilityVerified(argv)).toBe(false);
        expect(boundDeferredProbeCommand(argv)).toBeNull();
        expect(warns).toEqual([]);
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });

  it("keeps non-drive-qualified Windows roots out of discovery (no exec)", () => {
    onPlatform("win32", () => {
      for (const bad of ["\\evil", "//server/share", "rel\\ative"]) {
        vi.stubEnv("SystemRoot", bad);
        try {
          expect(windowsRegistryZcodeLocations()).toEqual([]);
          expect(execs).toEqual([]);
        } finally {
          vi.unstubAllEnvs();
        }
      }
    });
  });

  it("keeps case-distinct Registry spellings in the candidate list (exact dedupe)", () => {
    // A stale HKCU entry and a valid HKLM one that differ only in CASE: the
    // aggregate list must keep both spellings. The tiered scans try the
    // original spellings, so a case-folded dedupe could drop the valid one
    // from the list while discovery still selects it.
    fs.regOutput = [
      "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\{stale}",
      "    DisplayName    REG_SZ    ZCode",
      "    InstallLocation    REG_SZ    C:\\users\\me\\AppData\\Local\\Programs\\ZCode",
      "",
      "HKEY_LOCAL_MACHINE\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\{valid}",
      "    DisplayName    REG_SZ    ZCode",
      "    InstallLocation    REG_SZ    C:\\Users\\ME\\AppData\\Local\\Programs\\ZCode",
      "",
    ].join("\n");
    onPlatform("win32", () => {
      vi.stubEnv("SystemRoot", "C:\\Windows");
      vi.stubEnv("LOCALAPPDATA", "C:\\lad");
      vi.stubEnv("ProgramFiles", "C:\\pf");
      try {
        const paths = desktopBundleEntryPaths();
        expect(paths).toContain(
          path.join(
            "C:\\users\\me\\AppData\\Local\\Programs\\ZCode",
            "resources",
            "glm",
            "zcode.cjs",
          ),
        );
        expect(paths).toContain(
          path.join(
            "C:\\Users\\ME\\AppData\\Local\\Programs\\ZCode",
            "resources",
            "glm",
            "zcode.cjs",
          ),
        );
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });

  it("keeps a non-drive-qualified Program Files value out of discovery", () => {
    onPlatform("win32", () => {
      vi.stubEnv("ProgramFiles", "//server/share/pf");
      vi.stubEnv("LOCALAPPDATA", "C:\\absent-local");
      try {
        expect(desktopBundleEntryPaths()).toEqual([
          path.join("C:\\absent-local", "Programs", "ZCode", "resources", "glm", "zcode.cjs"),
        ]);
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });

  it("falls back to the standard machine-wide Program Files root when unset", () => {
    onPlatform("win32", () => {
      vi.stubEnv("ProgramFiles", "");
      try {
        expect(desktopBundleEntryPaths()).toContain(
          path.join("C:\\Program Files", "ZCode", "resources", "glm", "zcode.cjs"),
        );
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });

  it("treats an EMPTY LOCALAPPDATA as unset, like ProgramFiles", () => {
    // Same empty-string semantics on both roots: `""` falls back to the
    // home-relative standard location instead of killing the probe-eligible
    // tier outright. The home is stubbed to a DRIVE-QUALIFIED path so the
    // case exercises the fallback on POSIX CI too (the hermetic /tmp home
    // would be rightly refused as not drive-qualified on win32).
    onPlatform("win32", () => {
      vi.stubEnv("LOCALAPPDATA", "");
      vi.stubEnv("ProgramFiles", "//server/share/pf");
      const homeSpy = vi.spyOn(os, "homedir").mockReturnValue("C:\\Users\\u");
      try {
        expect(desktopBundleEntryPaths()).toEqual([
          path.join(
            "C:\\Users\\u",
            "AppData",
            "Local",
            "Programs",
            "ZCode",
            "resources",
            "glm",
            "zcode.cjs",
          ),
        ]);
        // The probe's execution surface must not widen: an exported-empty
        // LOCALAPPDATA yields NO probe tier (main's ?? semantics) — the
        // home-relative location is discovery-only.
        expect(bundledZcodeProbeCandidates()).toEqual([]);
      } finally {
        homeSpy.mockRestore();
        vi.unstubAllEnvs();
      }
    });
  });

  it("keeps a UNC ZCODE_BIN override out of validation (win32)", () => {
    // path.isAbsolute accepts UNC, but the override validation reads are
    // synchronous at initialize: a share path must not be able to sit on
    // the network there, the same rule the published tiers apply.
    const entry = makeCustomTree("unc-override", "4.2.0");
    const unc = "\\\\server\\share" + entry.replace(/^([a-zA-Z]):/, "");
    onPlatform("win32", () => {
      process.env.ZCODE_BIN = unc;
      expect(desktopBundleEntryPath()).not.toBe(entry);
    });
  });

  it("re-checks a ZCODE_BIN override that was absent on an earlier flight", () => {
    // A bridge started before its custom bundle was installed: the
    // not-yet-existing entry must not be memoized as rejected — the next
    // flight validates it and it wins. (The tree is built for its metadata;
    // the entry itself is removed before the first flight.)
    const entry = makeCustomTree("late-install", "4.2.0");
    rmSync(entry, { force: true });
    onPlatform("linux", () => {
      process.env.ZCODE_BIN = entry;
      expect(desktopBundleEntryPath()).not.toBe(entry);
      writeFileSync(entry, "console.log('late')");
      expect(desktopBundleEntryPath()).toBe(realpathSync(entry));
      expect(desktopBundleVersion()).toBe("4.2.0");
    });
  });

  it("re-checks an override whose metadata arrives after the first flight", () => {
    // The entry file exists but its metadata has not arrived: the rejection
    // is transient — an fs-dependent verdict, never memoized — and the next
    // flight (no memo reset) validates and it wins.
    const entry = makeCustomTree("late-metadata", "4.2.0");
    const resourcesDir = path.join(path.dirname(path.dirname(entry)));
    rmSync(path.join(resourcesDir, "app.asar"), { force: true });
    onPlatform("linux", () => {
      process.env.ZCODE_BIN = entry;
      expect(desktopBundleEntryPath()).not.toBe(entry);
      writeAsar("4.2.0", resourcesDir);
      expect(desktopBundleEntryPath()).toBe(realpathSync(entry));
      expect(desktopBundleVersion()).toBe("4.2.0");
    });
  });

  it("keeps re-scanning behind a transient override when a published bundle answers", () => {
    // A standard bundle is present at the first flight; the configured
    // custom entry is not installed yet. The deb answer must not glue: the
    // selection made behind a transient override is borrowed for one flight
    // only, so once the custom entry exists it wins without any memo reset.
    installBundle("deb", "4.0.0");
    const entry = makeCustomTree("late-override", "4.2.0");
    rmSync(entry, { force: true });
    onPlatform("linux", () => {
      process.env.ZCODE_BIN = entry;
      expect(desktopBundleEntryPath()).toBe(DEB_ENTRY);
      expect(desktopBundleVersion()).toBe("4.0.0");
      writeFileSync(entry, "console.log('late')");
      expect(desktopBundleEntryPath()).toBe(realpathSync(entry));
      expect(desktopBundleVersion()).toBe("4.2.0");
    });
  });

  it("rereads a borrowed same-path entry once the override's metadata arrives", () => {
    // ZCODE_BIN points AT the published entry before its metadata exists:
    // the first flight borrows that same path (transient override) and must
    // NOT cache the unknown version for it — when the metadata arrives the
    // unchanged path key would otherwise serve the stale unknown forever.
    installBundle("deb", "4.0.0");
    const asarFixture = fs.files.get("/opt/ZCode/resources/app.asar")!;
    rmSync(asarFixture, { force: true });
    onPlatform("linux", () => {
      process.env.ZCODE_BIN = DEB_ENTRY;
      expect(desktopBundleEntryPath()).toBe(DEB_ENTRY);
      expect(desktopBundleVersion()).toBeUndefined();
      fs.files.set("/opt/ZCode/resources/app.asar", writeAsar("4.0.0"));
      expect(desktopBundleVersion()).toBe("4.0.0");
    });
  });

  it.skipIf(realPlatform === "win32")(
    "reads a symlinked discovery candidate's version beside its TARGET (posix)",
    () => {
      // A user-level bundle whose zcode.cjs links into an OLDER install: the
      // version must come from the target's sibling metadata, not the link's
      // (the link's newer asar must not enable 4.x gates for the old backend).
      const realResources = path.join(fixtures, "real-3x", "resources");
      mkdirSync(path.join(realResources, "glm"), { recursive: true });
      const target = path.join(realResources, "glm", "zcode.cjs");
      writeFileSync(target, "console.log('old')");
      writeAsar("3.18.2", realResources);
      const linkResources = path.join(fixtures, "linked-4x", "resources");
      mkdirSync(path.join(linkResources, "glm"), { recursive: true });
      const link = path.join(linkResources, "glm", "zcode.cjs");
      symlinkSync(target, link, "file");
      writeAsar("4.2.0", linkResources); // the decoy beside the LINK
      onPlatform("linux", () => {
        process.env.ZCODE_BIN = link;
        expect(desktopBundleEntryPath()).toBe(realpathSync(link));
        expect(desktopBundleVersion()).toBe("3.18.2");
      });
    },
  );

  it("selects the user-level macOS install when no system-wide one exists (S3)", () => {
    withHomeMacTree(VALID_PLIST, (entry) => {
      onPlatform("darwin", () => {
        expect(desktopBundleEntryPath()).toBe(entry);
        expect(desktopBundleVersion()).toBe("4.1.2");
        // Discovery-only: the probe never executes from the user-writable
        // home layout.
        const argv = [process.execPath, entry, "app-server", "--stdio"];
        expect(deferredProbeCapabilityVerified(argv)).toBe(false);
        expect(warns).toEqual([]);
      });
    });
  });

  it("treats an oversized Info.plist as an unknown version", () => {
    withHomeMacTree(`x`.repeat(1024 * 1024 + 1), (entry) => {
      onPlatform("darwin", () => {
        expect(desktopBundleEntryPath()).toBe(entry);
        expect(desktopBundleVersion()).toBeUndefined();
      });
    });
  });

  it("treats oversized unpacked package.json as an unknown version (no archive fallback)", () => {
    installBundle("deb", "3.18.2");
    fs.files.set(
      "/opt/ZCode/resources/app/package.json",
      writeFixture(
        "big-package.json",
        JSON.stringify({ version: "4.0.0" }) + " ".repeat(1024 * 1024 + 1),
      ),
    );
    onPlatform("linux", () => {
      expect(desktopBundleVersion()).toBeUndefined();
    });
  });

  it("treats an EACCES unpacked package.json as unknown (no archive fallback)", () => {
    // A readable sibling archive that WOULD answer 4.0.0: the unreadable
    // unpacked metadata is PRESENT, so it must not fall through to it.
    installBundle("deb", "4.0.0");
    fs.files.set(
      "/opt/ZCode/resources/app/package.json",
      writeFixture("denied-package.json", JSON.stringify({ version: "9.9.9" })),
    );
    fs.denied.add("/opt/ZCode/resources/app/package.json");
    onPlatform("linux", () => {
      expect(desktopBundleVersion()).toBeUndefined();
    });
  });

  it("rejects an asar whose package.json offset is not a decimal string", () => {
    installBundle("deb", "4.0.0");
    const asarFixture = fs.files.get("/opt/ZCode/resources/app.asar")!;
    // `null` slips a presence check — Number(null) === 0 would read the
    // header itself as package.json; " 0" coerces like a valid offset but is
    // not the decimal string an Electron asar carries.
    writeFileSync(asarFixture, buildAsarBytes("4.0.0", null));
    onPlatform("linux", () => {
      expect(desktopBundleVersion()).toBeUndefined();
    });
    resetDeferredProbeMemosForTests();
    writeFileSync(asarFixture, buildAsarBytes("4.0.0", " 0"));
    onPlatform("linux", () => {
      expect(desktopBundleVersion()).toBeUndefined();
    });
  });

  it("rejects an asar whose declared header cannot contain the JSON", () => {
    installBundle("deb", "4.0.0");
    // Zero the header-size field: headerSize=8 < 16+jsonLen — the package.json
    // range would overlap the header chunk.
    const asarFixture = fs.files.get("/opt/ZCode/resources/app.asar")!;
    const bytes = readFileSync(asarFixture);
    bytes.fill(0, 4, 8);
    writeFileSync(asarFixture, bytes);
    onPlatform("linux", () => {
      expect(desktopBundleVersion()).toBeUndefined();
    });
  });

  it("folds the entry file name only where the filesystem folds (win32)", () => {
    // A drive-qualified VIRTUAL spelling mapped onto a real fixture: the
    // win32 drive-qualification guard must hold on every host, so the
    // positive case cannot use a bare temp path (on POSIX CI it would be
    // rightly rejected before the folding branch is ever reached).
    const raw = "C:\\case-entry\\resources\\glm\\ZCode.cjs";
    fs.files.set("C:/case-entry/resources/glm/ZCode.cjs", writeFixture("case-zcode.cjs", "x"));
    fs.files.set("C:/case-entry/resources/app.asar", writeAsar("4.1.2"));
    onPlatform("win32", () => {
      process.env.ZCODE_BIN = raw;
      // The canonical (realpath-resolved) spelling is what the gates read.
      expect(desktopBundleEntryPath()).toBe(realpathSync(raw));
      expect(desktopBundleVersion()).toBe("4.1.2");
    });
    // A case-sensitive platform: ZCode.cjs is not the documented layout, the
    // override falls back to the published list.
    resetDeferredProbeMemosForTests();
    onPlatform("linux", () => {
      process.env.ZCODE_BIN = raw;
      expect(desktopBundleEntryPath()).not.toBe(realpathSync(raw));
    });
    // The folding itself, with a POSIX-spelled tree: ZCode.cjs beside valid
    // metadata is not the documented layout on a case-sensitive platform.
    const resources = path.join(fixtures, "case-entry-posix", "resources");
    mkdirSync(path.join(resources, "glm"), { recursive: true });
    const posixEntry = path.join(resources, "glm", "ZCode.cjs");
    writeFileSync(posixEntry, "console.log('case')");
    writeAsar("4.1.2", resources);
    resetDeferredProbeMemosForTests();
    onPlatform("linux", () => {
      process.env.ZCODE_BIN = posixEntry;
      expect(desktopBundleEntryPath()).not.toBe(realpathSync(posixEntry));
    });
  });

  it("reads the desktop version from app.asar — deb layout", () => {
    installBundle("deb", "4.0.0");
    onPlatform("linux", () => {
      expect(desktopBundleVersion()).toBe("4.0.0");
      expect(desktopBundleAtLeast("4.0.0")).toBe(true);
      expect(desktopBundleAtLeast("4.1.0")).toBe(false);
    });
  });

  it("reads the desktop version from app.asar — Arch layout", () => {
    installBundle("arch", "3.18.2");
    onPlatform("linux", () => {
      expect(desktopBundleVersion()).toBe("3.18.2");
      expect(desktopBundleAtLeast("3.14.3")).toBe(true);
      expect(desktopBundleAtLeast("4.0.0")).toBe(false);
    });
  });

  it("reads an unpacked resources/app/package.json before the archive", () => {
    installBundle("deb", "3.18.2");
    fs.files.set(
      "/opt/ZCode/resources/app/package.json",
      writeFixture("unpacked-package.json", JSON.stringify({ version: "4.0.0" })),
    );
    onPlatform("linux", () => {
      expect(desktopBundleVersion()).toBe("4.0.0");
    });
  });

  it("fails closed when no Linux bundle exists", () => {
    onPlatform("linux", () => {
      expect(desktopBundleVersion()).toBeUndefined();
      expect(desktopBundleAtLeast("3.14.3")).toBe(false);
      expect(catalogProbeDiagnostic()).toBe("catalog probe: desktop bundle unavailable");
    });
  });

  it("doctor reports the bundle it found instead of 'unavailable'", () => {
    installBundle("deb", "4.0.0");
    onPlatform("linux", () => {
      expect(catalogProbeDiagnostic()).toMatch(
        /^catalog probe: version=4\.0\.0 sha256=[a-f0-9]{64} pin=mismatch probe=path-eligible$/,
      );
    });
  });

  it("still refuses the catalog probe for entry bytes that are not an audited pin", () => {
    installBundle("deb", "4.0.0");
    onPlatform("linux", () => {
      const argv = [process.execPath, DEB_ENTRY, "app-server", "--stdio"];
      expect(deferredProbeCapabilityVerified(argv)).toBe(false);
      expect(boundDeferredProbeCommand(argv)).toBeNull();
    });
  });

  it("fails closed on a platform with no published layout (no working-directory read)", () => {
    // A platform outside the published set answers no candidates at all; the
    // gates must not fall into the working directory ("./app/package.json"
    // would otherwise enable capabilities on it).
    const cwd = process.cwd();
    mkdirSync(path.join(cwd, "app"), { recursive: true });
    writeFileSync(path.join(cwd, "app", "package.json"), JSON.stringify({ version: "4.0.0" }));
    try {
      onPlatform("freebsd", () => {
        expect(desktopBundleEntryPath()).toBe("");
        expect(desktopBundleVersion()).toBeUndefined();
        expect(desktopBundleAtLeast("3.14.3")).toBe(false);
      });
    } finally {
      rmSync(path.join(cwd, "app"), { recursive: true, force: true });
    }
  });

  it.runIf(localEntry !== "")("accepts the audited bundle installed on this machine", () => {
    fs.masked = false;
    try {
      expect(desktopBundleEntryPath()).toBe(localEntry);
      expect(
        deferredProbeCapabilityVerified([process.execPath, localEntry, "app-server", "--stdio"]),
      ).toBe(true);
    } finally {
      fs.masked = true;
    }
  });
});
