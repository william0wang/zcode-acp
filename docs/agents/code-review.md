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

Before ANY review run, check what LEAVES THE MACHINE (the review sends
its full input to the configured LLM provider): the diff, whole-file
scan copies, and free-form `--background` text can carry credentials,
customer data or internal details even when the commit itself is safe.
Never pass files containing secrets (`.env*` is already gitignored) and
never paste credentials or keys into `--background`. If the inputs
cannot be shared with the provider, the work unit is reviewed MANUALLY
instead — record that decision where the review result would have gone.

Finding-resolution thresholds:

- findings on a **proposal** are resolved before implementation starts
  (the proposal is the spec the implementation follows);
- findings on **code** are resolved before the PR opens;
- re-review only after significant changes — do not re-scan merely to
  confirm fixes the previous report already drove.
- **Verify coverage before declaring a review done**: "0 findings" from
  an interrupted, failed or budget-limited run is NOT a clean review.
  `ocr session show <id>` prints the coverage line
  (`selected = completed + reused + failed + waived`) and the per-file
  table — every intended file must be `done` (or an explicit
  waive/manual decision recorded); retry or resume the rest.

## Known limits and workarounds (verified 2026-12-07, ocr 1.14.9)

- **`.md` files are always excluded** (`unsupported_ext`) on BOTH
  surfaces: `scan`'s file collector AND `review --commit/--from/--to`
  (a range review over ten committed md files reviewed only the
  accompanying `.gitignore`; the session record listed every md under
  `excluded/unsupported_ext`). There is NO config key or flag for the
  allow-list (checked the binary's embedded keys and the upstream
  README; the vendor docs site 404s). Docs are therefore reviewed
  through copies — see the candidate-set rules below for how.
- **Candidate sets** (verified by experiment):
  - `scan --path` / `review --from/--to` only select **unstaged
    modifications ∪ untracked non-ignored files**. Ignored files are
    invisible even when named explicitly; STAGED and intent-to-add
    (`git add -N`, with or without `-f`) files are invisible too —
    both answered "No files changed". A scan without `--path` falls
    back to the whole repo as candidates (then the extension gate
    still applies).
  - `review --commit <sha>` works for CODE extensions directly — that
    is the code-commit recipe, no copies involved.
- **Docs recipe**: copy each md to `.ocr-tmp/<name>.ts` (repo-relative
  path required), leave the copies UNTRACKED, run
  `ocr scan --path .ocr-tmp/… --background "…" — see below`, then
  delete the copies. Pass `--background` stating the content is prose
  design documents, not code ("do not flag TypeScript syntax or the
  markdown-in-ts oddity").
- `.gitignore` keeps `.ocr-tmp/*` ignored with `!.ocr-tmp/*.ts`
  re-included: copies must stay VISIBLE (untracked) for the scan to
  select them, while reports and receipts stay invisible. Never stage
  the copies (`git add` makes them invisible again); never commit
  them.
- **Cost**: a 4-file scan of ~5 KB docs burned ~346k tokens (~86k/file,
  including the per-file PLAN_TASK pre-pass). Use `--no-plan` for files
  that were already planned once and `--max-tokens-budget` for wide
  sweeps. `ocr session list` shows past runs, `ocr session show <id>`
  the per-file detail (including `excluded` entries — how md exclusion
  was confirmed), `scan --resume <id>` continues one, `-o <file>`
  writes the report.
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
