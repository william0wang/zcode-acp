# Proposal 0005 — Durable purge completion for workspaces whose bridge is offline

Status: proposed (awaiting open code review — implementation deliberately not
started) · Date: 2026-12-07 · Revised: 2026-12-07 from OCR review round 1
(15 findings incorporated) · Affects: `src/remote/hub-server.ts`,
`src/remote/session-delete-endpoint.ts`, one new shared store

**Scope correction first.** The physical-deletion upgrade this proposal was
expected to cover (#371's "hub delete endpoints → REAL deletion") is
ALREADY SHIPPED: #376 (`ccc2eaa`, review fixes `0f7f65c`) landed the opt-in
purge through the upstream 3.18+ v4 face — the bridge's loopback
`POST /sessions/{sid}/delete` accepts `{"purge": true}` (machine-armed via
`delete.purge` in the user config or `ZCODE_ACP_DELETE_PURGE=1`) and
destroys the bytes via `v4/storage/sessionData/deletionPreview` →
`deletionExecute` with the sha256 revision guard, busy/in-use blocking and
retained-artifact allowlist (`src/remote/session-delete-endpoint.ts`; the
tombstone is written FIRST so a failed purge degrades to the plain soft
delete). The hub's `POST /api/projects/delete` relays per-session purges to
serve bridges. The #376 review pass also added `probeGone` to
`reviveTombstonesOnActivity` (`src/tasks-index.ts:614`): before a mass
revival, backend-gone candidates are probed and RETIRED (`archived=1` is
now the retired marker) instead of resurrecting rows whose bytes are gone.
What follows is the remaining residue only — reviewed as such, it is a
"worth it?" decision, not a correctness gap.

## Problem: purge coverage stops at the ONLINE bridge boundary — and the hub already bridges part of it

Two facts from review round 1 that sharpen the problem:

- The project-purge endpoint does NOT give up when no suitable serve
  bridge exists: it already tries `joinIncubation(workspacePath, "serve")`
  to spawn one. "Offline at request time" alone therefore leaves NO
  residue — residue is what remains when incubation AND relay BOTH fail
  (spawn failure, relay error, the bridge dying mid-purge).
- The single-session route is keyed by an in-memory instance ID: once the
  bridge has exited, the hub answers `404 unknown instance` before even
  reading the body. A single-session purge against an idle-exited
  workspace has no relay target and no queue today.

The residue inverts the retention intent: the sessions most worth purging
are exactly the ones in workspaces inactive long enough for their bridge
to be gone. Tombstones hide them on every surface, but the bytes persist
indefinitely, and nothing ever retries.

## Proposed change (v1 scope: the PROJECT purge path only)

A hub-owned durable purge queue, drained when a bridge for the workspace
NEXT EXISTS — the same pattern as `acp-quota-resumes.json`. Single-session
enqueue is explicitly OUT of v1: it would need a trusted
SID→workspace lookup on a bridge-less hub, which is its own design
(recorded under Alternatives).

1. **Intent-first (write-ahead), not enqueue-on-failure** (round 2,
   high): recording the intent only after relay failure leaves a crash
   window — a hub exit (or self-upgrade) AFTER applying tombstones but
   BEFORE recording a relay result loses the request forever. The
   sequence is: record each accepted intent FIRST → apply tombstones →
   relay → record the disposition. Recovery walks recorded intents whose
   tombstone was never applied and completes or cancels them by the
   disposition rules below — an intent whose tombstone never committed
   is a defined case, not garbage.
2. **Explicit bridge capability gate** (round 2, high): a legacy bridge
   (the shipped #376 handler) understands `purge:true` but would ignore
   queued-intent fields (workspace binding, generation, claim id) —
   discovering that from its response is too late for a destructive
   request. The drain dispatches only to bridges advertising the
   queued-purge capability (a new loopback route or a field the legacy
   handler rejects — decided in the PR); an incapable bridge leaves the
   intent pending, and a mixed-version hub/bridge pair is tested.
3. **Durable store with lock-serialized mutation** (round 1 + 2):
   `~/.zcode/v2/acp-purge-queue.json` (temp + rename + merge-at-write;
   torn writes must never drop sibling entries). Atomic rename does NOT
   make read-merge-write atomic across writers: ALL queue mutations
   (intent insert, claim, disposition, expiry) serialize on the same
   lock-protected settings-file mechanism the quota store uses; a claim
   whose write does not persist is NOT granted, fail closed. Enqueue
   reports only AFTER the store write commits.
4. **Per-session entries with merge-on-re-request** (round 1 + 2):
   granularity is per `(workspace, sid)` — `requestedAt, attempts,
   nextEligibleAt, lastError?, generation` — a blocked SID must never
   consume its siblings' retry budget. A RE-REQUEST MERGES: it renews
   the TTL but never resets execution state — an `unconfirmed` attempt
   stays unconfirmed (no fresh-work restart), and it never silently
   replaces an active claim; it waits for the outstanding attempt to
   settle or supersedes only after reconciliation.
5. **Machine-readable dispositions, carried end to end** (round 1 +
   round 2's `incomplete`):
   - `completed` — upstream confirmed; remove the entry;
   - `incomplete` — upstream ADMITTED the execute but some files remain
     and upstream retains a retry receipt: retry RECEIPT-AWARE per the
     upstream semantics, distinct from a transport failure — retiring
     it would defeat durable completion;
   - `blocked` — busy/in-use guard; retryable with backoff
     (`nextEligibleAt`), never hammered;
   - `unavailable` — pre-dispatch transport failure (relay errored
     BEFORE the request could be admitted); retryable with backoff;
   - `unconfirmed` — the outcome is UNKNOWN (timeout or lost/malformed
     reply AFTER a possible dispatch); NEVER blind-retried: reconcile
     first (item 8), then either complete or retry;
   - `terminal` — upstream refused permanently (not-found after
     reconciliation, policy refusal); retire the entry and report.
   ADMISSION is by disposition, not by "was the relay a failure-skip"
   (round 2): a successful relay can return `blocked` (queued for
   backoff), a transport failure after dispatch is `unconfirmed` (never
   ordinary retry). The relay response surface carries these
   dispositions instead of the current `{purged, reason}` collapse.
6. **Drain OUTSIDE the registration path, hub-wide** (round 1 + 2):
   `/api/register` is the bridge's 10-second heartbeat and can trigger
   hub self-upgrade; the drain runs detached with a HUB-WIDE
   concurrency limit and COALESCED triggers (heartbeat + timer share
   one scheduler — a per-drain worker pool would let each registering
   bridge or overlapping tick start a new pool). A bridge that
   disappears mid-drain leaves the remaining work pending for the next
   one.
7. **Workspace binding, fail closed** (round 1 + 2, security): the
   queued intent carries the workspace it was authorized for; the
   EXECUTING bridge recomputes the task's CURRENT workspace attribution
   and refuses to tombstone or run `deletionPreview` when it differs —
   the upstream identity check alone can pass for a workspace the
   intent was never authorized against. Missing or UNREADABLE
   attribution fails closed for a destructive attempt (today the
   handler falls back to the bridge cwd and re-reads attribution after
   tombstoning — that window would let the later lookup pick a
   different workspace). Preview and execute use the EXACT workspace
   identity validated up front. Tests: attribution changed while
   queued; unreadable index; move between validation and execution.
8. **Deletion-generation binding, not a state check** (round 2, high):
   a reopen can commit AFTER the drain's read and BEFORE the execute —
   a point-in-time tombstone check is not a mutex. Each intent carries
   the deletion generation it was created against; `reviveTombstonesOnActivity`
   bumps that session's generation on revival, and the executing bridge
   REJECTS an intent whose generation is stale. The execute decision is
   serialized against reopen/revival (same lock), so an old intent can
   never delete a reopened conversation. Tests: reopen between read and
   execute; reopen + re-delete before the read.
9. **Claims with fencing** (round 1 + 2, high): the SAME claim
   mechanism guards immediate and queued executions — a lock-acquired
   claim with an ownership token. A token alone stops a stale worker's
   QUEUE WRITES but not its bridge-side EXECUTE: a hub that died
   mid-relay leaves the old bridge still running while a replacement
   sees an intact preview and tries again — a double execution.
   Reclaim therefore happens only once the previous execute is KNOWN to
   have settled (disposition recorded or the operation identity proven
   settled), plus a durable operation identity the bridge can check.
   Tests: hub restart while the old bridge is still executing;
   simultaneous heartbeats; overlapping live request.
10. **Completion evidence and reconciliation** (round 2, high): the
    normal success path removes the tasks row BEFORE the hub records
    success, so a later check may find nothing to validate — and
    upstream `not-found` can mean soft-deleted, not byte removal.
    Reconciliation is READ-ONLY against the original intent identity
    and requires POSITIVE evidence (a completion receipt from the
    upstream face, or a preview that positively reports nothing to
    delete for the recorded identity); it never re-creates a tombstone
    and never re-executes when current authorization cannot be verified.
11. **Bounded policy at the 200-session cap, with a caller path** (round
    1 + 2): only FAILURE-skips are enqueueable; cap-skips are reported
    as-is (queueing them would bypass the bound). Reissuing the same
    project request selects from the same all-task list — if the first
    200 stay blocked/queued, overflow starves — so the response gains
    bounded continuation (explicit ID selection or a next-page handle).
    The response reports exactly which IDs were durably queued
    (`queued: n` + ids) vs which still need caller action, in BOTH the
    bridge-present and no-bridge cases.
12. **Arming semantics, narrowed honestly** (round 1 + 2): the intent
    records the arming verdict AT ENQUEUE; at drain, the EXECUTING
    bridge re-checks `hardDeleteArmed()` — a `403` from the bridge is a
    TERMINAL disposition (retire, report), not a retry. KNOWN LIMIT,
    documented rather than solved in v1: a disable→re-enable cycle
    while no bridge was online is undetectable from a drain-time
    boolean, and env arming is process-local (hub and bridge can
    disagree) — so the guarantee is "purge executes only if the
    executing bridge is armed NOW", never "the enqueuer's
    authorization is durable". A durable revocation epoch is a v2 idea
    (Alternatives).
13. **Observability**: every disposition transition through
    `warn()`/diary.

## Verification

- Unit tests (store factored to run without a live second process):
  merge-at-write + lock serialization (two writers, one claim granted),
  per-session retry budgets (blocked SID does not starve siblings),
  re-request merge (unconfirmed stays unconfirmed, active claim
  preserved), dispositions incl. `incomplete` receipt-aware retry and
  lost-reply `unconfirmed`, write-ahead recovery (intent recorded,
  tombstone unapplied), reopen-generation rejection (both
  interleavings: reopen after read before execute; reopen + re-delete
  before read), attribution fail-closed (unreadable index, move between
  validation and execution), fencing (hub restart while the old bridge
  executes; stale claim writes rejected), capability gate vs legacy
  bridge (mixed-version pair: intent stays pending, no destructive
  request sent), completion evidence (row already gone → positive
  receipt required, no tombstone re-creation), cap-skip vs failure-skip
  split + continuation, hub-wide concurrency under many heartbeats,
  TTL retirement.
- Live verification FORCES the residue case: incubation disabled/failed
  for the target workspace (otherwise the queue is never exercised — the
  endpoint would just spawn a bridge), purge requested, queue entry
  observed; then a capable bridge is brought up and the drain completes
  with `completed` and the entry retires.
- Destructive-path tests run against a THROWAWAY workspace only.

## Alternatives considered

- **The hub purges directly via the upstream face** — rejected: the
  workspace context and tasks index belong to the bridge, and ADR-0031's
  revision says the bridge (not the hub) owns delete minting.
- **Spawn a bridge just to purge** — that IS `joinIncubation` today; the
  queue is the fallback for when it fails, not a replacement.
- **Single-session enqueue with a hub-side SID→workspace lookup** —
  deferred to v2: needs a trusted mapping the hub does not verifiably
  hold for offline bridges.
- **Durable revocation epoch for arming** — v2 idea; v1 states the
  narrowed guarantee (item 6) instead of pretending a boolean is durable.
- **Do nothing, document the limit** — viable (tombstones hide
  everything; the bytes are only disk space), which is why this is
  priority C: a retention-completeness improvement, not a bug fix.
