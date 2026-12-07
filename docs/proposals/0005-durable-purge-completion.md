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

1. **Enqueue** — when a project purge degrades (incubation failed, relay
   errored, or the bridge died mid-purge), the hub appends to
   `~/.zcode/v2/acp-purge-queue.json` (temp + rename + merge-at-write;
   torn writes must never drop sibling entries — and review round 1 is
   right that atomic rename alone does NOT make read-merge-write atomic:
   ALL queue mutations serialize on the same lock-protected settings-file
   mechanism the quota store uses; a claim whose write does not persist is
   NOT granted, fail closed). Entry granularity is PER SESSION
   (`workspacePath, sid, requestedAt, attempts, nextEligibleAt,
   lastError?`) — a blocked SID must never consume its siblings' retry
   budget, and a re-request of an older entry must not inherit a
   near-expired TTL.
2. **Drain OUTSIDE the registration path** — `/api/register` is the
   bridge's 10-second heartbeat and can trigger hub self-upgrade; the
   drain runs detached from the register response with bounded
   concurrency. Later heartbeats (or a timer) pick up due work, so a busy
   session that never goes idle still gets its attempts; a bridge that
   disappears mid-drain leaves the remaining work pending for the next
   one.
3. **Machine-readable dispositions, carried end to end** (review round 1:
   today's relay collapses outcomes to `{purged, reason}` or `null`, which
   cannot distinguish retryable from terminal):
   - `completed` — upstream confirmed; remove the entry;
   - `blocked` — busy/in-use guard; retryable with backoff
     (`nextEligibleAt`), never hammered;
   - `unavailable` — bridge/relay failure; retryable with backoff;
   - `unconfirmed` — the outcome is UNKNOWN (timeout or lost response
     after a possible execute); NEVER blind-retried: reconcile first
     (below), then either complete or retry;
   - `terminal` — upstream refused permanently (not-found after
     reconciliation, policy refusal); retire the entry and report.
   The relay response surface gains these dispositions instead of the
   current collapse.
4. **Workspace binding is enforced by the EXECUTING bridge** (review
   round 1, high): the queued intent carries the workspace it was
   authorized for; the bridge recomputes the task's CURRENT workspace
   attribution and refuses to tombstone or run `deletionPreview` when it
   differs from the recorded one — the upstream identity check alone can
   pass for a workspace the intent was never authorized against. Test: a
   task whose workspace attribution changed while queued.
5. **Reopen mutex** (review round 1, high): an old queued intent must not
   permanently delete a session the user reopened. The drain re-reads the
   tombstone state it can see (via the bridge's tasks index): a session
   whose tombstone was REVIVED (deleted=0, archived=0) has its queued
   intent CANCELLED, not executed — a deletion intent does not survive the
   user re-opening the conversation. The upstream revision guard covers
   preview→execute only, not the time spent queued.
6. **Arming semantics, narrowed honestly** (review round 1, high): the
   intent records the arming verdict AT ENQUEUE; at drain, the EXECUTING
   bridge re-checks `hardDeleteArmed()` — a `403` from the bridge is a
   TERMINAL disposition (retire, report), not a retry. KNOWN LIMIT,
   documented rather than solved in v1: a disable→re-enable cycle while no
   bridge was online is undetectable from a drain-time boolean, and env
   arming is process-local (hub and bridge can disagree) — so the
   guarantee is "purge executes only if the executing bridge is armed
   NOW", never "the enqueuer's authorization is durable". A durable
   revocation epoch is a v2 idea (Alternatives).
7. **Claims and reconciliation** (review round 1, high): the SAME
   claim mechanism guards immediate and queued executions — a
   lock-acquired claim with an ownership token, updated under the store
   lock; simultaneous heartbeats and an overlapping live request
   serialize on it. A crash AFTER execute but BEFORE recording success
   leaves the outcome unknown → the next drain runs `deletionPreview`
   first: bytes already gone ⇒ the upstream face reports nothing to
   delete ⇒ record `completed`. Recovery is reconciliation, not
   exactly-once relay.
8. **Bounded policy at the 200-session cap** (review round 1): the
   project endpoint reports `skipped` both for relay failures AND for IDs
   above its request cap. Only FAILURE-skips are enqueueable; cap-skips
   are reported as-is (queueing them would bypass the bound the cap
   exists to enforce). The response reports exactly which IDs were
   durably queued (`queued: n` + ids) vs which still need caller action.
9. **Observability**: every disposition transition through
   `warn()`/diary; enqueue reports only AFTER the store write commits.

## Verification

- Unit tests (store factored to run without a live second process):
  merge-at-write + lock serialization (two writers, one claim granted),
  per-session retry budgets (blocked SID does not starve siblings),
  dispositions (completed/blocked/unavailable/terminal), unconfirmed →
  reconcile path, reopen-mutex cancellation, attribution-binding refusal,
  cap-skip vs failure-skip split, TTL retirement.
- Live verification FORCES the residue case: incubation disabled/failed
  for the target workspace (otherwise the queue is never exercised — the
  endpoint would just spawn a bridge), purge requested, queue entry
  observed; then a bridge is brought up and the drain completes with
  `completed` and the entry retires.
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
