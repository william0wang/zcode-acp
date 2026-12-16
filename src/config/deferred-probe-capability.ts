import { createHash } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import path from "node:path";
import {
  bundledZcodeCandidates,
  bundledZcodeMachineCandidates,
  bundledZcodeProbeCandidates,
  bundledZcodeRegistryCandidates,
  driveQualified,
  isRawJsEntry,
  isRegularFileSync,
  readWindowsZcodeForVersion,
  resolveZcodeCommand,
} from "../backend/resolve.js";
import { warn } from "../utils.js";

// Only these desktop bundle version/hash pairs are audited; the CLI version
// is unrelated. Unknown versions, other platforms, paths and builds fail closed.
// The entry bytes are pinned, not the Node interpreter or dynamically loaded resources.
// The pins are shared across platforms: the official Linux x64 and arm64
// packages ship a byte-identical zcode.cjs for 3.18.0, 3.18.2 and 4.0.0 (hashed
// out of the published deb archives, 2026-11-27; 4.0.0 also matches in the
// pacman, rpm and AppImage packages).
// TWO TIERS (proposal 0004): the version gates read whatever desktop bundle
// ZCODE_BIN or an opted-in Windows PATH selects (validated as an entry), or
// one of the resolver's published candidates; the deferred catalog probe
// executes only from the fixed layouts in bundledZcodeProbeCandidates.
const AUDITED: Readonly<Record<string, string>> = {
  "3.18.0": "26785f28ab8fb9f8b0f3821f2bf71d294f4d0b8bf28108785292f86c7e14090d",
  "3.18.2": "08726b5ef69e1e9072828baa4656713cb3aac93bb096938681278c5600312b2c",
  "4.0.0": "0de95ddd65d7712a3beeccc8ee6de53ea0ce96338eb427e52b2717ba2f3afe19",
  "4.1.2": "4d21a0e0fce9d961c80de5f11045cf56d7ccc890aae76f513f3437901e284b1d",
  "4.2.0": "cef22d5b7c8fd5dcc068a6638fe1c588b07c65a1e84b75565d5b221569357c9b",
  "4.2.1": "9241ffb15cec3daeea518936fe6ce9d64fb9963b51b9c6c9f006a3773eeb0f31",
};

/** The resolver's candidate tiers, memoized per process: on win32 the REGISTRY
 * tier consults the Registry (an execFileSync with a 3s timeout) and the gates
 * run on every session/new flight — the candidate set cannot change
 * mid-process (the same trade `discoverZcodeBin` makes). The entry selection
 * below walks the tiers in scan order and consults the Registry only when
 * neither the probe-eligible layouts nor the registry-free machine-wide
 * additions exist, so a standard install never pays the query. Cleared by the
 * test reset hook. */
let bundledProbeCandidatesMemo: string[] | null = null;
let bundledMachineCandidatesMemo: string[] | null = null;
let bundledRegistryCandidatesMemo: string[] | null = null;
function bundledProbeCandidates(): string[] {
  if (!bundledProbeCandidatesMemo) {
    bundledProbeCandidatesMemo = bundledZcodeProbeCandidates();
  }
  return bundledProbeCandidatesMemo;
}
function bundledMachineCandidates(): string[] {
  if (!bundledMachineCandidatesMemo) {
    bundledMachineCandidatesMemo = bundledZcodeMachineCandidates();
  }
  return bundledMachineCandidatesMemo;
}
function bundledRegistryCandidates(): string[] {
  if (!bundledRegistryCandidatesMemo) {
    const list = bundledZcodeRegistryCandidates();
    // An EMPTY result is not kept: the consult is expensive, but a miss that
    // outlives the flight would hide an install that arrives before the next
    // bridge restart — the same miss policy `discoverZcodeBin` applies.
    if (list.length > 0) bundledRegistryCandidatesMemo = list;
    return list;
  }
  return bundledRegistryCandidatesMemo;
}

/** Every desktop-bundled zcode.cjs path for the active platform — the
 * resolver's own published candidate list (one list instead of three: the
 * version the gates read must be the bundle the resolver launches, including
 * the second install locations the single-table list used to miss). A copy:
 * callers may not reorder or extend discovery through it. Cold path — the
 * hot gate selection walks the memoized tiers instead, so this may pay the
 * Registry consult. */
export function desktopBundleEntryPaths(): string[] {
  return [...bundledZcodeCandidates()];
}

/** The entry FILE name — an override must BE this file, not any JavaScript
 * wrapper that happens to sit in the right directory. */
