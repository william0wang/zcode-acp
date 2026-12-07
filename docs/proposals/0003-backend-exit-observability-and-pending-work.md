# Proposal 0003 — Backend-exit observability + a pending-background-work signal

Status: proposed (awaiting open code review — implementation deliberately not
started) · Date: 2026-12-07 · Affects: backend layer
(`jsonrpc-child.ts`), handlers (extensions, background-tasks), initialize
`_meta` advertisement

Working spec: `docs/handoff/2026-11-30-zcode-acp-bridge-observability.md`
(this proposal formalizes its scope for review; the handoff doc travels with
the implementation PR). Root-fix counterpart, other repo:
`docs/handoff/2026-11-30-t3code-acp-idle-teardown.md`.

## Problem

The 2026-11-30 incident class: T3 Code's ACP session idle-release tears down
the bridge + ZCode backend whole process tree (`taskkill /T /F`) 30 minutes
after the last run settles — while background subagents are still running in
the backend. The conversation survives (protocol-level resume), the subagents
and their unsent completion notifications do not. Five deaths timed to the
second at `previous run end + 30min`; 26 `reader exited` bridge log lines
since 2026-11-24.

The bridge contributed nothing to the forensics:

- `jsonrpc-child.ts:77` spawns the backend with `stdio:
  ["pipe", "pipe", "ignore"]` — stderr is discarded unread;
- there is no `proc.on("exit")` handler — the only trace is the post-mortem
  `reader exited` line (`jsonrpc-child.ts:240`), which carries no exit code,
  no signal, and no way to tell "T3 demolished us" from "the backend died on
  its own".

The root fix lives in t3code (open the acpRegistry flavor gate so the idle
release consults pending background work). The bridge's job is two-fold:
make every future teardown attributable, and expose the explicit
pending-work signal the t3code flavor consumes as its documented fallback.

## Proposed changes

1. **Exit observability** (`src/backend/jsonrpc-child.ts`):
   - `proc.on("exit", (code, signal))` → a single `warn()` line:
     `zcode backend exited code=… signal=…`;
   - attribution: the exit log records OBSERVATIONS, never a proven cause —
     the shutdown trigger ("backend dead" poll / stdin close / signal), and
     the kill REQUEST and its OUTCOME as separate fields. `intentional` is
     claimed only when a kill request was issued AND the child exit was
     subsequently observed; a failed or raced kill, or a normal exit code
     without one, stays `unattributed` — no bridge kill request does not
     establish self-exit. When `exit` precedes the shutdown poll the
     trigger is logged as `none-observed`. An exit CODE never identifies
     WHO killed the child. Whole-tree kills (`taskkill /T /F` from an
     external releaser) can kill the BRIDGE before its child-exit callback
     runs — that case is not observable bridge-side at all and needs the
     T3-side release record to correlate (cross-repo dependency,
     coordination contract below). The two `shutdown()` sites' semantics
     are untouched;
   - stderr capture: replace `"ignore"` with a bounded ring buffer
     (~256 KB, continuously drained so a chatty stderr can never apply
     backpressure to the backend). The one-line exit summary (code/signal +
     attribution) is unconditional; the RAW tail is NOT persisted by
     default — backend stderr can carry credentials, prompt text and
     terminal control characters, and `warn()` writes durably to the diary.
     Raw tails are opt-in (`ZCODE_ACP_BACKEND_STDERR_TAIL=1` or user
     config) with a defined sanitization (control bytes stripped) before
     they ever reach the diary. **Never into stdout** — that is the ACP
     JSON-RPC stream;
   - exit-vs-tail race: the summary is emitted IMMEDIATELY on `exit` —
     it must not wait for, or be suppressed by, the optional stderr
     drain. The tail drains separately with its own deadline (hundreds
     of ms; descendants can keep the pipe open), and a forced shutdown
     that wins the race logs an explicit "exit not observed before
     deadline" outcome instead of silently dropping the primary
     diagnostic. Both races get shutdown tests.
2. **`_zcode/pendingBackgroundWork`** (read-only ACP extension method):
   - params REQUIRE the ACP `sessionId`; an unknown session is an ERROR,
     never an idle answer (a missing mapping must not read as "no work").
     The handler resolves ACP session → backend sid through the server's
     own session registry — one session's task titles are never exposed
     through another session's lookup;
   - returns `{state: "known"|"unknown", subagentsOutstanding, count,
     callIds, tasks:[{callId, toolName?, title?, startedAt?}]}`. The data
     source is the BackgroundTaskListener's EVENT-DERIVED cache, not a
     backend roster query, and an EMPTY cache is NOT proof of idle:
     `state:"known"` requires the listener to have been attached across
     the session's whole visible lifetime (subscribed before its first
     event); a missing listener, a mid-flight attach/resume, or an
     observed event gap answers `state:"unknown"` — the consumer must
     treat unknown as not-blocking or re-query. A stale POSITIVE (a
     lost terminal event) expires through two mechanisms: consumers
     apply their own bounded pin (T3's 4h `maxIdlePin` budget is the
     natural bound), and the bridge's roster reconciliation (the
     `session/subagents` backstop) flips long-stale tracked tasks
     terminal;
   - "outstanding" spans CARD-TERMINAL until the completion
     notification turn has finished forwarding — the terminal card
     alone does not mean the result was delivered, and teardown inside
     that window would still discard it. A decision-time query between
     the two must read busy;
   - data source today: `BackgroundTaskListener
     .subagentWorkOutstanding()` (`src/handlers/background-tasks.ts:256`)
     and `.outstandingSubagentCallIds()` (`:266`), extended with the
     known/unknown coverage flag above;
