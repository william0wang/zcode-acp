# Proposal 0004 — Desktop bundle discovery: ZCODE_BIN on every platform + the 4.1.2 pin

Status: proposed (awaiting open code review — implementation deliberately not
started) · Date: 2026-12-07 · Affects:
`src/config/deferred-probe-capability.ts`, every `desktopBundleAtLeast`
version gate

## Problem

Two coupled gaps, one theme: **the bridge cannot read the desktop bundle**
on an increasing share of real machines, and every capability gate built on
that read fails closed there.

**(a) The `AUDITED` pin table has no 4.1.2 row.**
`AUDITED` (`deferred-probe-capability.ts:23-27`) pins desktop version →
sha256 of the bundled `zcode.cjs` for 3.18.0 / 3.18.2 / 4.0.0 — the
allow-list for executing bundle bytes in-process
(`boundDeferredProbeCommand`, `server.ts:897-898`) and for the deferred
catalog probe (`initial-model-catalog.ts:64`). The desktop auto-updated to
4.1.2 on 2026-11-30 (docs/BACKLOG.md "4.1.2 observation"); with no row,
`auditedBundleMatches` fails, a "Deferred catalog probe pin mismatch" warn
fires once per process, and the probe capability is OFF for every standard
install that took the update — until a row lands.

**(b) Custom installs never resolve a bundle at all.**
- `desktopBundleEntryPaths()` (win32) knows exactly one location:
  `%LOCALAPPDATA%\Programs\ZCode\resources\glm\zcode.cjs`.
- `desktopBundleEntryPath()`'s `entries.length === 1` early return
  (`:47`) bypasses the `ZCODE_BIN` consultation entirely on win32 and
  macOS — and even where consulted, `entries.includes(explicit)` (`:49`)
  accepts only paths that are already in the known-layout list, so a
  custom install directory can never qualify.
- Consequence on a custom install (this machine: `D:\Develop\Agent\Zcode`):
  every `desktopBundleAtLeast()` gate answers false — the rewind extension
  floor never advertises `_meta.zcode.rewind`, `agentAlwaysBackgroundEnabled`
  is omitted on `session/requestRuntimePreferences` (so a 4.0 backend runs
  the upstream default, always-background, without the user-config opt-out
  being sendable), and the catalog probe is unavailable. This is the
  pre-existing gap docs/BACKLOG.md's 4.1.2 observation buckets as "(b)".

The two gaps compound: fixing (a) alone still leaves every custom install
dark, and the 4.0-era version gates multiply the cost of staying dark.

## Proposed changes

1. **Honor `ZCODE_BIN` as the bundle entry on ALL platforms**, aligning it
   with its existing meaning as the CLI override
   (`src/backend/resolve.ts:612`). Scope is TWO-TIER (review round 1 —
   trust boundary):
   - **Version gates** (`desktopBundleAtLeast` — the rewind floor,
     `agentAlwaysBackgroundEnabled`, and future floors): the override
     participates fully. Version reading requires a recognizable desktop
     layout around the entry (`resources/app.asar` or the unpacked
     `resources/app/` sibling — `readDesktopBundleVersion` already derives
     that from the entry; macOS stays Info.plist-based). A readable file
     WITHOUT that layout answers `unknown` — and an invalid or non-desktop
     override yields UNKNOWN capabilities, never the default desktop's
     version borrowed for a different backend.
   - **Probe execution** (`boundDeferredProbeCommand`): byte-identity with
     a pinned release is NOT sufficient on its own — the child loader
     derives module lookup paths from the entry's DIRECTORY, so a
     relocated tree can carry unaudited dynamically loaded code even when
     the entry bytes hash-match. The execution gate stays
     directory-allowlisted to the audited published layouts. `ZCODE_BIN`
     widens DISCOVERY (the version gates), never the execution
     allow-list; machines outside the audited layouts keep the probe
     fail-closed and still get the version gates.
2. **Normalization**: discovery and verification must AGREE on the same
   path. Resolve `ZCODE_BIN` through realpath at discovery (Windows
   comparison stays case-insensitive, as `parseEntryIndex` already is);
   relative paths or symlinks/junctions that do not survive
   canonicalization are discovery-rejected with a one-line warn — never
   half-supported (discovery-ok, verification-never).
3. **Win32 path list**: keep `%LOCALAPPDATA%\Programs\ZCode` as the
   default; optionally append additional PUBLISHED layouts if confirmed
   (verify against a real per-machine install before adding). Do not guess
   registry scavenging in v1 — `ZCODE_BIN` is the custom-install answer,
   matching how Linux treats relocation.
4. **Add `AUDITED["4.1.2"]` only after hashing a PUBLISHED package** — the
   3.18/4.0 recipe: official installer/deb/rpm/pacman/AppImage, extract
   `resources/glm/zcode.cjs`, sha256, confirm cross-platform byte-identity
   before sharing the row. Never pin from a machine's local bundle alone —
   that proves nothing about the published release. Two additions from
   review round 1: (a) the WINDOWS published artifact must be part of the
   hash evidence — two Linux package formats cannot establish the Windows
   bytes; (b) the pin lands only with a release-specific pass of the
   non-persisting deferred-create contract the allow-list protects — an
   isolated end-to-end catalog probe on the published bundle (probe →
   catalog returned → NO persisted session/conversation, cleanup on
   timeout). The 4.1.2 observation is bundle-probed only, so provenance
   alone does not re-prove that contract.
5. While in the file: confirm `parseEntryIndex`'s win32 branch
   (case-insensitive resolve + realpath) treats a `ZCODE_BIN`-supplied
   entry unchanged; add a test that the env var flows through both
   `desktopBundleEntryPath()` and the probe verification.

## Semantics

- Fail-closed posture unchanged: unknown version or hash ⇒ no probe, one
  warn per process, gates answer false.
- The per-process bundle-state memo keeps its behavior (a mid-process
  desktop update is served by the next bridge restart).

## Verification

- Unit tests: `ZCODE_BIN` precedence (set → used; set-but-unreadable →
  falls back closed; unset → platform list), win32 list contents, pin
  lookup.
- The pin row's PR body carries the hash evidence (package source, sha256,
  cross-platform comparison) — same bar as the 3.18/4.0 pins.
- Manual: on a custom-install machine with `ZCODE_BIN` pointing at the
  bundle, `catalogProbeDiagnostic()` reads `version=4.1.2 pin=match` and
  the rewind/always-background gates engage.

## Alternatives considered

- **Pin this machine's bundle hash** — rejected: a custom install's bytes
  are not evidence about the published package; it would break the pin's
  entire meaning.
- **Registry-based install discovery on win32** — deferred: heavier,
  Windows-only, and `ZCODE_BIN` already covers the population that can set
  it (headless/serve bridges and TUI launches all inherit env).
- **Trust any readable bundle** — rejected: the gate exists so the bridge
  never executes unaccounted bytes.
