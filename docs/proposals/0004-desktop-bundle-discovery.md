# Proposal 0004 — Desktop bundle discovery: honor ZCODE_BIN on every platform

Status: implemented (revised to the discovery tier after maintainer review of
the first implementation; rebased onto 0.111.0, carrying #506's 4.2.0 pin and
`probeInterpreterTrusted`) · Date: 2026-12-07 (revised 2026-12-09) · Affects:
`src/config/deferred-probe-capability.ts`, `src/backend/resolve.ts`, every
`desktopBundleAtLeast` version gate

## Problem

The bridge cannot read the desktop bundle outside the one location its table
knows per platform, and every capability gate built on that read fails closed
there:

- `desktopBundleEntryPaths()` (win32) knows exactly one location:
  `%LOCALAPPDATA%\Programs\ZCode\resources\glm\zcode.cjs` — while the
  resolver's `bundledZcodeCandidates()` already knows more published layouts
  (`%ProgramFiles%\ZCode`, the Registry install locations, the user-level
  `~/Applications/ZCode.app` on macOS). The comment at the resolver's list
  says the two are meant to agree — "the version the gates read is the bundle
  this resolver launches" — and they agreed on Linux only. A standard install
  in the second location stays dark with no `ZCODE_BIN` set at all.
- `desktopBundleEntryPath()`'s `entries.length === 1` early return bypasses
  the `ZCODE_BIN` consultation entirely on win32 and macOS — and even where
  consulted, `entries.includes(explicit)` accepts only paths already in the
  known-layout list, so a custom install directory can never qualify.