3. **Inline heartbeat on bg cards**: the held-prompt loop's
   `tool_call_update` re-sends for outstanding `bg_*` cards
   (`src/handlers/session.ts:~5066-5080`) carry
   `_meta.zcode.pendingBackgroundWork` (count). This is a POSITIVE-ONLY
   hint: the loop emits while cards are outstanding and never publishes
   zero, and it is silent for work outside a held prompt. The hint is
   an attention marker, never a gate: T3 must call the extension before
   EVERY idle-release decision whenever the bridge advertises it —
   including when NO hint was ever seen (work outside a held prompt
   emits none; gating on hint history would release exactly those
   sessions).
   - registered like `_session/steering` (passthrough zod parser,
     `src/index.ts`) and declared in the initialize `_meta.zcode` block
     (`src/server.ts:1776-1784`, the `_meta.zcode.fs` declaration
     convention).
3. **Inline heartbeat on bg cards**: the held-prompt loop's
   `tool_call_update` re-sends for outstanding `bg_*` cards
   (`src/handlers/session.ts:~5066-5080`) carry
   `_meta.zcode.pendingBackgroundWork` (count). This is a POSITIVE-ONLY
   hint: the loop emits while cards are outstanding and never publishes
   zero, and it is silent for work outside a held prompt — a consumer
   that caches the last count could block release forever, one that
   reads silence as zero could kill live work. Consumers MUST re-query
   the extension (decision-time refresh) before acting on the hint; the
   hint exists so T3 notices there is something to re-query.
4. **Optional — classification only**: `bg_*` cards' `_meta.backgroundTask`
   gains `toolName` / `description` — what t3code's `extractSubagentUpdate`
   needs to classify the card as a subagent (t3code doc §3). The RESULT
   text is deliberately NOT added to the card: results already stream to
   clients as background-notification turn text; duplicating them on the
   card would need a task↔notification-turn correlation this proposal does
   not build.

## Constraints

- Held-prompt semantics untouched — the hold is the bridge's correct answer
  to subagent survival and stays.
- No "prevent bridge exit" antagonism. The T3-side release is the external
  root cause and is owned by the t3code doc; the bridge observes and
  signals, it does not fight the teardown.
- All new logging through `log()`/`warn()` (stderr).
- Tests under the hermetic HOME setup (`tests/setup/hermetic-home.ts`);
  no test touches the real `~/.zcode`.

## Coordination contract (with the t3code doc)

The bridge delivers ① exit logs with attribution, ② the
`_zcode/pendingBackgroundWork` extension + the inline `_meta` signal. Field
spelling is final in the bridge PR; a mismatch is fixed by updating the
t3code doc, not by silently diverging. Three additions from review round 2:

- **T3 probe path, gate-independent**: the t3code handoff's v1
  pending-work probe short-circuits when both `postSettleContinuation`
  and v2 work-state are off. T3 must implement a capability-gated probe
  that calls the advertised `_zcode/pendingBackgroundWork` extension
  DIRECTLY on every idle-release decision (the `_meta.zcode` declaration
  is the gate) — independent of the continuation flavor. The bridge-side
  live verification runs with continuation disabled.
- **Pre-teardown release record**: for the incident class this targets,
  no bridge exit line may survive the `taskkill /T /F`. T3 records a
  release entry (session/process identity, reason, timestamp, kill
  outcome) BEFORE the teardown, joined to the bridge instance by a
  shared correlation key — bridge PID + process start time (both sides
  can read it). The whole-tree release path is verified against an
  ACTUAL external teardown, not by killing only the backend.
- The explicit extension is the fallback signal when the flavor's
  wake-buffer path conflicts with the held-prompt semantics in live
  testing (unchanged from round 1).

## Verification

- Unit tests: exit log (code/signal, deliberate vs self-exit attribution),
  stderr ring dump, `_zcode/pendingBackgroundWork` (outstanding during a
  held prompt vs empty when idle), bg-card `_meta` fields.
- `pnpm typecheck && pnpm test && pnpm lint` green.
- Manual smoke: start a bridge, kill the backend process, the diary carries
  the attributed exit line.
- Rollout: one PR; `docs/handoff/` (untracked on the main checkout) is
  copied into the PR per the handoff's own instruction.
