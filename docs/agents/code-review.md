# Code review: OpenCodeReview (`ocr`)

Every completed work unit — a proposal/design doc or a code change — is
**committed, then sent to OpenCodeReview before a PR opens**. Findings are
triaged in the same session when practical. The tool is the npm global
`ocr` (Alibaba `open-code-review`; config in `~/.opencodereview/config.json`,
provider `openai-responses` / `gpt-6.2-sol`; verify with `ocr llm test`).

## When to run what

| Work unit                         | Command                                                                                                          |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| A commit / PR with code changes   | `ocr review --commit <sha>` (or `--from/--to`), with `--background-file` pointing at the driving proposal/handoff |
| A proposal / design doc (or docs) | `ocr scan --path <files>` (whole-file), with `--background` describing the doc's role                            |

Sequence: implement/revise → **commit → review → triage findings** →
(fix → follow-up commit or amend) → PR.

Finding-resolution thresholds:

- findings on a **proposal** are resolved before implementation starts
  (the proposal is the spec the implementation follows);
- findings on **code** are resolved before the PR opens;
- re-review only after significant changes — do not re-scan merely to
  confirm fixes the previous report already drove.

## Known limits and workarounds (verified 2026-12-07, ocr 1.14.9)

- **`.md` files are always excluded** (`unsupported_ext`): the file
  collector only accepts code extensions, and there is NO config key or
  flag for the allow-list (checked the binary's embedded keys and the
  upstream README; the vendor docs site 404s). Workaround for docs:
  copy each file to `.ocr-tmp/<name>.ts` — the copy MUST live inside the
  repo (`--path` accepts repo-relative paths only) — and pass
  `--background` stating the content is prose design documents, not code
  ("do not flag TypeScript syntax or the markdown-in-ts oddity").
  Delete the copies once the review lands.
- `.ocr-tmp/` is gitignored. Never commit copies or review reports.
- **Cost**: a 4-file scan of ~5 KB docs burned ~346k tokens (~86k/file,
  including the per-file PLAN_TASK pre-pass). Use `--no-plan` for files
  that were already planned once and `--max-tokens-budget` for wide
  sweeps. `ocr session` lists past runs, `scan --resume <id>` continues
  one, `-o <file>` writes the report.
- **Config health**: if LLM calls suddenly fail, run `ocr llm test`
  FIRST, then inspect `~/.opencodereview/config.json` — the `api_key`
  field has historically been overwritten with a PASTED IMAGE PATH (a
  drag-and-drop accident). API keys enter the config only through a
  secret handoff; never through chat, tickets or PRs.

## Finding triage

- Small, unambiguous findings: fix in the same session (repo precedent:
  `0f7f65c "fix: address review (F1-F7)"`).
- Substantive objections: do not silently override — record the decision
  and reason in the proposal / PR body (the same discipline as ADR
  conflicts).
- When a finding quotes upstream protocol behavior, check it against the
  source before accepting: RPC errors, command ack statuses and result
  dispositions are three different surfaces and are routinely conflated.

## Not wired yet

`ocr delegate` (LLM-free review spec for host-agent delegation) and
`ocr viewer` (session WebUI) exist but are not part of this flow — try
each once before adopting; do not add them to this doc speculatively.
