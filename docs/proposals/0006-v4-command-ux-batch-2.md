# Proposal 0006 — v4/command UX batch 2: queue management, feedback, fork

Status: proposed (awaiting open code review — implementation deliberately not
started) · Date: 2026-12-07 · Revised: 2026-12-07 from OCR review round 1
(9 findings incorporated) · Affects: handlers (new), `src/index.ts` routes,
initialize `_meta` advertisement

## Context — what already exists (and one stale note)

BACKLOG "Alignment opportunities" item 11 still reads "PENDING:
rewind/edit-turn/feedback/queue UX". That is half stale. Already wired over
`v4/command` / v4 reads:

- `_session/steering` → `sendText requestedDelivery guide|queue` (#352) —
  injecting text into a running turn, and queueing it for the next one;
- the precise dual stop (`stopBackendTurn`, `foregroundExecutionId`);
- `renameSession` (`src/handlers/session-titles.ts`);
- `editUserQuery` / `retryTurn` (`src/handlers/rewind.ts`, ADR-0012 in
  zcode-acp-app): CAS discipline via `v4/conversation/rowsRange`
  (`baseRevision` + `baseLogEpoch`), local `canEdit`/`canRetry` refusals,
  `disposition:"blocked"` handling, and the pre-claimed rewind turn on the
  BackgroundTaskListener;
- workflow launch/resume + the seven run queries (ADR-0029).

Verified absent from `src/` (zero hits): the **queue management ops**
(`sendQueuedNow`, `editQueueItem`, `reorderQueueItem`, `deleteQueueItem`,
`setAutoDrain`), **`setAssistantFeedback`**, **`forkAssistant`** (the
successor of the deprecated v3 `session/fork`), plus the lower-priority
`amendWorkflowRunSettings` / `discardSharedContext`. This proposal covers
the first three groups as independently shippable slices.

**House rule for ALL three slices** (review round 1): every wire fact —
payload shapes, CAS requirements, ack/disposition spelling, read faces —
is confirmed against a SYNCED upstream checkout before implementation
(pull the checkout per AGENTS.md's version-bump procedure; the current
public mirror is 4.0.0 while the machine runs 4.1.2, bundle-probed only).
This proposal names what must be confirmed; it does not assert it.

## Problem

1. **Queue write-only.** Steering can ENQUEUE an input
   (`requestedDelivery:"queue"`) but no client can see or manage the
   queue afterwards: no list, no edit, no reorder, no delete, no drain.
   martty and the App can add to a queue they cannot inspect — the user's
   only levers are "queue more" and "stop the turn".
2. **No feedback channel.** The desktop has assistant feedback
   (thumbs up/down per reply); editor clients have nothing.
   `setAssistantFeedback` is the v4 face.
3. **Fork on a deprecated wire.** The bridge still calls v3
   `session/fork` (`src/handlers/extensions.ts`), which upstream labels
   `@deprecated` (the desktop client chain is deleted; `forkAssistant`
   via `forkSessionAtMessage` is the successor). v3 works until upstream
   removes the wire case, but new fork UX should not be built on it.

## Proposed slices (one PR each, in this order)

### Slice 1 — `session/feedback` → `setAssistantFeedback`

- One extension method, passthrough zod like the other extensions; result
  mirrors the v4 ack.
- The CONTRACT is specified in the implementation PR before exposure
  (review round 1: a passthrough schema and a raw ack settle nothing):
  - exactly one of `messageId` / `callId` is required — what happens on
    neither or both is an error, specified;
  - the mapping of each selector onto the upstream assistant reply is
    source-confirmed (and whether the command is row-targeting / CAS-bound
    at all — do not assume rewind's discipline transfers);
  - the supported feedback VALUES are enumerated, including whether
    feedback can be CLEARED (retracting a rating) — if the source shows
    clear is unsupported, the contract states the rejection behavior
    instead of pretending the value exists (round 2);
  - rejected acks surface to the caller verbatim (`result` disposition),
    never swallowed into a boolean success.
- Capability-advertised in initialize `_meta.zcode` (the
  `_meta.zcode.rewind` floor pattern); the advertisement is VOIDED only by
  an explicit upstream unsupported-method/-command verdict (review round
  1: a stale target, an invalid value or a transient failure does NOT
  mean the command is unsupported), and the verdict is pinned PER BACKEND
  GENERATION (round 2: a verdict from one backend must not suppress
  feedback for a respawned or upgraded one — the `toolDenylistRejected`
  house pattern; a late response from the old backend cannot disable the
  new one). Already-initialized clients are NOT retroactively notified —
  a voided capability reaches them at their next handshake; the handler
  still errors honestly in the meantime.

### Slice 2 — queue management: `session/queue` (read) + ops

- Read face: the pending-input rows must come from an AUTHORITATIVE queue
  read, not a convenient one. `rowsRange`'s latest-200 window (what
  `handlers/rewind.ts` uses) is NOT proof of a complete, ordered queue —
  if pending items can fall outside that window (or if auto-drain state
  lives elsewhere), the implementation uses a dedicated snapshot read or
  coherent pagination. Source-confirm which; then test that a pending
  item OUTSIDE the first page remains visible and addressable.
- Write face: one extension method per op
  (`session/queue_edit`, `_reorder`, `_delete`, `_drain_now`,
  `_auto_drain`) mapping onto the v4 commands, following the house
  pattern of distinct methods (setModel / setMode / compact / goal).
- CAS is established PER COMMAND, not assumed uniform (review round 1),
  and a fresh CAS pair alone is NOT enough (round 2, high): a row ID
  proves identity, not that the item is unchanged — if client A edits
  between client B's view and B's bridge-side read, B's fresh pair
  carries A's new revision and B silently overwrites A's edit. Every
  row-targeting mutation therefore carries the version the CLIENT
  actually observed from its queue read, validated on the FIRST attempt
  and on every retry (a retry re-observes, never reuses a stale pair).
  `setAutoDrain` is a queue SETTING with no row target — send it without
  a CAS pair unless the source says otherwise. `sendQueuedNow`'s target
  semantics (one item vs the whole queue) are source-confirmed before
  exposure. Tests: an edit landing before the bridge's first read, one
  between its read and write, deleting a reorder anchor, concurrent
  edits to the same item.
- A drain that starts a turn is CORRELATED to its own start event
  (review round 1, high), with SHIP/NO-SHIP criteria (round 2): an ID on
  the request and ack is NOT sufficient unless the start event shares a
  stable correlation key — and a fork/drain needs a way to capture that
  event BEFORE the child listener exists. Both are confirmed
  end-to-end from source before the affected feature is advertised;
  pending claims and buffers have defined RELEASE paths on rejection,
  no-turn acceptance, timeout and disconnect (a start that never
  matches must not leave stale claim state on a long-lived bridge).
  The claim binds to the command (id/ack correlation from the source),
  buffers if the child/start event arrives before the ack is known, and
  covers: child start BEFORE the ack, an unrelated same-session start,
  and an accepted command that starts no turn.
- martty is the natural first consumer (it already renders steering
  queues); the App-side spec lives in zcode-acp-app's docs per AGENTS.md —
  the bridge PR links, not owns, those requirements.

### Slice 3 — `session/fork` → `forkAssistant` migration

This is the GATED slice — three review findings, all high:

1. **Compatibility is behavioral, not nominal** (review round 1): the v3
   handler today accepts `checkpointId`, an explicit `target`, or an
   omitted target (`latestCheckpoint`), returns `forkedSessionId` with a
   session snapshot, and registers the child as loaded with MCP/replay
   state. The migration spec must map ALL of those targets onto v4 and
   preserve the response shape and the child-registration side effects;
   if a target cannot be mapped exactly, the slice keeps the v3 path for
   it (or ships as an explicit breaking change — decided in the PR, not
   silently).
2. **Fallback only on an explicit unsupported verdict, and NEVER for a
   restricted session** (review rounds 1–2): a v4 attempt that answers
   unsupported-method/-command may fall back to v3; a timeout or an
   ambiguous result MUST NOT — two forks could exist. But the v3 fork
   path is the one documented to DROP the denylist (#340 residual), and
   items 1 above can still route a restricted session to v3 (an
   unmappable target or an explicit unsupported reply) — so inherited
   policy is a PRECONDITION for EVERY fork path, v4 and v3 alike: when
   the parent session has a non-empty denylist and the selected path
   cannot prove it installs the policy before the child can execute,
   the fork is REJECTED, not fallen back (round 2, security). Tests for
   both fallback triggers assert that no legacy fork request is sent.
3. **toolDenylist blocks the migration when it applies** (review round
   1, security): the known v3 gap is that a fork does not inherit the
   session's denylist (#340 residual) and the bridge only WARNS. A
   warning does not preserve a configured restriction — and if the v4
   fork can START EXECUTING before any policy is installed, the child's
   first turns run unrestricted. The slice is therefore BLOCKED for
   sessions with a non-empty denylist unless the source pass proves the
   v4 fork installs inherited policy before the child can execute.
   Verification asserts the denied tool is unavailable from the CHILD'S
   FIRST TURN — not that a warning was emitted.

The claim treatment reuses `handlers/rewind.ts`'s listener mechanism for
backend-owned child turns — WITH the same correlation fix as Slice 2's
drain (review round 1: a session-scoped claim can be stolen by an
unrelated start, and a fork's child event may arrive before the child's
id is known and its listener installed).

## Constraints

- All v4/command frames follow the wire discipline: bare
  `{id, method, params}` (no `jsonrpc` field — the backend rejects it),
  single one-shot `request()` with a bounded timeout (the rewind
  precedent: 60s for commands with a preempt stop barrier).
- Client UX (martty queue panel, App fork picker) is out of scope here;
  each slice ships with its `_meta` advertisement so clients can gate.
- Test fixtures keep the three failure surfaces SEPARATE (review round
  1): RPC error vs command ack status/reason vs result disposition (the
  rewind precedent: `stale` is a status, `proto.staleRevision` a reason
  code, `blocked` a disposition inside an accepted ack). Where CAS
  applies, fixtures include epoch drift and a SECOND stale reply proving
  the retry stops.

## Verification

- Unit tests with the mock backend per slice: ack/disposition handling
  (accepted / blocked / staleRevision — as distinct surfaces), CAS pair
  construction per command + the client-observed-version precondition
  (edit before first read; edit between read and write), capability
  advertisement AND its non-voiding on ordinary rejections (stale
  target → next valid request still accepted) plus per-generation
  voiding (verdict from backend A does not suppress backend B after a
  respawn; late A-response cannot disable B), fork target mapping +
  child-start-before-ack + denylist rejection on BOTH paths (v4
  unproven inheritance and v3 fallback — no legacy request sent),
  drain correlation (unrelated same-session start does not steal the
  claim; accepted command that starts no turn; claim/buffer release on
  timeout and disconnect), feedback clear per the advertised contract
  (supported → works; unsupported → contract rejection without
  disabling the capability).
- One live pass against the current desktop bundle per slice (feedback
  on a finished turn incl. clearing it; queue edit under a running turn;
  fork from a mid-conversation row).

## Alternatives considered

- **Wait for ACP-native spec methods** — no such methods exist; the
  steering/rewind precedents show `_meta`-advertised extensions are the
  established path.
- **Client-side-only queue editing** (client remembers its own queued
  items) — rejected: the backend owns the queue and other clients' edits;
  CAS on the v4 inbox is the only consistent model.
- **Bundle all three slices in one PR** — rejected: three independently
  revertible units, three different client consumers.
- **Migrate fork opportunistically and warn on denylist** — rejected as
  unsafe (Slice 3, item 3): policy must precede the child's first
  execution, or the migration does not ship for that session class.