const DESKTOP_ENTRY_NAME = "zcode.cjs";
/** The published entry directory every desktop layout places zcode.cjs in. */
const ENTRY_DIR_NAME = "glm";
/** Whether a name IS the published entry name/directory: folded only where
 * the filesystem itself is case-insensitive (win32) — on a case-sensitive
 * platform `GLM` or `ZCode.cjs` is not the documented layout and must not
 * qualify an override, while on Windows a `ZCode.cjs` beside valid metadata
 * IS the entry the resolver would launch (its `.cjs` resolution folds case). */
function publishedNameIs(name: string, published: string): boolean {
  return process.platform === "win32" ? name.toLowerCase() === published : name === published;
}

/** Validated desktop entry verdicts, memoized per raw candidate (the
 * validation stats a handful of paths per call and the gates run on every
 * session/new flight; per-process staleness is the same trade the bundle-state
 * memo makes — a desktop update is served by the next bridge restart).
 * Cleared by the test reset hook. */
/** The outcome of one override validation: `path` when the entry validated,
 * else `lexical` — whether the rejection is STABLE for the process (a shape
 * rejection: not absolute, not drive-qualified on win32, not a JS entry) or
 * TRANSIENT (the file was absent, unreadable, or its metadata not yet
 * complete — a later flight must re-check it, and the fallback selection it
 * produced must not stick either). */
interface DesktopEntryVerdict {
  path: string | null;
  lexical: boolean;
}

const desktopEntryVerdicts = new Map<string, DesktopEntryVerdict>();

/** Whether the resources level next to an entry carries the metadata the
 * version reader consumes — the same shapes `readDesktopBundleVersion` reads,
 * so validation and the version read never disagree about a tree. REGULAR
 * files: a DIRECTORY named app.asar or Info.plist must not make an override
 * win (the version read would then fail and suppress the installed-bundle
 * fallback); an unreadable regular file still selects the override and fails
 * closed. */
function resourcesLevelHasMetadata(entry: string): boolean {
  const p = process.platform === "win32" ? path.win32 : path;
  if (process.platform === "darwin") {
    return isRegularFileSync(p.join(p.dirname(entry), "..", "..", "Info.plist"));
  }
  const resourcesDir = p.dirname(p.dirname(entry));
  return (
    isRegularFileSync(p.join(resourcesDir, "app", "package.json")) ||
    isRegularFileSync(p.join(resourcesDir, "app.asar"))
  );
}

/**
 * Validate a candidate as a desktop bundle ENTRY (proposal 0004):
 * an absolute regular file named `zcode.cjs` inside a `glm` directory whose
 * sibling resources level carries the metadata the version reader consumes,
 * answered as its CANONICAL (realpath-resolved) path. ZCODE_BIN also carries
 * commands and wrappers (its CLI-override meaning), so a wrapper near valid
 * metadata never validates — and a candidate that does not validate falls
 * back to the published list below, the env var's other, older meaning
 * (docs/TROUBLESHOOTING.md: "If not found, set: export ZCODE_BIN=…"). The
 * raw value must also pass the SAME JS-entry classification the launcher
 * applies (`isRawJsEntry` — case-sensitive on the raw spelling, before any
 * symlink resolution): the gates must describe the runtime that will
 * actually run, and a value the launcher would exec as a native command is
 * not a desktop bundle entry.
 * Returns the verdict (canonical path plus its stability).
 */
function validateDesktopEntry(raw: string, memoize = true): DesktopEntryVerdict {
  const memo = memoize ? desktopEntryVerdicts.get(raw) : undefined;
  if (memo !== undefined) return memo;
  const p = process.platform === "win32" ? path.win32 : path;
  // LEXICAL phase — stable for the process, cached either way: not
  // absolute, not DRIVE-QUALIFIED on win32 (a UNC override would put the
  // synchronous realpath/metadata reads on a network share at initialize,
  // where nothing bounds them — the same rule the published tiers apply to
  // their roots), or not the raw JS spelling the launcher would exec.
  if (
    !p.isAbsolute(raw) ||
    (process.platform === "win32" && !driveQualified(raw)) ||
    !isRawJsEntry(raw)
  ) {
    const lexical: DesktopEntryVerdict = { path: null, lexical: true };
    if (memoize) desktopEntryVerdicts.set(raw, lexical);
    return lexical;
  }
  // FS phase — only POSITIVE verdicts are memoized: an absent, unreadable
  // or not-yet-complete bundle (metadata still arriving) is TRANSIENT, and
  // a later flight must re-check it — a bridge may start before its custom
  // bundle is installed.
  try {
    const canonical = realpathSync(raw);
    if (
      statSync(canonical).isFile() &&
      publishedNameIs(p.basename(canonical), DESKTOP_ENTRY_NAME) &&
      publishedNameIs(p.basename(p.dirname(canonical)), ENTRY_DIR_NAME) &&
      resourcesLevelHasMetadata(canonical)
    ) {
      const hit: DesktopEntryVerdict = { path: canonical, lexical: false };
      if (memoize) desktopEntryVerdicts.set(raw, hit);
      return hit;
    }
  } catch {
    // absent or unreadable — transient
  }
  return { path: null, lexical: false };
}