- Consequence on a custom install (observed: `D:\Develop\Agent\Zcode`, a
  Registry-known location): every `desktopBundleAtLeast()` gate answers
  false — the rewind extension floor never advertises `_meta.zcode.rewind`,
  `agentAlwaysBackgroundEnabled` is omitted on
  `session/requestRuntimePreferences` (a 4.0+ backend runs the upstream
  default, always-background, without the user-config opt-out being
  sendable), and the client-request signing gate
  (`CLIENT_SIGNING_BUNDLE_FLOOR`, #450) reads false — with the signing
  runtime that makes every model request on the provider fail closed.

(The AUDITED pin table's missing 4.1.2 row was the proposal's other half;
that row landed separately on main in #472 and is not carried here.)

## Design (as implemented)

1. **One list instead of three.** The gates' entry list is derived from the
   resolver's `bundledZcodeCandidates()` — now platform-strict (before, the
   non-win32 branch mixed macOS and Linux paths; the cross-platform entries
   never existed, so the resolver's behavior is unchanged). The deferred
   catalog probe's execution allow-list is the resolver's probe-eligible
   fixed-layout subset (`bundledZcodeProbeCandidates()`); third lists like
   the old `probeAllowedEntryDirs()` are gone — the gates and the resolver
   cannot drift again. The candidate lists are memoized per process (on
   win32 the full list consults the Registry — an exec with a 3s timeout —
   and the gates run on every session/new flight; the fixed layouts answer
   first, so a standard install never pays the query, and past them the
   entry scan walks only what discovery adds).
2. **`ZCODE_BIN` participates in DISCOVERY on every platform**, with its two
   documented meanings kept apart:
   - a candidate that VALIDATES as a desktop bundle entry wins: an absolute
     regular file named `zcode.cjs`, inside a `glm` directory, whose sibling
     resources level carries the metadata the version reader consumes
     (`app.asar` / unpacked `app/package.json`; macOS `Contents/Info.plist`),
     answered as its canonical (realpath-resolved) path and memoized per
     process. This is deliberately MINIMAL: `ZCODE_BIN` is the user telling
     the bridge what to run as the backend, and the launch path
     (`resolveZcodeCommand`) executes it on that basis alone — the read
     behind the version gates is not a trust boundary.
   - a candidate that does NOT validate (a CLI, a wrapper, a random file —
     the env var's other, older meaning, docs/TROUBLESHOOTING.md "If not
     found, set: `export ZCODE_BIN=/path/to/zcode`") falls back to the
     published list — exactly main's behavior. The gates keep working; a
     rejected override never switches anything off.
   - "never borrow" survives only where it means something: a validated
     entry whose version cannot be read answers unknown and the gates fail
     closed — the bridge never fills the gap from some OTHER installed
     bundle. (The first implementation's `UNRESOLVED_ENTRY` sentinel — which
     turned a rejected override into "no bundle at all" — is gone with the
     fallback.)
3. **Two tiers, and the probe's execution surface does not move.** The
   version gates honor the override and every published candidate; the
   deferred catalog probe executes only from the PROBE-ELIGIBLE fixed
   layouts — exactly the locations main's gate already trusted
   (`%LOCALAPPDATA%\Programs\ZCode`, `/Applications/ZCode.app`, `/opt/ZCode`,
   `/usr/share/zcode`, `/usr/lib/zcode`). Everything discovery adds — the
   machine-wide Program Files tree, the user-level macOS Applications
   folder, the Registry InstallLocations (HKCU keys are user-writable) —
   feeds discovery and the version gates and NEVER the probe: the entry
   digest does not cover the dependencies the loader resolves from the
   entry's directory, so the boundary is the directory. On win32 the folded
   directory comparison is confirmed by realpath identity (per-directory
   case sensitivity could otherwise let a same-user directory that merely
   spells like a fixed layout carry the probe). A custom install — however
   byte-identical its entry is to a pinned release — gets the version gates
   and never executes the probe. `verifiedDigest` keeps taking its entry
   from the discovery function (so the argv the resolver launches is the
   entry the verifier checks).

## Deliberately out of scope (follow-up PRs)

- **Loader containment** (module-resolution hooks, trimmed `main.paths`,
  wiped `globalPaths`, a `registerHooks` floor): the first implementation
  carried it; the review showed it changes how every probe child loads
  modules on every platform, moves a runtime floor (Node 22.15) the
  changelog does not mention, and had no test compiling the REAL bundle.
  If wanted, it comes as its own PR with one run of the real published
  bundle per platform under the hooks.
- **Version-string strictness** (`readDesktopAppVersion` becoming
  platform-strict, `wellFormedVersion` gating `ZCODE_APP_VERSION`):
  reverted to main's behavior — a `4.2.0-beta.1` or padded version must
  still reach the Start Plan gateway, which rejects requests without the
  variable.
- **Identity-hardened validation** (bigint dev/ino chain walks, pre/post
  snapshots, Windows alias matching): replaced by the minimal validator
  above; the memo accepts per-process staleness, the same trade the
  bundle-state memo has always made.
- **An asynchronous, pooled Registry lookup** (the three synchronous
  `reg.exe` queries keep main's shape, bounded by the 3s timeout each and
  reached only when neither registry-free tier answers): the tiered
  laziness bounds the common case; the follow-up makes discovery lazy per
  hive for first-match callers, shares one bounded in-flight lookup (or a
  short-lived cache, so misses stay retryable) between the gates and the
  launcher, and moves the initialize-time FILESYSTEM checks off the
  synchronous path with a deadline — a drive-qualified InstallLocation (or
  override) is spelling-safe only: a mapped drive or a junction to a share
  can still stall a `statSync`/`realpathSync` that the subprocess timeout
  does not cover. The per-process Registry memo trades staleness for
  bounded flights (a stale nonempty list persists until restart), the same
  trade every other memo here makes.
- **Mapped network drives and junction-to-share paths in the Registry tier**:
  a drive-qualified InstallLocation is not necessarily local, and one
  synchronous existence check can still stall after `reg.exe` returned;
  treated together with the async lookup above.
- **Gates/launcher selection sharing when `ZCODE_BIN` is unset** (the known
  mismatch below): the version the gates read can belong to a bundle the
  PATH-resolved launcher is not; the fix derives version metadata from the
  same selected backend entry.
- **One asar reader instead of two**: the gates' bounded
  `readAsarPackageVersion` and the resolver's memoized
  `readAsarHeaderPackageVersion` stay separate — they serve different
  callers (an unknown-version fail-closed gate read vs the provider table's
  version memo), and merging them would grow this diff for no behavior
  change.
- The AUDITED 4.1.2 pin row: landed in #472; the 4.2.0 row and the
  Bun-host interpreter rule (`probeInterpreterTrusted`, exported
  `parseEntryIndex`) are main's #506, carried by the rebase.

## Semantics

- Fail-closed posture unchanged: unknown version or hash ⇒ no probe, one
  warn per process, gates answer false.
- The per-process memos keep their behavior (a mid-process desktop update is
  served by the next bridge restart).
- Review hardening: Registry discovery runs `reg.exe` from a DRIVE-QUALIFIED
  `SystemRoot` only (an absent or malformed one skips Registry discovery —
  no `C:\Windows` guess) and skips UNC or drive-relative InstallLocations and
  `ProgramFiles`/`LOCALAPPDATA` values (an `existsSync` to a network share
  or the working directory would sit unbounded on the initialize-time scan);
  the macOS machine-wide tier requires an ABSOLUTE `os.homedir()` for the
  same reason; the Registry tier is consulted only when neither the
  probe-eligible layouts nor the registry-free machine-wide additions answer,
  in the gates and in the resolver's own first-match scan alike; every tier
  scan (gates and launcher) requires a REGULAR file — a directory or special
  file named `zcode.cjs` cannot win discovery or mask later tiers; the
  aggregate candidate list dedupes EXACT normalized paths (no case folding —
  a folded duplicate could make the list disagree with what the tiered scans
  select); every metadata read is bounded (asar header bounds plus
  declared-size consistency, a DECIMAL-STRING offset validated before any
  coercion, 1 MiB caps for the archive's `package.json`, an unpacked
  `package.json` and `Info.plist`) — absent metadata falls through to the
  sibling archive, while metadata that is PRESENT but unread (EACCES) or
  oversized reads as an unknown version, never a fallback to another bundle;
  the metadata opens are nonblocking and require a regular file on the
  opened descriptor; the entry hash is computed in fixed-size chunks through
  the same bounded nonblocking open with a total byte cap sized for
  supported bundles; probe eligibility requires the RESOLVED entry's parent
  to BE the resolved allowlisted directory (`path.dirname(realEntry) ===
realpathSync(dir)`); entry file and directory names fold only where the
  filesystem folds (win32), and the override must pass the same raw-spelling
  JS-entry classification the launcher applies (`isRawJsEntry`) so the gates
  never describe a runtime the launcher would not start, and on win32 it
  must be DRIVE-QUALIFIED (a UNC override would put the synchronous
  validation reads on a share). A made entry selection is kept for the
  process (like the version and digest memos); a MISS is NOT — the fallback
  path is a display value only (no version or digest read goes through it),
  the empty Registry result is not memoized, and an override whose file was
  simply absent is re-checked on the next flight — a bundle installed
  before the first backend launch is noticed, the same policy
  `discoverZcodeBin` applies.
- Known mismatch, documented out of scope: with `ZCODE_BIN` UNSET,
  `discoverZcodeBin()` can pick a PATH CLI while the version gate reads an
  installed desktop bundle — the version then describes an executable the
  bridge is not launching. The correct fix derives version metadata from the
  same selected backend entry; this proposal states the mismatch explicitly
  rather than half-fixing it. For the same reason the doctor's
  `probe=path-eligible` describes the SELECTED entry's location only — an
  override whose raw spelling differs from its canonical form (a `./` in the
  value) still refuses the probe at the argv identity check, and the
  diagnostic does not pretend to predict that refusal.

## Verification

- `tests/deferred-probe-linux.test.ts`: candidate-list derivation per
  platform (S3), override validation (custom install honored with its own
  version; canonical spelling), fallback for non-entry overrides (gates keep
  main's behavior, same answer as unset), no-borrow for a valid entry with
  unreadable metadata, probe denial for custom override entries, pin lookup,
  malformed-ASAR bounds, live audited-bundle case.
- `tests/deferred-probe-fail-closed.test.ts`: the deferred-create guard
  declines a REAL unverified bundle entry (a fixture under the hermetic HOME,
  version below every floor) — host-independent, and still correct after the
  fallback change (a bogus `ZCODE_BIN` no longer means "unverified backend";
  a valid-but-unaudited entry does).
- `tests/setup/hermetic-home.ts` deletes `ZCODE_BIN` (a developer's override
  must not point the gates outside the hermetic home).
- Execution-boundary acceptance: a custom override entry never yields a
  probe command; the live audited-bundle case still verifies.
