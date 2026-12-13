# Releasing

Releases are cut by [release-please](https://github.com/googleapis/release-please)
from Conventional Commits on `main`: `feat:` → minor, `fix:`/`perf:` → patch,
`feat!:` or a `BREAKING CHANGE:` footer → major. Squash-merge PRs with a
conventional title, or the change is invisible to release-please. Never
hand-bump `package.json` version or `.release-please-manifest.json` —
release-please maintains both.

## The procedure is internal

This document holds no release steps. The step-by-step procedure lives in the
maintainer's internal runbook, `.zcode/docs/releasing-runbook.md` (gitignored,
not in this repository), which is the only copy: every release follows its
steps in order, and every other document only points to it.

## Registry

The ACP Registry entry (`agentclientprotocol/registry`, id `zcode-acp`) pins
an explicit `package@version` for first inclusion, but its sync bot follows
new npm versions automatically afterwards — a release needs no registry PR.