/**
 * The desktop-bundled zcode.cjs the bundle gates read, for the active platform.
 * A ZCODE_BIN that validates as a desktop bundle entry wins (the bundle the
 * bridge launches); anything else falls back to the published list and the
 * scan starts from the FIRST candidate — a published path gets no special
 * treatment when its override fails validation, the first one on disk wins.
 * A made selection is kept for the process (the version and digest memos
 * already are): without it a bundle installed mid-process could flip the
 * gates to a bundle the launcher is not running. A MISS is NOT kept — the
 * fallback path is a display value only (no read is made through it), and
 * the next flight re-scans, so a bundle installed before the first backend
 * launch is noticed; the same policy `discoverZcodeBin` applies.
 */
interface EntrySelection {
  entry: string;
  /** The validated metadata source when `entry` holds the raw launch spelling. */
  canonicalEntry?: string;
  /** Whether an actual bundle answered. `false` means `entry` is the
   * display fallback (or "" on a platform with no published layout) and no
   * version/digest read may go through it — leftover metadata beside a
   * non-regular fallback path would otherwise answer the gates. */
  found: boolean;
  /** False when an opted-in Windows PATH choice is still provisional or
   * entry validation failed transiently: recheck on the next gate call. */
  sticky?: boolean;
}

let entrySelectionMemo: EntrySelection | null = null;

export function desktopBundleEntryPath(): string {
  return selectedBundleEntry().entry;
}

function selectedBundleEntry(): EntrySelection {
  if (entrySelectionMemo) return entrySelectionMemo;
  const selected = selectDesktopBundleEntry();
  // Only a made, STABLE selection is sticky: a miss re-scans on the next
  // flight, and so does an answer produced behind a transient override.
  if (selected.found && selected.sticky !== false) entrySelectionMemo = selected;
  return selected;
}

function selectDesktopBundleEntry(): EntrySelection {
  const explicit = process.env.ZCODE_BIN;
  if (explicit) {
    const verdict = validateDesktopEntry(explicit);
    if (verdict.path) return { entry: verdict.path, found: true };
    if (!verdict.lexical) {
      // The override exists in name but could not be validated yet — the
      // launcher will switch to it as soon as it validates, so the tier
      // answer below is borrowed for THIS flight only.
      return { ...scanPublishedTiers(), sticky: false };
    }
  }
  const windowsPath = readWindowsZcodeForVersion();
  if (windowsPath?.source === "published") {
    return { entry: windowsPath.entry, found: isRegularFileSync(windowsPath.entry) };
  }
  if (windowsPath) {
    const { entry, pending } = windowsPath;
    let sticky = !pending;
    if (entry && path.win32.basename(entry) === DESKTOP_ENTRY_NAME) {
      const verdict = validateDesktopEntry(entry, sticky);
      // Read beside the canonical file, but keep the launch spelling for the
      // probe's fixed-layout check. An alias cannot inherit path eligibility.
      if (verdict.path) return { entry, canonicalEntry: verdict.path, found: true, sticky };
      sticky &&= verdict.lexical;
    }
    return { ...scanPublishedTiers(), sticky };
  }
  return scanPublishedTiers();
}

function scanPublishedTiers(): EntrySelection {
  // Walk the tiers in the resolver's scan order. The probe-eligible fixed
  // layouts answer without the Registry consult (three synchronous queries,
  // 3s timeout each, would sit on the first initialize otherwise); the
  // registry-free machine-wide additions come next; the Registry tier is
  // consulted only when neither exists. Every tier requires a REGULAR file —
  // the same predicate the launcher's scans apply: a directory or special
  // file named zcode.cjs must not win discovery, mask later tiers, or enable
  // gates for an entry Node cannot launch. Past every tier the answer is a
  // MISS: the first probe-eligible path is returned for display alone (an
  // empty list answers "" — no published layout exists on the platform).
  const probeEntries = bundledProbeCandidates();
  const probeFound = probeEntries.find((candidate) => isRegularFileSync(candidate));
  if (probeFound) return { entry: probeFound, found: true };
  const machineEntries = bundledMachineCandidates();
  const machineFound = machineEntries.find((candidate) => isRegularFileSync(candidate));
  if (machineFound) return { entry: machineFound, found: true };
  if (process.platform !== "win32") return { entry: probeEntries[0] ?? "", found: false };
  const registryEntries = bundledRegistryCandidates();
  const registryFound = registryEntries.find((candidate) => isRegularFileSync(candidate));
  if (registryFound) return { entry: registryFound, found: true };
  return { entry: probeEntries[0] ?? "", found: false };
}

/** The two-tier execution boundary, in one place: whether `entry` sits in a
 * probe-eligible fixed-layout directory. On win32 the folded comparison is
 * confirmed by IDENTITY (realpath) — per-directory case sensitivity could
 * otherwise let a same-user directory that merely SPELLS like a fixed layout
 * carry the probe, and the entry must be the published FILE's target (a
 * case-variant file in the same `glm` directory is a different entry) at its
 * resolved spelling, the same identity `parseEntryIndex` demands of the
 * launch argv; on the other platforms the entry itself must be canonical, so
 * the diagnostic cannot advertise eligibility for a path the probe would
 * refuse. */
function probePathEligible(entry: string): boolean {
  try {
    if (process.platform !== "win32" && realpathSync(entry) !== entry) return false;
    const entryDir = path.dirname(entry);
    return bundledProbeCandidates().some((candidate) => {
      const dir = path.dirname(candidate);
      if (process.platform === "win32") {
        if (dir.toLowerCase() !== entryDir.toLowerCase()) return false;
        try {
          const realEntry = realpathSync(entry);
          if (realEntry.toLowerCase() !== path.resolve(entry).toLowerCase()) return false;
          // The RESOLVED entry's parent must BE the resolved allowlisted
          // directory: the folded compare and the two identity checks above
          // establish the lexical parent and the published file's target
          // separately, not that the target sits inside that parent (with
          // per-directory case sensitivity a wedge can be driven between the
          // two).
          const realDir = realpathSync(dir);
          if (path.dirname(realEntry) !== realDir) return false;
          return realpathSync(entryDir) === realDir && realEntry === realpathSync(candidate);
        } catch {
          return false;
        }
      }
      return dir === entryDir;
    });
  } catch {
    return false;
  }
}

export function auditedBundleMatches(version: string, digest: string): boolean {
  return Object.hasOwn(AUDITED, version) && AUDITED[version] === digest;
}

/** Per-process bundle-state memo: the Info.plist / app.asar read + bundle sha256
 * dominate the capability check, which every session/new flight pays even on machines
 * the probe refuses to cover. A desktop update mid-process is served by the
 * next bridge restart (the same trade as the per-generation backend verdicts)
 * — and the mismatch warn below then fires once per process, not per session. */
let bundleStateMemo: { entry: string; version?: string; digest: string } | null = null;

/** Test hook — drop the per-process bundle-state memos. */
export function resetDeferredProbeMemosForTests(): void {
  bundleStateMemo = null;
  bundleVersionMemo = null;
  desktopEntryVerdicts.clear();
  bundledProbeCandidatesMemo = null;
  bundledMachineCandidatesMemo = null;
  bundledRegistryCandidatesMemo = null;
  entrySelectionMemo = null;
}

/** Open a metadata path NONBLOCKING (a no-op for regular files; a FIFO swapped
 * in for one answers at once instead of blocking the initialize-time read
 * until a writer shows up) and hand back the descriptor plus its real
 * identity. Only a REGULAR file within `maxBytes` proceeds. The failures are
 * kept apart: an ABSENT path (or a non-regular one on the opened descriptor)
 * answers null — the caller falls through to the sibling archive — while a
 * file that exists but cannot be OPENED (EACCES above all) answers
 * "unreadable" and a regular file over the cap answers "oversized": both mean
 * the metadata is PRESENT but unread, which the caller treats as an UNKNOWN
 * version — never a fallback to another bundle beside a file it could not
 * read. */
function openBoundedRegularFile(
  path: string,
  maxBytes: number,
): { fd: number; size: number } | "oversized" | "unreadable" | null {
  let fd: number | undefined;
  try {
    // O_NONBLOCK is absent on Windows (undefined at runtime — the type lies):
    // coalesce to 0, a plain blocking open of what must be a regular file.
    fd = openSync(
      path,
      fsConstants.O_RDONLY | ((fsConstants as { O_NONBLOCK?: number }).O_NONBLOCK ?? 0),
    );
    const st = fstatSync(fd);
    if (!st.isFile()) {
      closeSync(fd);
      return null;
    }
    if (st.size > maxBytes) {
      closeSync(fd);
      return "oversized";
    }
    return { fd, size: st.size };
  } catch (err) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // already closed
      }
    }
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    // An open failure on a path that is demonstrably NOT a regular file (a
    // Unix-domain socket answers ENXIO on Linux, a FIFO EAGAIN-shaped
    // errors) is a miss, not an unread file: the sibling archive stays
    // reachable. When the type cannot be determined, fail closed.
    try {
      if (!statSync(path).isFile()) return null;
    } catch {
      // fall through: unreadable
    }
    return "unreadable";
  }
}

/** Read `package.json` version from an Electron app.asar header without buffering the archive. */
export function readAsarPackageVersion(asarPath: string): string | undefined {
  let fd: number | undefined;
  try {
    const opened = openBoundedRegularFile(asarPath, Number.MAX_SAFE_INTEGER);
    if (!opened || typeof opened === "string") return undefined;
    fd = opened.fd;
    const sizeBuf = Buffer.alloc(16);
    if (readSync(fd, sizeBuf, 0, 16, 0) !== 16) return undefined;
    const headerSize = sizeBuf.readUInt32LE(4) + 8;
    const jsonLen = sizeBuf.readUInt32LE(12);
    if (jsonLen <= 0 || jsonLen > 16 * 1024 * 1024) return undefined;
    // Every allocation is bounded by the ARCHIVE's real size first: this
    // reader is reachable from custom and Registry-discovered bundles now,
    // and a damaged archive must not be able to demand memory. The declared
    // header size must also CONTAIN the JSON — a smaller headerSize would let
    // the package.json range below overlap the header chunk.
    const fileSize = fstatSync(fd).size;
    if (16 + jsonLen > fileSize || headerSize < 16 + jsonLen) return undefined;
    const headerBuf = Buffer.alloc(jsonLen);
    if (readSync(fd, headerBuf, 0, jsonLen, 16) !== jsonLen) return undefined;
    const header = JSON.parse(headerBuf.toString("utf8")) as {
      files?: Record<string, { size?: number; offset?: string }>;
    };
    const pkgNode = header.files?.["package.json"];
    // An Electron asar offset is a DECIMAL STRING: `null` slips a presence
    // check and Number(null) === 0 would read the header itself as
    // package.json. Validate the shape — and the value as a nonnegative safe
    // integer — BEFORE any coercion.
    if (
      !pkgNode ||
      typeof pkgNode.size !== "number" ||
      typeof pkgNode.offset !== "string" ||
      !/^\d+$/.test(pkgNode.offset)
    ) {
      return undefined;
    }
    // package.json is small by construction; the cap mirrors the resolver's
    // own asar parser.
    if (pkgNode.size <= 0 || pkgNode.size > 1024 * 1024) return undefined;
    const rawOffset = Number(pkgNode.offset);
    if (!Number.isSafeInteger(rawOffset) || rawOffset < 0) return undefined;
    const offset = headerSize + rawOffset;
    if (offset + pkgNode.size > fileSize) {
      return undefined;
    }
    const pkgBuf = Buffer.alloc(pkgNode.size);
    if (readSync(fd, pkgBuf, 0, pkgNode.size, offset) !== pkgNode.size) return undefined;
    const pkg = JSON.parse(pkgBuf.toString("utf8")) as { version?: unknown };
    return typeof pkg.version === "string" ? pkg.version : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** The metadata readers below are reachable from custom and
 * Registry-discovered bundles now; an oversized regular file must read as an
 * UNKNOWN version (never a full-buffer read, never a fallback to another
 * bundle). package.json is small by construction — the cap mirrors the
 * resolver's own asar parser. */
const METADATA_MAX_BYTES = 1024 * 1024;

function readDesktopBundleVersion({ entry, canonicalEntry }: EntrySelection): string | undefined {
  // An empty entry (no published layout on the platform) must fail closed
  // BEFORE any path is derived: dirname("") is ".", and the bridge's working
  // directory must never be able to answer the gates.
  if (!entry) return undefined;
  // Metadata is read beside the entry Node will actually RUN: the
  // discovery-only tiers accept a SYMLINKED candidate, and its link-level
  // sibling may belong to a different bundle than the target (a user-level
  // macOS bundle whose zcode.cjs links into an older install must not
  // advertise the link's newer Info.plist). The original spelling stays
  // what the probe allowlist and the argv identity check see.
  let base = canonicalEntry ?? entry;
  if (canonicalEntry === undefined) {
    try {
      base = realpathSync(entry);
    } catch {
      // unreadable — derive from the given spelling and fail closed below
    }
  }
  // Windows and Linux bundles carry no Info.plist: the desktop version is the
  // package.json inside resources/app.asar (or an unpacked resources/app).
  if (process.platform !== "darwin") {
    const p = process.platform === "win32" ? path.win32 : path;
    const resourcesDir = p.dirname(p.dirname(base));
    const unpackedPkg = p.join(resourcesDir, "app", "package.json");
    // A regular file, not merely an existing path: a DIRECTORY named
    // package.json must not mask a valid archive beside it. A regular file
    // that cannot be OPENED (EACCES) or parsed is an UNKNOWN version — it
    // must not fall through to the archive beside it (an unreadable unpacked
    // tree would then ENABLE gates its own version fails closed).
    const opened = openBoundedRegularFile(unpackedPkg, METADATA_MAX_BYTES);
    if (typeof opened === "string") return undefined;
    if (opened) {
      try {
        const pkgBuf = Buffer.alloc(opened.size);
        if (readSync(opened.fd, pkgBuf, 0, opened.size, 0) !== opened.size) return undefined;
        const pkg = JSON.parse(pkgBuf.toString("utf8")) as { version?: unknown };
        return typeof pkg.version === "string" ? pkg.version : undefined;
      } catch {
        return undefined;
      } finally {
        closeSync(opened.fd);
      }
    }
    return readAsarPackageVersion(p.join(resourcesDir, "app.asar"));
  }
  const plistPath = path.join(path.dirname(base), "../../Info.plist");
  const opened = openBoundedRegularFile(plistPath, METADATA_MAX_BYTES);
  if (!opened || typeof opened === "string") return undefined;
  try {
    const plistBuf = Buffer.alloc(opened.size);
    if (readSync(opened.fd, plistBuf, 0, opened.size, 0) !== opened.size) return undefined;
    return /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/u.exec(
      plistBuf.toString("utf8"),
    )?.[1];
  } catch {
    return undefined;
  } finally {
    closeSync(opened.fd);
  }
}

/** A generous ceiling for the entry digest — far above every published
 * bundle, but a bound all the same: discovery accepts paths by existence, so
 * an endlessly growing file swapped in for the entry must not turn the
 * synchronous initialize-time hash into an unbounded read. Over the cap reads
 * as an unknown state — the same fail-closed verdict an unreadable entry
 * gets. */
const ENTRY_HASH_MAX_BYTES = 512 * 1024 * 1024;

/** sha256 of the entry, hashed in FIXED-SIZE chunks: the diagnostic reports
 * the pin for discovery-only installs too, a huge entry must not demand its
 * whole size in one buffer, and the open is NONBLOCKING with a regular-file
 * check on the descriptor — a FIFO or device swapped in for the entry must
 * not hang or feed the hash. */
function hashEntry(entry: string): string {
  const opened = openBoundedRegularFile(entry, ENTRY_HASH_MAX_BYTES);
  // Unreadable, oversized or absent entry: no digest. Callers treat a throw
  // as a failed read — the same contract the plain openSync had.
  if (!opened || typeof opened === "string") {
    throw new Error(`entry digest unavailable: ${entry}`);
  }
  const hash = createHash("sha256");
  try {
    const chunk = Buffer.alloc(1024 * 1024);
    let remaining = opened.size;
    while (remaining > 0) {
      const n = readSync(opened.fd, chunk, 0, Math.min(chunk.length, remaining), null);
      if (n <= 0) throw new Error(`entry ended before ${opened.size} bytes were hashed`);
      hash.update(n === chunk.length ? chunk : chunk.subarray(0, n));
      remaining -= n;
    }
    // The file must not have GROWN while it was hashed: the child re-verifies
    // the full bytes before executing, but the parent-side verdict here is
    // made only on what was read — an early EOF or a mid-hash replacement
    // must not produce a digest for bytes this process never saw.
    if (fstatSync(opened.fd).size !== opened.size) {
      throw new Error("entry size changed while hashed");
    }
  } finally {
    closeSync(opened.fd);
  }
  return hash.digest("hex");
}

/** Bundle state for a SELECTION the caller already made (both callers select
 * first and reject a miss before calling). The memos are fed by STABLE
 * selections only: a flight borrowed behind a transient override re-reads
 * every time, so the same path — later validated as the override — cannot
 * inherit the unknown version (or unknown state) cached while its metadata
 * was still missing. */
function bundleState(selection: EntrySelection): { version?: string; digest: string } {
  // A miss answers an UNKNOWN state without reading anything: leftover
  // metadata beside the non-regular fallback path must never answer the
  // gates, and no digest of a path that may not exist is attempted.
  if (!selection.found) return { version: undefined, digest: "" };
  const { entry, canonicalEntry } = selection;
  // A version-only read can keep the validated metadata source. The probe
  // must also know the raw launch path still points at that source before
  // it uses a version and digest together, even when both were memoized.
  if (canonicalEntry !== undefined && realpathSync(entry) !== canonicalEntry) {
    throw new Error(`entry target changed: ${entry}`);
  }
  const stable = selection.sticky !== false;
  if (stable && bundleStateMemo && bundleStateMemo.entry === entry) return bundleStateMemo;
  const version = readDesktopBundleVersion(selection);
  const digest = hashEntry(canonicalEntry ?? entry);
  const next = { entry, version, digest };
  if (stable) bundleStateMemo = next;
  return next;
}

/** Per-process bundle-VERSION memo (no entry hashing — capability gates that
 * only need the version must not pay the sha256 of the whole bundle). */
let bundleVersionMemo: { entry: string; version?: string } | null = null;

/** Desktop bundle version, or undefined when unreadable (non-desktop setups).
 * A MISS answers undefined without a read; a STABLE selection feeds the
 * memo, a borrowed one re-reads (see `bundleState`). */
export function desktopBundleVersion(): string | undefined {
  const selection = selectedBundleEntry();
  if (!selection.found) return undefined;
  const entry = selection.entry;
  const stable = selection.sticky !== false;
  if (stable && bundleVersionMemo && bundleVersionMemo.entry === entry) {
    return bundleVersionMemo.version;
  }
  let version: string | undefined;
  try {
    version = readDesktopBundleVersion(selection);
  } catch {
    version = undefined;
  }
  if (stable) bundleVersionMemo = { entry, version };
  return version;
}

/** Numeric segment compare of dot-separated version strings. */
function versionAtLeast(version: string, min: string): boolean {
  const a = version.split(".").map((s) => Number.parseInt(s, 10));
  const b = min.split(".").map((s) => Number.parseInt(s, 10));
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    if (av !== bv) return av > bv;
  }
  return true;
}

/**
 * Whether the desktop bundle's version is >= `min`. Used by capability gates
 * that must answer at `initialize` — before any backend exists to probe —
 * against a source-verified version floor. Fail closed: an unreadable bundle
 * (non-desktop setups) answers false, never a wrong claim of support.
 */
export function desktopBundleAtLeast(min: string): boolean {
  const version = desktopBundleVersion();
  return version !== undefined && versionAtLeast(version, min);
}

/**
 * Desktop bundle floor for the rewind extensions (`_meta.zcode.rewind`): the
 * v4 conversation commands editUserQuery/retryTurn and the rowsRange read
 * have existed since the earliest visible upstream tag (3.14.3) and were
 * audited additive through 3.18.2 — see both faces' initialize capability flag.
 */
export const REWIND_BUNDLE_FLOOR = "3.14.3";

/**
 * Desktop bundle floor for CLIENT REQUEST SIGNING on coding-plan model
 * requests (#450): the 4.0.0 bundle (CLI 0.18.0, build 10870) ships
 * `requiresClientRequestSigning` and fails a coding-plan request CLOSED when
 * the host-served key cannot be parsed as the signing credential. Older
 * desktops keep serving keys unvalidated — their signing floor is unverified,
 * and a key that fails the parse may still authenticate there as a plain
 * Bearer credential.
 */
export const CLIENT_SIGNING_BUNDLE_FLOOR = "4.0.0";

/** Whether the installed desktop bundle carries the rewind command set. */
export function rewindBundleSupported(): boolean {
  return desktopBundleAtLeast(REWIND_BUNDLE_FLOOR);
}

/** Read-only bundle pin diagnostics; no backend or user state is opened. The
 * path eligibility is reported SEPARATELY from the pin result: a published
 * bundle unpacked at a custom path shows pin=match with the probe still
 * disabled, so the fallback stays diagnosable. */
export function catalogProbeDiagnostic(): string {
  try {
    const selection = selectedBundleEntry();
    if (!selection.found) return "catalog probe: desktop bundle unavailable";
    const { version, digest } = bundleState(selection);
    const eligible = probePathEligible(selection.entry);
    return (
      `catalog probe: version=${version ?? "unknown"} sha256=${digest} ` +
      `pin=${auditedBundleMatches(version ?? "", digest) ? "match" : "mismatch"} ` +
      `probe=${eligible ? "path-eligible" : "path-ineligible"}`
    );
  } catch {
    return "catalog probe: desktop bundle unavailable";
  }
}

/**
 * Whether the interpreter of a probe argv (a real path) is one the bridge
 * runs the backend under. Its own interpreter always is. A Bun host is the
 * exception: zcode.cjs loads `node:sea`, which Bun lacks, so the backend —
 * and with it the probe — runs under the Node the resolver picked, the first
 * candidate that passed the runtime probe (`nodeSupportsBackendRuntime`).
 * Until 2026-12-09 only the bridge's own interpreter was accepted, which
 * refused every Bun-hosted bridge (the default runtime wherever Bun >= 1.4
 * is installed) before the bundle pin was even read. (#506)
 */
function probeInterpreterTrusted(interpreter: string): boolean {
  // Judged, never thrown: inside a compiled executable this process's own
  // interpreter is the executable — one a later build sweeps while the bridge
  // keeps running — and a throw here reads as "not verified" for the rest of
  // that bridge's life.
  const own = realPathOrNull(process.execPath);
  if (own !== null && interpreter === own) return true;
  if (!process.versions.bun) return false;
  const picked = resolveZcodeCommand({ catalogProbe: true })[0];
  return picked !== undefined && interpreter === realpathSync(picked);
}

function realPathOrNull(file: string): string | null {
  try {
    return realpathSync(file);
  } catch {
    return null;
  }
}

/**
 * The entry's index in a launch argv, or -1 when the argv is not a plain
 * launch of `entry`. The bundle pin is judged after it; exported so the
 * interpreter rule is testable without a real bundle. (#506)
 */
export function parseEntryIndex(argv: readonly string[] | undefined, entry: string): number {
  if (!argv || argv.length < 4) return -1;
  // Do not trust wrappers, interpreter flags or aliases to an arbitrary CLI.
  if (!probeInterpreterTrusted(realpathSync(argv[0]!))) return -1;
  let index = 1;
  if (argv[index] === "--no-network-family-autoselection") index++;
  if (argv[index] === "--dns-result-order=ipv4first") index++;
  if (argv[index + 1] !== "app-server" || argv[index + 2] !== "--stdio") return -1;
  const tail = argv.slice(index + 3);
  if (tail.length !== 0 && !(tail.length === 2 && tail[0] === "--disallowed-tools" && tail[1]))
    return -1;
  const candidate = argv[index];
  if (!candidate) return -1;
  if (process.platform === "win32") {
    const resolvedEntry = path.resolve(entry);
    if (path.resolve(candidate).toLowerCase() !== resolvedEntry.toLowerCase()) return -1;
    const realEntry = realpathSync(entry);
    if (
      realpathSync(candidate) !== realEntry ||
      realEntry.toLowerCase() !== resolvedEntry.toLowerCase()
    ) {
      return -1;
    }
    return index;
  }
  if (candidate !== entry || realpathSync(entry) !== entry) return -1;
  return index;
}

/** Identity is necessary, but is not an authorization to access a data store. */
function verifiedDigest(
  argv?: readonly string[],
): { entry: string; index: number; digest: string } | null {
  try {
    const selection = selectedBundleEntry();
    if (!selection.found) return null;
    const entry = selection.entry;
    const index = parseEntryIndex(argv, entry);
    if (index < 0) return null;
    // Two-tier execution (proposal 0004): the probe runs only for entries in
    // the probe-eligible fixed layouts. ZCODE_BIN and every discovery-only
    // location widen the version GATES — a custom install never executes the
    // probe, however byte-identical its entry is to a pinned release (the
    // entry digest does not cover the dependencies the loader resolves from
    // the entry's directory, which is why the boundary is the directory).
    if (!probePathEligible(entry)) return null;
    const { version, digest: actual } = bundleState(selection);
    const expected = version ? AUDITED[version] : undefined;
    if (!version || !auditedBundleMatches(version, actual)) {
      warn(`Deferred catalog probe pin mismatch: version=${version ?? "unknown"} sha256=${actual}`);
      return null;
    }
    return expected ? { entry, index, digest: expected } : null;
  } catch {
    return null;
  }
}

export function deferredProbeCapabilityVerified(argv?: readonly string[]): boolean {
  return verifiedDigest(argv) !== null;
}

/** Read, verify and execute the same bytes inside the child, retaining the
 * original filename for bundled resource and relative module resolution. */
export function boundDeferredProbeCommand(argv: readonly string[]): string[] | null {
  const verified = verifiedDigest(argv);
  if (!verified) return null;
  const { entry, index, digest } = verified;
  const loader = `
    const fs = require("node:fs"), crypto = require("node:crypto"), Module = require("node:module"), path = require("node:path");
    const filename = ${JSON.stringify(entry)};
    const bytes = fs.readFileSync(filename);
    if (crypto.createHash("sha256").update(bytes).digest("hex") !== ${JSON.stringify(digest)}) process.exit(78);
    const main = new Module(filename);
    main.id = "."; main.filename = filename; main.paths = Module._nodeModulePaths(path.dirname(filename));
    process.mainModule = main; Module._cache[filename] = main;
    main._compile(bytes.toString("utf8"), filename);
    main.loaded = true;
  `;
  return [argv[0]!, ...argv.slice(1, index), "-e", loader, ...argv.slice(index)];
}
