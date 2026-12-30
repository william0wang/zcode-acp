# Protocol Backlog

Backend RPC methods and event types exposed by the ZCode CLI (`zcode app-server`)
that are **not yet wired into the bridge**, tracked for potential future support.

Last audited against **app-server 0.16.5 bundled in ZCode desktop 3.12.3**
(2026-09-18; the CLI still self-reports "0.16.5" across desktop versions —
the app version, not the CLI string, dates a bundle). Method names were
extracted from the `zcode.cjs` method-name enum (`session/create` → 65
entries) and the v4 enum; event types from the zod event-envelope union.

**Source of truth (2026-09-21)**: ZCode open-sourced — local checkout at
`~/Develop/NoBackup/ZCode` (remote `github.com/zai-org/ZCode`; desktop 3.14.0 =
app-server `apps/zcode-cli` 0.16.9, the exact binary the bridge runs). The
protocol enum and zod schemas live unminified at
`packages/shared/src/zcode-protocol/index.ts`; the protocol server dispatch at
`apps/zcode-cli/packages/bootstrap/src/zcode-protocol/` (server.ts,
server-operations.ts); the agent runtime at `apps/zcode-cli/packages/core/`
(`packages/zcode-server-cli` is only a thin CLI shell). Prefer reading source
over the bundle-extraction method in "Verification method" (kept for released
versions newer than the checkout — pull the checkout before auditing a new
version). Full audit detail with `file:line` evidence:
`.zcode/scratch/alignment-protocol.md` (protocol surface) and
`.zcode/scratch/alignment-hacks.md` (Gotchas verification).

**3.14.3 audit (2026-09-24, commit `328c1a0` — no bridge impact)**: the single
upstream release commit is entirely the dynamic-workflow subsystem (runtime
concurrency adjustment, modify/restart reuse, large-run status rendering,
script-submit token cost) plus bot delivery (`botDeliveryTarget` on
`session/send` and `automation/create` — both OPTIONAL fields the bridge
never sends — and the bots providers: feishu/telegram/weixin/webhook).
app-server stays `0.16.9`; `server-operations.ts` touches only the
botDeliveryTarget passthrough (stop's `activeAbortController` and compact's
`state.updated` swallow unchanged); provider bootstrap / runtime headers /
setModel / goal / fork untouched. `bundled-skills.ts` is the DWF skill pack's
own distribution channel (explicitly not in the settings page or `$` panel)
— no overlap with the bridge's filesystem skill discovery.

**3.15.1 sync (2026-10-12, commit `aac47556` — checkout synced, targeted audit,
alignment items 1/2/4 DONE 2026-10-12; 3 is enum-only, 5 needs nothing by design)**: single upstream release commit (11,736 files).
app-server still self-reports `0.16.9`; the desktop app on this machine is at
3.14.5 and its bundle contains NONE of the 3.15.1 protocol surface except the
`highspeed` account-mode schema strings — no live breakage today. Verified
unchanged (zero diff): provider bootstrap (`provider-runtime-env.ts`,
`runtime-paths.ts`, `zcode-builtin-provider-config-source.ts`,
`registry-service.ts`), `model-catalog-port.ts`, `session-mode-port.ts`,
`workflow-model-failure-policy.ts`; `server-operations.ts` moved 107 lines but
its hunks touch MCP plugin UI, `session/read` `contentProfile`, and the DWF
gate — the stop/compact/setModel/send-busy turn loop has no hunk. The
runtime-headers request reason enum is still `["model-request"]` (the new
`request-security-edition/verification-policy.ts` is an all-stub placeholder).
New in 3.15.1, bridge-relevant:

1. **Guarded permission mode** (UI: "Autonomous mode / 自主模式") — runs like
   yolo but pauses ONCE for AST-recognized dangerous shell commands
   (`docs/dangerous-command-approval-v1-plan.md`, matcher → PermissionService
   → broker; sub-agent yolo derivations tighten to guarded). Ships with
   `permission_full_access` persisted receipts (yolo escalation covering
   queued items) and `approvalMode:"user-once"` on `permission_requested`.
   **ALIGNED (2026-10-12)**: `guarded` added to the bridge's mode vocabulary
   (`availableModes`, `CONFIG_META`, `SESSION_MODES`, `/mode` hint);
   `auto` dropped from the advertised dropdowns (internal-only upstream, still
   wire-valid and accepted by user config). Pre-3.15 resilience: a backend
   whose mode enum rejects `guarded` gets `session/create` retried once
   WITHOUT the mode key (the dropdown leads the rollout, config
   `ZCODE_ACP_MODE=guarded` cannot brick session/new); interactive `setMode`
   failures surface the backend's own enum error. `approvalMode` on
   permission requests is an optional passthrough field — no handler change.
2. **Dynamic-workflow mode (onDemand)** — optional param on `session/create`,
   `session/resume` (key: `dynamicWorkflowMode`) and on
   `workspace/updateDynamicWorkflowPolicy` (key: `mode` — the surfaces spell
   it DIFFERENTLY); absent mode = act on the boolean (alwaysOn) for old hosts.
   Pairs with the bridge's workflow-gate local override, which already models
   `onDemand`. **ALIGNED (2026-10-12, push key FIXED same day)**: an
   `onDemand` verdict now carries the mode on BOTH channels — the policy push
   attaches it under its own `mode` key (`alwaysOn` is the boolean's implied
   default upstream and stays implicit), and create/resume attach
   `dynamicWorkflowMode` once the generation's mode-carrying push was
   ACCEPTED (`server.workflowModeOnWire`; 0.16.9 and 3.15.1 both self-report
   0.16.9, so the probe outcome is the only discriminator). The first cut
   shipped the push as `dynamicWorkflowMode` — this audit note itself had
   mis-transcribed the key, the strict schema silently bounced it into the
   boolean-only compat retry (onDemand never reached the backend; mock tests
   cannot catch a wire-key mismatch — always re-read the zod schema, not the
   audit summary). An unrecognized-key rejection retries the push
   boolean-only (upstream-host compat, launch.md DWG-02). A mode-shape change
   (alwaysOn ↔ onDemand flip) re-arms the once-per-generation push guard.
3. **`highspeed` provider account-access mode** (加速卡) — enum extension only;
   the builtin table carries no modes, coding-plan snapshots unaffected.
4. **Session event-store retention** — sealed-turn eviction in the in-memory
   event store (memory-leak fix; `session-mapper.ts` now tolerates
   `messageCount` in place of `messages`). **AUDITED (2026-10-12, no bridge
   action)**: eviction runs at APPEND time (`in-memory-session-event-store.ts`
   — transient buckets by turnId are dropped one turn AFTER seal, when the
   next `TurnStarted` arrives), so the live `session/event` stream has already
   delivered everything the bridge consumes before anything is evicted; the
   slimming (`model_request` payload `messages` → `messageCount`) touches a
   payload the bridge never reads. The bridge uses neither `session/events`
   nor `session/subscribe {afterSeq}` (the two surfaces where eviction would
   create gaps), and replay reads `session/messages` from the persistent
   store, not the in-memory one — the hydration-watermark guards are
   unaffected. Revisit only if the bridge adopts pull-mode event history
   (the `session/events` candidate above).
5. **Host-capability methods** — `mcp/ui*` family (plugin UI), `workflows/save`
   - `workflows/forRun`, `topic/resource/*` (bot remote history),
     `bot/channel/reply`, `subagents/readRuntimeConfig` (only armed when the
     host reports `subagentRuntimeConfigEnabled` in requestRuntimePreferences —
     the bridge doesn't). All land in the unhandled-request path by design.
     v3 payloads gained only OPTIONAL fields (`turn.started.executionStartedAt`,
     permission `approvalMode`, `session/read` `contentProfile`).

**3.16.1 sync (2026-10-19, commit `0a1fc56d` — checkout synced, protocol
surface audited, no bridge action)**: first CLI bump since 3.14 — app-server
`0.16.9` → `0.17.0` (source root 3.15.1 → 3.16.1; 4,502 files, mostly desktop
E2E/UI). The desktop on this machine is 3.15.3 (still bundles the 0.16.9-era
`zcode.cjs`) — nothing changes for a running bridge today; this note covers the
next desktop update. Protocol drift is small and additive except ONE param
removal: `session/list` dropped `includeArchived` and now filters `deleted`
rows itself (plus parent-chain ownership proofs for explicit `sessionIds`
queries — `listSessions` rewrite). The bridge never sends `includeArchived`
and applies its own tasks-index tombstone filter, so both are no-ops here.
Additive surface: `additionalDirectories` (optional) on `session/create` +
`session/resume`; `toolSearchMode` (default `"off"`) + `additionalDirectories`
on the `session/requestRuntimePreferences` RESULT schema — the bridge's
three-field auto-reply (`src/backend/client.ts`) still validates: the schema
stays `.strict()`, every sent key is known, new fields carry defaults; new
`provider/refreshRegistry` method (worker rebuilds its in-process registry
from the Environment's config store — a host-side companion to
`provider/updateAccountConfig`, which is unchanged); MCP server `alwaysLoad`;
runtime capability `historyFirst`. Verified zero-diff on every Gotchas-cited
behavior file: the provider bootstrap quartet (`provider-runtime-env.ts`,
`runtime-paths.ts`, `zcode-builtin-provider-config-source.ts`,
`registry-service.ts`), `model-catalog-port.ts` (the `values.at(-1)`
default-level rule), `session-mode-port.ts`, `execution-state.ts`, the
setModel/resume schemas, and the runtime-headers path. `server-operations.ts`
moved 238 lines but no hunk touches the stop/compact/send-busy turn loop
(`sendPrompt`'s `activeAbortController`, compact's `state.updated` swallow,
the `-32010` window) — hunks are listSessions, createWithProjection,
activateSessionForResume, background-turn allowlist, runtime-prefs resolution.
`session-flow.ts` (+31/−9) is Highspeed selection queueing (queue items keep
only the ordinary selection; execution bundles stay in-memory) — internal v4
queue mechanics, the v4 stop path is untouched. Model-selection persistence
semantics unchanged (`ensureSessionPersisted` / `restorePersistedModelSelection`;
`turn-model.ts` adds Highspeed/off-peak capture, not persistence).
**3.16.2 follow-up sync (2026-10-20, commit `3c5b2276` — re-audited, no
bridge action)**: 263 files, web/desktop tests + architecture snapshots
dominate. Protocol schema ZERO diff; the only Gotchas-file change is 10
lines in `server-operations.ts` generalizing the listSessions parent-chain
ownership check from `subagent_child` to the auxiliary-session-kind set
(`isAuxiliarySessionKind` / `isReadonlyAgentSessionKind`) — same family as
the 3.16.1 listSessions rewrite, still irrelevant to the bridge (it never
sends `sessionIds` explicit queries). CLI stays `0.17.0`.
Postscript (2026-10-20): the machine's desktop moved 3.14.5 → 3.15.3 without a
per-version audit (no source-sync commits exist for 3.15.2/3.15.3 — the
sync bot snapshots, so their changes are folded into the 3.16.1 cumulative
diff already audited above). Bundle dated the 3.15.3 install by marker
strings: every 3.16-era protocol token (`toolSearchMode`, `refreshRegistry`,
`additionalDirectories`, `alwaysLoad`, `historyFirst`) is ABSENT from its
`zcode.cjs` while the 3.15-era tokens (`guarded` mode, `dynamicWorkflowMode`)
and the pre-3.16 `includeArchived` are present — the running backend's
protocol surface is exactly the 3.15.1-audited one, and the bridge has been
running it without incident.
Postscript (2026-10-26): the desktop is now 3.16.3 and its `zcode.cjs`
self-reports CLI `0.17.0` — the checkout's CLI, so the 3.16.1/3.16.2 audits
above now describe the RUNNING backend (the 3.16.2→3.16.3 desktop delta is
not in the public tree: `origin/main` is `3c5b2276`). Bundle re-proof done
for #340: all six `toolDenylist` sites in the binary match the source
verbatim — the create/resume/send zod objects, the send→prompt-turn
forwarding, `resolveSessionToolDenylist` (minified `Jhc`, wired as
`toolDisallowlist:Jhc(t,c)` in createRecord's runtimeConfig) and
`buildPromptTurnToolDisallowlist`. One 3.16.2 shared-contract change the
2026-10-20 entry did not call out, relevant to ADR-0029:
`dynamic-workflow-feature.ts` flipped the UI tier from "a server-offered
`disabled` makes the user's choice ineffective" to "the feature is GA, the
server only sets the DEFAULT, a valid user choice always wins" — which is
exactly the bridge's existing override-over-verdict rule (local
`workflow.mode` > remote verdict, unset = follow the verdict), so upstream
moved toward the bridge; nothing to change.

**3.17.1 audit (2026-11-02, commit `a60ba6a7` / source `73158b64` — one
bridge fix + the lifecycle alignment)**: the desktop moved 3.16.3 → 3.17.1 and its `zcode.cjs`
self-reports CLI `0.17.1` — the checkout's exact CLI (root `3.17.1`,
`apps/zcode-cli` `0.17.1`), so for the first time since 3.16.2 the public
tree IS the running backend with no unseen delta. Protocol schema diff
`packages/shared/src/zcode-protocol/index.ts` +160/−11, additive from the
bridge's seat: new `session/lifecycle/{changed,getState,ensureReady,stop,
restart}` family (runtime-instance lifecycle, `SessionLifecycleController`;
**alignment landed the same day** — the bridge consumes exactly getState +
changed: `ensureBackendResident` (handlers/session.ts) probes getState when a
backend-loaded stamp goes stale, `ready` refreshes the stamp and skips the
blind full-resume reload, "Session not found: <sid>" throws the evicted error
before any reload, everything else keeps the reload — whose resume carries
mcpServers #193 + toolDenylist #340, which is why `ensureReady` must NOT
replace it — and on a still-resident session that reload was always a config
no-op anyway (upstream `activateSessionRuntime` early-returns the existing
record without re-applying resume params); the standalone `changed`
NOTIFICATION (full snapshot payload,
not a session/event) is routed at `ZcodeBackend.onLifecycleChanged` into
`applyLifecycleSnapshot` (server.ts) as INVALIDATION only — any non-`ready`
transition (starting/stopping/unloaded/faulted) voids the stamps of ALL ACP
aliases of the backend session, so resident-pool evictions surface immediately
instead of at the 5-min TTL boundary, while `ready` deliberately never
re-stamps (instance-ready ≠ projection-applied upstream, and a foreign
activation — the v4 gateway's cold-resume behind renameSession, an automation
wake — rebuilds the runtime without the bridge's per-load config; blessing it
would let session/load skip its resume flight + settle and replay a possibly
mid-hydration prefix — the replay-race hole); the
availability verdict is pinned per generation (`server.backendLifecycleApi`,
reset on respawn — pre-0.17.1 builds answer -32601 once and never again);
`stop`/`restart` stay unused, the bridge's own close/reload semantics are
already correct). Other additive surface: `workspace/mcp/trust` +
`workspaceTrust` on mcp status snapshots
(the bridge injects servers explicitly on create/resume = trusted, no
impact), `automation/pause`, `turn.started` payload + `automationId`/
`offPeakTaskId`/`offPeakRunType` (bridge ignores unknown payload fields),
mcpServer schema + optional `scope`/`cwd` (passthrough unaffected),
`session/requestRuntimePreferences` + optional `workspace`/
`directorySessionId` (bridge sends neither), and a `-32032` provider-config
error family for the request-verification edition — NULL in the open tree
(`packages/shared/src/request-security-edition/verification-policy.ts`
returns false/null everywhere), so the bridge's runtime-headers answerer is
unchanged. Gotchas invariants re-verified at source: `activeAbortController`
at accept + `-32010 "A prompt is already running"` + `session_compacted`
reasons (server-operations.ts sendPrompt/compact), provider revision
`zcode-builtin:<rev>:<sha256(PATH)>` (zcode-builtin-provider-config-source.ts
`sourceKey` = sha256 of the resolved path; the +32-line diff there only adds
an in-process last-known-good cache for a deleted bundled dir), `Reasoning
level is required for <p>/<m>` (provider-registry-selection.ts:136),
`session-mapper.ts` ZERO diff (plan-mode fold + dynamic_workflow stripping
intact), v4 `command.ts` sendText payload union ZERO diff (the `_session/
steering` envelope is untouched; session-flow.ts only added GenUI input
normalization and dropped `inputPresentation` plumbing — neither is in the
bridge's payload). The ONE bridge action: `CronPauseSelf` joined the
always-registered automation tool set (`automationPort` stays unconditional,
server-operations.ts; core registers it whenever the port exists). Upstream
HIDES it from ordinary turns (`turn-tool-visibility.ts` — "非执行轮隐藏",
deliberately NOT in `AUTOMATION_MUTATION_TOOL_NAMES`) and its handler
hard-rejects without a port call when the turn carries no `automationId`
(cron.ts "only available while running a scheduled automation") — but it
stays in the ToolSearch directory, and upstream itself adds it to remote
workspaces' session denylist (`REMOTE_AUTOMATION_TOOL_NAMES`). The bridge's
enumerated `AUTOMATION_TOOL_DEFAULTS` therefore gained `CronPauseSelf`
(src/backend/resolve.ts) — a headless bridge session never carries a run's
`automationId`, so the tool can never do anything there.

**3.18.1 + 3.18.2 audit (2026-11-14, commits `c5904686`/`fec97590` — protocol
schema UNCHANGED both hops, no bridge change owed)**: the machine's desktop
auto-updated 3.18.0 → 3.18.2 (`zcode.cjs` sha256 `08726b5e…` — matches the
catalog-probe pin); the checkout had an un-audited 3.18.1 sync in between.
`packages/shared/src/zcode-protocol/index.ts` is byte-identical across BOTH
hops — zero wire drift; every Gotchas-cited behavior file verified 0-diff
(`server-operations.ts`, `prompt-turn.ts`, `execution-state.ts`,
`session-mode-port.ts`, `verification-policy.ts`, `session-mapper.ts`,
`permanent-deletion.ts`, and the provider env/registry quartet).
3.18.1 (`c5904686`, 111 files) is telemetry only: memory-diagnostics cadence
(`zcode-protocol/server.ts` — `collectMemoryDiagnostics({includeEventStats})`,
the 15s inspector pass skips the event-store scan), a resource-sampler
inspector hook, and +4 v4-gateway diagnostics counters. 3.18.2 (`fec97590`,
46 files) has exactly two bridge-relevant surfaces, both host-side:
(1) credential security (`systemCredentialCipher.ts` +178/−26): the
`enc:v2:os` path the bridge mirrors since 0.84.0 is byte-identical (seal/open
layout, fingerprint = hex(sha256(key)).slice(0,24) — now the
`keyFingerprint()` helper, service name, per-path account keying, the
`.keyring` file lock); the parity tests stand unchanged. New host-only
features: `shareKeyWithCopiedCredentials` (desktop data-root copy repair,
ZCT-2120723935487688704) and `enablePrivateFileKeyFallback` (Linux Desktop
Main only, default off): Secret Service unavailable + unbound directory →
the host publishes a 0600 `credential-secret` sibling file and future values
carry source `env` (`enc:v2:env:…`, key = digest of that file per
`resolveManagedSecret`, systemCredentialCipher.ts:141-150). The bridge's
reader declines `enc:v2:env` and does not read the sibling file — that
population (Linux desktop without a keyring) degrades gracefully on
Start-Plan credential reads; pre-3.18.2 those machines could not save logins
at all, so it is a NEW population, not a regression. Mirroring the
sibling-file read is an optional follow-up.
(2) Start-Plan identity split (`accountProviderConnectionResolver.ts` +117):
CN unlinked logins now get Start models without a BigModel link (Start
identity decoupled from the paid-plan family identity,
`isStartPlanFamilyCurrent`). `zcodejwttoken` and the runtime-headers
protocol are untouched — the bridge's `startPlanRequestAuthFor`/entitlement
ladder is unaffected; at most a model-list divergence on
CN-unlinked-Start machines (host lists Start models the bridge's snapshot
does not). The CLI still self-reports `0.17.1` (apps/zcode-cli/package.json).

**The bridge publishes the turn rate, live while a ZCode turn runs
(2026-12-11 — ADR-0037's amendment implemented; the clients stop dividing for
themselves) + a stopped turn's reply was replayed once more on the V2 face
(fixed)**: `tps` = `outputTokens` per second of `llmMs`, one decimal
(`src/turn-rate.ts`), now rides where the clocks ride — the idle V2
snapshot's `_meta.zcode.tps`, V1's END `turnState.tps`, the prompt answer's
`_meta.zcode.usage.tps`, on both faces, a relay engine included. While a
ZCode turn runs the turn loop republishes the turn's rate so far on the
RUNNING V2 snapshot every 5 s (the chain's finished turns by their reported
counts, the turn under way by its stream: text, reasoning and tool-argument
deltas at 0.85 tokens per CJK character and 0.25 per other UTF-16 unit —
`estimateOutputTokens`, fitted on 365 completed requests in the session
store, 1.2% aggregate error on GLM-5.4 and 1.7% on GLM-5.3-Flash). The live
figure is the final one's estimate, not a second quantity: nothing before
the chain's LLM clock has run 1 s, nothing while an ask is open, from a
held prompt or after a cancel, and the END transition drops it. V1 gets no
live notifications and a relay gets the final figure alone (an engine may
hand its thought over once, so its stream cannot be estimated). Tests:
`tests/turn-rate.test.ts`, `tests/event-translator.test.ts` ("live turn
rate"), `tests/v2-prompt.test.ts` ("v2 live turn rate"),
`tests/relay-state.test.ts`, `tests/relay-server.test.ts`.

The duplicate: "回合最后的消息还是会出现昨天修复的重复展示问题" — a turn the
user stopped, the next prompt already queued behind it, and the queued
turn's END showed the stopped turn's reply a second time (11:29 and 13:10
in `zcode-acp-2026-12-11.log`: `turn.completed (cancelled)` → 177 ms →
`adopted backend turn`). NOT #527 (one delta streamed twice during a
turn): `runEventTurn`'s early exits skip the completion diff, so a stopped
turn's messages stay after the differ's anchor unseen; the prompt pipeline
re-baselines on every entry, `runOrphanTurn` — where a queued prompt's turn
lands, the v4 `sendText` path having run no pipeline — did not, and its
completion diff read the stopped turn's window too. Now
`ProjectionDiffer.residue` (raised at every loop entry, lowered by a
completion diff that read the store) and `baselineResidue` (src/v2/orphan.ts)
read that window once, only while the flag stands, and mark seen everything
before the adopted turn's own first message. Regression tests:
`tests/v2-prompt.test.ts` ("v2 backend-owned turns" — the stopped turn's
reply once; the adopted turn's own unstreamed reply still replayed).

The stranding gap the same probes exposed (2026-12-11, fixed): after a
cancel the turn-end drain nudge always lost a race — the stop pair kills the
generation at once, but `isV4ForegroundActive` still reads running, so the
nudge was skipped with nothing ever re-evaluating the drain. The debug-log
runs settled WHY nothing re-evaluates: **upstream publishes no phase change
for a stop-terminated turn** — `control.phase` stays "running" after the
stopped turn's last byte — so a wait-for-the-drop design can never fire (one
was built first and removed; it never triggered live). The settle-time nudge
now passes `ignoreForeground` for a cancelled turn (the v2 turn path and the
orphan chain alike), bypassing the tracker-phase guard ALONE; every other
guard (pending turns, foreign turns, compaction, debounce) still applies,
and upstream itself never promotes a queue behind its own live generation.
Re-opening the drain re-opened a replay hole (2026-12-11, fixed the same
day): a cancelled turn's store row is persisted only AFTER its loop settled
— no completion diff runs on a cancel — so the row sits unseen, and the
next turn's entry (`resetTurn`) used to clear the live-delivery record that
was the only dedup able to identify it. The queued turn's completion diff
then re-sent the interrupted reply whole (observed live: the stopped turn's
445 chars arrived as one chunk on the queued turn's idle snapshot).
`resetTurn` now keeps the live-delivery window; only the completion diff's
`markSeen` clears it (`resetLiveDelivery`), and every `fetchLastReply`
fallback re-checks it (`isReplyAlreadyLiveDelivered`) so a stalled or
text-less turn cannot surface the cancelled predecessor's reply either;
rewind clears the record explicitly (it re-delivers the old branch on
purpose). Regression tests: `tests/turn-attribution.test.ts` ("resetTurn
keeps the live-delivery window; resetLiveDelivery clears it"; "a cancelled
turn's late-persisted row is not replayed by the NEXT turn's diff").
The same probes exposed a further hazard (fixed on `fix/catalog-probe-v4-isolation`):
the catalog probe's throwaway `ZcodeAcpServer` (`initial-model-catalog.ts`)
shares this process's v4 tracker module, and its `ensureBackend` →
`resetBackendGeneration` wiped the tracker GLOBALLY — a probe re-run
mid-conversation (observed when an adopted turn's flight re-probed) emptied
the live session's queue/control state until the next frame repopulated it,
and a nudge racing the wipe sent a bare command upstream rejects ("CAS
commands require baseRevision and baseLogEpoch"). `ZcodeAcpServer` now skips
`clearV4ConversationState()` (in `resetBackendGeneration` and
`applyLifecycleSnapshot`) and `backend.onV4Frame` wiring (in
`wireBackendHooks`) when `catalogProbe` is true. Regression tests:
`tests/catalog-probe-v4-isolation.test.ts` (alongside the existing drain
nudge tests in `tests/v2-prompt.test.ts`: "nudges the queue drain on a cancel
despite the tracker still reading the turn as running"; "still skips the
queue drain for a natural end while the tracker reads a foreground phase").

**Two loops streamed one turn (2026-12-24, fixed — the third duplicate-text
incident after #527 and the 12-11 replay above)**: "实时输出时候还是会出现
有些文本重复出现，关掉 Tab 重新打开之后加载后就不会出现" — live text
doubled, the reloaded history correct. A V2 prompt held for subagent work,
adopted one notification turn, and the NEXT notification turn started 18 ms
after that member's `turn.completed` — inside the member's completion diff
(10:27:22 local in `zcode-acp-2026-12-24.log`). `adoptForV2` read the loop
as "on its way out" (`primaryDone` set by the earlier hold, `holding`
cleared by the adoption) and handed the turn to an orphan loop
(`adopted backend turn c1b7a481`); the prompt loop then re-armed its hold
and adopted the same turn at its own filter (`adopted turn c1b7a481 into
held prompt`, 839 ms later). The adoption had disarmed text forwarding, so
#527's `turnId#seq` ledger held nothing: two loops dispatched every delta
until the session was reopened, and each later event was logged twice
(`turn.completed`, `[hold] … skipped while holding`, `backend turn chain
ended`). The loop now marks the window itself (`PendingTurn.betweenMembers`,
set when a member's terminal is consumed, cleared at the hold or the exit)
and three pieces read that mark instead of guessing from
`primaryDone && !holding`: `adoptForV2` hands a turn to an orphan loop only
when no loop has a claim on it (an unfinished first turn, a hold, or that
window with subagent work outstanding); the listener's text forwarding
treats the same loop as the held prompt (`reholdingChainLoop`, V2 loops on
a V2-held session alone) — armed there it would have claimed the turn, and
the hold filter leaves a claimed turn to the forwarding path (text only, no
tool cards) for the window every multi-subagent chain hits; and
`rivalOrphanLoop` (`handlers/session.ts`) ends a loop whose diff returns to
an orphan loop already handed the turn, instead of re-holding beside it.
Why a mark: a loop whose member is still running after a lost terminal
reads the same two flags and drops the next turn's events. Regression
tests: `tests/v2-prompt.test.ts` ("a held chain keeps a notification turn
that starts during an adopted member's completion diff to one loop" — text
once and its tool card rendered; "a held chain steps aside when an orphan
loop was handed the turn it meant to adopt"; "a notification turn that
starts while an adopted member is still running is rendered once").

**Relay engine parity audit (2026-12-09 — pi reported without tps, automatic
compaction or file browsing; "many features not aligned, the other engines
probably too"; four bridge-owned gaps closed, the engine-level list below is
open)**: two read-only inventories were joined against the relay's declared
surface — every feature gate of BOTH product clients
(`.zcode/scratch/relay-parity-client-gates.md`: mobile `src/`, desktop
`src-gpui/`) and pi 1.8.0's RPC / event surface against the adapter
(`.zcode/scratch/pi-capability-gaps.md`). The clients branch on the engine
kind in three places only — the engine picker (a non-default engine is
offered only on a `ready` / `warning` probe), the session operations
(fork / rename / delete must be DECLARED by a non-zcode bridge) and the
`backendKind` on history / create requests — everything else is gated on a
declared capability or an HTTP route. So a relay hides a feature by not
declaring it, never by being a relay.

Closed today (bridge-owned, so on pi, antigravity and dsh alike): file
browsing and the mobile `@` completion (gated on exactly
`capabilities._meta.zcode.fs === true` — `appStore.ts:3011`,
`acp_client.rs:187-192`; the requests go to `/api/instances/{id}/fs/*` by the
CONNECTED instance and the active session, never by engine kind);
`session.mcp.stdio` (absent from the Capability Contract); the turn clocks;
the host-triggered auto-compaction. Open items, by user-visible impact
(items 1–3 were closed in a second batch the same day — ADR-0042 and ADR-0040,
amendments of 2026-12-09; their entries stay as the record of what was
missing):

1. **Fork on pi is declared but unreachable** (S/M) — CLOSED: the clients
   offer "fork from here" only on a message that carries a `cursor_update`
   (`replay.ts:693-710`, `ChatView.tsx:891`), and the adapter emitted none; its
   `session/fork` clones the whole session and never pi's `fork` at an entry.
   Now a cursor (`after:<pi entry id>`) follows every user row, replayed and
   live, for a connection that declared `session.cursors`, and `session/fork`
   with a cursor is pi's `fork {entryId}` ("after row k" is before row k+1 —
   pi's wire `fork` has that one position; the last row is `clone`). The
   relay passes its own row id down in the prompt's `_meta.zcode.messageId`
   and forwards the `cursorId`.
2. **An extension's `input` / `editor` dialog is cancelled with a notice, and
   `select` is coerced into a tool permission** (M) — CLOSED:
   `elicitation/create` is the shape and both clients declare
   `elicitation.form`; all three dialogs go out as forms now (the ZCode
   engine's `q_<i>` / `q_<i>_other` spelling, the only one the clients
   render). A form every client refused falls back to the old paths (a relay
   with only editors attached). Known limit: an `editor`'s prefill is shown
   read-only under the question — no client has a field a form can prefill.
3. **A compaction is notices only** (S) — CLOSED: `compaction_update` rows
   (id, `in_progress` → `completed` with the summary / `failed` /
   `cancelled` — `replay.ts:734`) for a connection that declared
   `session.compaction`; pi's own mid-turn compaction included. A client that
   cannot take the row still gets one line of text (the relay's
   `compactionNotice` behind a relay, the adapter's notice otherwise).
4. **A prompt during a running turn queues FIFO** (M): pi's `steer` /
   `followUp` and `queue_update` are unused; the relay reports
   `setFollowupMode: { allowed: false }`.
5. **Subagents** (L) and **todo / plan** (M): the owner's `subagents` setting
   is not a pi core setting (`settings-schema.d.ts:81-204`) but an extension's,
   and its children show as a generic `tool_call` (`kind: "other"`) — no
   `subagent_update`, no child transcript; `plan_update` needs the todo tool's
   name and result shape. Partly read since (owner's approval, 2026-12-09 —
   three non-secret keys of `~/.pi/agent/settings.json`, nothing else):
   packages `pi-subagents`, `pi-mcp-adapter`, `pi-cache-optimizer`;
   extensions `+builtin:mcp`, `+builtin:tool-search`; `subagents:
{ disableBuiltins: true }` — so subagents ARE `pi-subagents`, with pi's
   builtins off. The packages' own shapes (tool names, results, events) were
   not read: both items still wait on that.
6. Smaller: `summarization_retry_*` silent; `setStatus` / `setWidget`
   dropped; model metadata (`maxTokens`, cost) dropped; skills lose their
   `source`; image tool results dropped; `allow_always` is per-session memory
   and there is no reject-always; pi's session tree (`get_tree`, branches) has
   no rewind surface.
7. Not user-visible today — the mobile client reads none of it:
   `usage_update.cost`, embedded-context / resource blocks.

ZCode-only by design and hidden fail-closed on a relay: rewind
(`_meta.zcode.rewind`), turn file-change summaries (`_zcode/turn_summaries`),
next-input suggestions, workflows (`/settings/all` answers 404 → hidden), the
pending-background-work probe. App-side notes, not owed here: the diff "view
full file" deep link does not re-check `fsCapable`; the desktop `@`-mention
site has no capability check. **Not verified live**: none of today's relay
changes ran against the owner's real pi — every test is against a fake
upstream through the real SDK router. Two accepted residuals of the turn
clocks: an agent that reports no tool `in_progress` (unmeasured for `agy
acp`) keeps its whole wall time as `llmMs`, and an agent that sends its own
idle `state_update` gets the clocks on the prompt result alone.

**ACP SDK 2.12.0 → 2.16.0 (2026-12-24 — schema read from the installed
`@agentclientprotocol/sdk`; the bridge moved its V2 face to the standard
surface in ONE step, no compat window)**: `Usage.inputTokens` now INCLUDES
the cache tokens (`totalTokens = inputTokens + outputTokens`, the V1 and V2
unstable schemas alike), and the per-response usage fields are gone
(`PromptResponse.usage`, a `state_update`'s `usage`); their standard carriers
are the session updates `token_usage` and `usage_update.cumulativeUsage`. The
bridge also serves `session/rewind` + rewind cursors + `session_rewound`
(client `capabilities.session.rewind`), `quota/status`, `session/set_title`
(`capabilities.session.title`), `Diff.patch`, `terminal_output_chunk` /
`exitStatus`. ZCode's own protocol is untouched — this is the ACP side alone,
and the V1 face keeps its private forms (Gotcha: AGENTS.md "The V2 face speaks
the ACP standard wherever the standard has a carrier"). Review follow-ups the
same day: a backend turn no loop reports (a compaction's internal turn, the
abandoned turn after a cancel) moves `cumulativeUsage` ALONE — never a
`token_usage`, which was summed into the turn before it; every V2 attach
closes with the newest user row's rewind cursor (a state-only attach included
— a tail-unchanged re-entry otherwise offered no rewind); the rewindable
cursor is tracked per (connection, session); a pending rewind stands the
settle-time drain nudge down — a queued item drained behind the stopped turn
made the edit refuse (`rewindLost`). Client review follow-ups: in the
`quota/status` lane both clients read every value the standard carries from
the standard alone — the TS WEEK reset card read `_meta.zcode.usageStats`
(its `windowUsedPercent` call omitted the pools), Rust fell back to the
legacy snapshot when the GLM pool lacked the meter, and both rendered the
legacy sections off `_meta` on an answer without a `pools` array; the
Antigravity Gemini-family rule applies to the standard `antigravity:<group>`
pools too. The `_meta.zcode.usageStats` that answer first carried (values the
standard has no field for) was then removed: neither client read it, and what
it carried stays on the V1 `account/usage_stats` answer.

**Lazy-alias store under the cross-process file lock (2026-12-25, #595 by
Dopetaiga)**: two bridges sharing `acp-lazy-sessions.json` could lose a
saved conversation although every replacement was atomic — A paused before
its rename, B saved a backend id for another alias, A's rename landed and
restored B's old placeholder; a fresh process then answered
`session/create` instead of recovering the conversation. `persist()` now
holds ZCode's lock around the whole read-modify-write (33 new tests with
real locks under the hermetic HOME, `tests/lazy-session-lock.test.ts`);
every caller that materializes a placeholder dispatches first and awaits
the save only before answering success, and a stale menu read is dropped
before publication. CI note: the "Bun runtime" job failed twice on that PR
on two DIFFERENT wall-clock tests (`v2-prompt`'s 1 s `vi.waitFor`,
`hub-proxy`'s fixed 400 ms incubation wait) and passed on the third
attempt — runner timing, not a Bun defect (that job hosts vitest on Node;
`.zcode/docs/bun-testing.md`).

**4.2.4 bundle audit (2026-12-30 — desktop `4.2.4.14551`, CLI `0.18.4`; source
checkout still at v4.2.0 `82a618d4`; pin added, bundle-audited + live probed,
no protocol drift)**: bundle-only update (upstream `main` still `82a618d4`,
newest tag still `v4.0.0`). Dispatch switch from the installed bundle: 125
cases, byte-equal to the v4.2.0 source's `server.ts` switch (generic
`case \w+\.sessionCreate` anchor; note the extraction window needs 60000
chars — 20000 truncates the last 11 cases, `pluginsUninstall` … `sessionUsage`,
and fakes a bundle-vs-source delta). All bridge-critical method wire strings
present (`interaction/requestCredentialCipher`,
`interaction/requestProviderRuntimeHeaders`,
`interaction/requestOfficialMcpAuthHeaders`, `session/lifecycle/changed`, the
three `session_compact*` terminal reasons, `provider/updateAccountConfig`,
`SubagentSpawned` / `BackgroundTaskUpdated`,
`CREDENTIAL_SECURE_STORAGE_UNAVAILABLE`, the setModel strictness literals) and
every 4.2-only marker and bridge-depended runtime invariant present
(`repetition_loop`, `managed-worktree`, `listSessionSubagents`,
`workspace_file_change_summary`, `activityAvatarDismissed`, `latestFileChanges`,
`v4/telemetry/turn-failure`, `discontinuous`, `replacementKind`,
`applyResumedSubagentSpawned`, `requiresClientRequestSigning`, `enc:v2:os` /
`enc:v2:env`, `oauth:linked_bigmodel` / `zai_cn`, `node:sea`,
`agentAlwaysBackgroundEnabled`, `goal_rewind_requires_atomic_target_restore`).
`runtimeModel` absent — same as the v4.2.0 source. Provider table UNCHANGED
from 4.2.3: revision 55, 297,666 bytes, sha256 `bd0b3af1…`. Only `zcode.cjs`
moved: 16,222,950 bytes (+1,078 vs 4.2.3), sha256 `7da17e0b…`. Live probe
(hermetic HOME, Node 24.24.0, `.zcode/scratch/catalog-probe-420.mjs`):
`verified:true`, `bound:true`, `pin=match`, `preloadRan:false`; the fixture
tree returned `account:bigmodel-individual-coding-plan\GLM-5.4` (current,
reasoningLevel max) / `GLM-5.3` / `GLM-5.3-Flash`; `session` / `session_entry` /
`session_input` / `session_runtime_presence` 0 rows in `db.sqlite`; ~6 s.

**4.2.3 bundle audit (2026-12-30 — desktop `4.2.3.14219`, CLI `0.18.4`; source
checkout still at v4.2.0 `82a618d4`; pin added, bundle-audited + live probed,
no protocol drift)**: bundle-only update (upstream `main` still `82a618d4`,
newest tag still `v4.0.0`). Dispatch switch extracted from the installed
bundle: 125 cases, byte-equal to the v4.2.0 source's `server.ts` switch (the
4.2.1 recipe's `case rr.sessionCreate` anchor died with a new minifier — case
prefixes are now `Qd`/`so`; anchor by `case \w+\.sessionCreate` generically).
All bridge-critical method wire strings present
(`interaction/requestCredentialCipher`, `interaction/requestProviderRuntimeHeaders`,
`interaction/requestOfficialMcpAuthHeaders`, `session/lifecycle/changed`, the
three `session_compact*` terminal reasons, `provider/updateAccountConfig`,
`SubagentSpawned` / `BackgroundTaskUpdated`,
`CREDENTIAL_SECURE_STORAGE_UNAVAILABLE`, the setModel strictness literals);
every 4.2-only marker and bridge-depended runtime invariant present
(`repetition_loop`, `managed-worktree`, `listSessionSubagents`,
`workspace_file_change_summary`, `activityAvatarDismissed`, `latestFileChanges`,
`v4/telemetry/turn-failure`, `discontinuous`, `replacementKind`,
`applyResumedSubagentSpawned`, `requiresClientRequestSigning`, `enc:v2:os` /
`enc:v2:env`, `oauth:linked_bigmodel` / `zai_cn`, `node:sea`,
`agentAlwaysBackgroundEnabled`, `goal_rewind_requires_atomic_target_restore`).
`runtimeModel` absent — same as the v4.2.0 source (the bridge's overlay retry
still fails as schema drift, unchanged). A wider sweep's 13-literal MISS
(`openai/widgetHeightHint`, `zcode/genUiState`, …) is MCP-Apps UI `_meta`
metadata, not RPC surface — some fragments are present in assembled form and
the bridge reads none of it. Provider table revision 55 (sha256 `bd0b3af1…`,
297,666 bytes — 4.2.x shipped rev 53 / 295,214). `zcode.cjs` 16,221,872 bytes
sha256 `b04eb522…`. Live probe (hermetic HOME, Node 24.24.0, empty env,
`.zcode/scratch/catalog-probe-420.mjs`): `verified:true`, `bound:true`,
`pin=match`, `preloadRan:false`; the fixture tree returned
`account:bigmodel-individual-coding-plan\GLM-5.4` (current, reasoningLevel
max) / `GLM-5.3` / `GLM-5.3-Flash`, and a fresh bridge's first `session/new`
carried the same model select; `session` / `session_entry` / `session_input` /
`session_runtime_presence` 0 rows in `db.sqlite`; ~6 s.

**4.2.1 bundle audit (2026-12-16 — desktop `4.2.1.11467`, CLI `0.18.4`;
public source checkout still at v4.2.0 `82a618d4`; pin added, bundle-audited,
no protocol drift)**: bundle-only update (upstream `git ls-remote` still has
only the `v4.0.0` tag and `main` at `82a618d4`). Audited against the installed
bundle vs the 4.2.0 source baseline: all 113 literal names of
`zcodeProtocolMethods` present; all 180 slash literals across the
`zcode-protocol` / `zcode-protocol-v4` source present; every 4.2-only marker
present (`repetition_loop`, `managed-worktree`, `listSessionSubagents`,
`workspace_file_change_summary`, `activityAvatarDismissed`, `latestFileChanges`,
`v4/telemetry/turn-failure`, `discontinuous`, `replacementKind`,
`applyResumedSubagentSpawned`) and the bridge-depended runtime invariants
(`requiresClientRequestSigning`, `enc:v2:os` / `enc:v2:env`,
`oauth:linked_bigmodel` / `zai_cn`, `node:sea`, deferred persistence, compact
outcomes, `agentAlwaysBackgroundEnabled`, `goal_rewind_requires_atomic_target_restore`)
unchanged. Provider table revision 53 (sha256 `a62f7b29…`, 295,214 bytes),
`zcode.cjs` 16,198,741 bytes sha256 `9241ffb1…`. Live probe (hermetic HOME,
Node 24.24.0, empty env, `.zcode/scratch/catalog-probe-420.mjs`):
`verified:true`, `bound:true`, `pin=match`, `preloadRan:false`; the fixture
tree returned `account:bigmodel-individual-coding-plan\GLM-5.4` (current,
reasoningLevel max) / `GLM-5.3` / `GLM-5.3-Flash`, and a fresh bridge's first
`session/new` carried the same model select; `session` / `session_entry` /
`session_input` / `session_runtime_presence` 0 rows in `db.sqlite`; 5.7 s.
Under Bun 1.4.5 the resolver picks the same Node, `verified:true`,
`bound:true`, `pin=match`.

**4.2.0 bundle audit + the Bun-hosted catalog probe (2026-12-09 — desktop
`4.2.0.11320`, CLI `0.18.3`; source checkout at v4.2.0 `82a618d4`; pin added,
probe interpreter gate fixed; bundle-audited + live probed, no protocol
drift)**: the machine's desktop had been 4.2.0 since 2026-12-07 16:38
(`zcode.cjs` sha256 `cef22d5b…`, 16,107,431 bytes) with NO `AUDITED` row, so
the deferred catalog probe was refused on every host (`pin mismatch:
version=4.2.0`) — the symptom of #491 (a first `session/new` whose model menu
came from the local files). On a Bun-hosted bridge — the default runtime
wherever Bun >= 1.4 is installed — it was refused one step EARLIER:
`parseEntryIndex` accepted only the bridge's own `process.execPath` as the
probe's interpreter, while a Bun host runs `zcode.cjs` (which loads
`node:sea`, absent from Bun) under the Node the resolver picked. Two fixes in
`src/config/deferred-probe-capability.ts`: the `4.2.0` pin, and
`probeInterpreterTrusted` — on a Bun host alone the interpreter may also be
the one `resolveZcodeCommand({ catalogProbe: true })` picks for that very
argv (memoized per process; the only caller passes exactly that argv), so the
gate still trusts nothing the backend launch does not trust. Static audit
against the installed bundle: version / build; the V3 schema file zero diff
across `a4b44451..82a618d4`; all 114 literal names of `zcodeProtocolMethods`
present; every 4.2-only marker present (`repetition_loop`,
`managed-worktree`, `listSessionSubagents`, `workspace_file_change_summary`,
`activityAvatarDismissed`, `latestFileChanges`, `v4/telemetry/turn-failure`,
`discontinuous`, `replacementKind`, `applyResumedSubagentSpawned`); provider
table revision 53 (sha256 `a62f7b29…`). Live, on a scratch-compiled bridge:
the real Bun 1.4.5 host with the machine's own PATH and a closed HOME —
`verified:true`, `bound:true`, `pin=match`, interpreter the mise Node
22.23.5 (before the fix: `verified:false` on both hosts); then under Node,
closed HOME, empty env — `verified/bound true`, `preloadRan:false`, a
deferred create answered a session, the harness test's fixture tree returned
`account:bigmodel-individual-coding-plan\GLM-5.4` (current, reasoningLevel
max) / `GLM-5.3` / `GLM-5.3-Flash`, and a freshly compiled bridge's FIRST
`session/new` carried the same model select; `session` / `session_entry` /
`session_input` / `session_runtime_presence` 0 rows in `db.sqlite`, no
keychain entry for the temporary HOME, 5.6 s in total. `GLM-5.4`'s window
resolves to 500000 through the registry mirror (`src/config/
registry-context-window.ts`; `GLM-5.3` 500000, `GLM-5.3-Flash` 1000000), so
the 12-08 note below is closed. The real credential store was untouched
before and after (fingerprint `d2ed97fa484f49d0`, mtime Dec 8 13:06:48).
**Limits of this audit**: it did NOT run through
`scripts/test-model-catalog-isolated.sh` — the Seatbelt harness cannot nest
inside an already-sandboxed shell (`sandbox_apply: Operation not permitted`),
so `.zcode/scratch/catalog-probe-420.mjs` replayed the steps of
`tests/initial-model-catalog-real.test.ts` under a hermetic HOME with
`env -i` instead (network not explicitly forbidden; the child ran inside the
agent's own sandbox). The formal command remains the proof of record for a
normal terminal — note that its profile refuses a `node` under `/Users`.
The `fixture-provider\live-model` fixture did not appear in `available`
(the harness test does not assert it either); not chased.

**4.0.0 → 4.2.0 source sync (2026-12-08, commit `82a618d4` — checkout
fast-forwarded to source root v4.2.0; the desktop on this machine was
already `4.2.0.11320` (found 2026-12-09 — it had updated on 12-07; the 12-08
note below read it as 4.1.2.11125), whose bundle carries the subagent
behavior of items 1–2;
V3 schema byte-identical, everything else additive; four bridge items aligned,
one audited as pass-through)**: one sync commit, 1,315 files. The V3 schema
(`packages/shared/src/zcode-protocol/index.ts`) has ZERO diff.
`server-operations.ts` is +53/−21 (managed-worktree roots, `sendPrompt`
`inputSyntax`, `listSessionSubagents` through `resolveSubagentLeftoverInput`) —
no hunk on stop / -32010 / setModel / toolDenylist / compact.
`packages/zcode-server-cli` is the SSH Source Server shell, not the app-server.
The v4 family only grows: `editUserQuery` no longer creates a child session and
carries `replacementKind`; state patches add `activityAvatarDismissed` /
`latestFileChanges`; `v4/telemetry/turn-failure` is a new notification. Events:
new `workspace_file_change_summary`, `BackgroundTaskPayloadBase.parked`,
`ModelAnomalyWarningCategory` `repeated_tool_result` / `repetition_loop`,
`TurnFileChangeSummary` `messageId` / `version` / `discontinuous`. The
credential store gains NO variant (`enc:v1:` / `enc:v2:os:` / `enc:v2:env:`
unchanged); the Z.AI sign-in now stores the business JWT exchanged at login
(`auth-login.ts:142-148,169-179`). Provider table revision 44 → 53 (`GLM-5.4`
at a 500k window, Google protocol templates). Detailed audit with `file:line`
evidence: `.zcode/scratch/upstream-4.2.0/credentials-providers.md` and
`product-features.md`.

Bridge items:

1. **ALIGNED — a subagent that SendMessage resumes is listed again on the V2
   face.** Upstream writes ONLY `SubagentSpawned {background, resumed}` for
   that run — no `BackgroundTaskStarted`
   (`core/src/subagent/runner.ts:1519-1540`) — and its task projection replaces
   the finished entry with a running one in place
   (`contracts/src/events/event-reducer-helpers.ts:165-205`). The bridge's
   `noteV2TaskRegistered` returned on a known task id, so the item stayed
   `done`: not listed, the child never re-announced, the transcript mirror
   never restarted, and the run's real terminal was swallowed. Now the item
   reopens under the listener's current card, `ChildMirror.resume()` takes the
   mirror back with its rows kept (the run continues the same child session; a
   topic whose subscription died with the backend is ensured again), the
   announcement carries `_meta.zcode.resumed: true` and is followed by the
   rows it holds, the pending mirror release is cancelled (`mirrorRelease`),
   and the listener resets `terminalPushed` so the second end pushes again.
   A released mirror is SILENT, not deaf: the run's opening rows reach the
   bridge on the child's topic before the spawn event does, so `release()`
   keeps following the child (only `stop()` drops the frames) and the replay
   holds them. The 4.1.2 bundle already carries the upstream half
   (`applyResumedSubagentSpawned` is in `zcode.cjs`).
2. **ALIGNED — `parked` is not a terminal.** A background subagent whose round
   ended while background work of its own still runs stays `status: "running"`
   with `parked: true` (`runner.ts:1803-1924`); the terminal event carries
   `parked: false`. The item stays listed and cancellable; the flag rides
   `_meta.zcode.parked` on every `subagent_update` of the item. An interim
   `<status>parked</status>` notification turn is an ordinary notification
   turn here (its text is forwarded, nothing is pushed).
3. **ALIGNED — the project token's local expiry is its relative lifetime
   alone, and the account scope is off the login's access token.** Upstream
   dropped `min(server expiresAt, startedAt + expiresIn)` — a machine clock
   ahead by more than `expiresIn` read every fresh PAT as expired
   (`packages/shared/src/project-access-token.ts:214-222`) — and removed the
   short-lived access token (and `sessionRevision`) from `#scope()`, which a
   background token rotation turned into a non-retryable
   `project_token_scope_invalidated` on running tasks
   (`accountProviderRequestAuthService.ts:125-149`). `src/config/project-token.ts`
   mirrors both; the server's `expiresAt` stays a positive-number format check.
4. **ALIGNED — the bridge's data root follows `ZCODE_DATA_BASE_DIR`.** The CLI
   resolves its data tree from the env alone
   (`adapters/src/config/config-factory.ts:603-610` — `ZCODE_DATA_BASE_DIR`
   or `homedir()`); the bootstrap `dataBaseDir` in `setting.json` is read by
   the desktop main only (`desktop/src/main/desktopDataBaseDirBootstrap.ts`),
   which passes the variable to its agents. A bridge started with the variable
   set read `~/.zcode` while the backend it spawned read `<base>/.zcode`.
   `zcodeHomeDirFor` (utils.ts; the two copies that cannot import it —
   crash-guards.ts, relay/engine-aliases.ts — carry the same rung) now
   resolves `ZCODE_HOME` > `$ZCODE_DATA_BASE_DIR/.zcode` > `~/.zcode`.
   `ZCODE_CREDENTIALS_FILE` is deliberately NOT honored: upstream sets it only
   as a Source Server Core's process assembly ("Desktop 不设置"), never user
   config.
5. **AUDITED, no change — file-change summaries, rewind, archive.**
   `_zcode/turn_summaries` and `_zcode/rewind/*` pass the v4 result through,
   so `fileChanges.version` / `discontinuous` and the new rejection reasons
   (`goal_rewind_requires_atomic_target_restore`) reach clients as they are; a
   non-accepted or blocked ack never read as success. The bridge writes
   `archived=1` only (never 1 → 0), so upstream's new `unarchived_at` — written
   by the host on that transition alone — has no counterpart here.

Not live until the desktop updates past 4.1.2 (as written on 12-08): the
repetition-loop guard (`repetition_loop` is absent from the 4.1.2 bundle; the
bridge ignores `model_anomaly_warning`), and the provider table at revision
53 — re-pin `zcode.cjs` in `src/config/deferred-probe-capability.ts` and
re-check `GLM-5.4`'s 500k window then. **Both closed on 2026-12-09** — the
desktop was already 4.2.0; see the 4.2.0 bundle audit above. The bridge's
handling of `model_anomaly_warning` is unchanged — it ignores it, as before.
Open on the App side (zcode-acp-app):
`applyBackgroundUpdate` ignores a `subagent_update` without a `stopReason` on
a finished subagent ("Finished is final"), so a resumed run's card stays
"ended" there until it honors `_meta.zcode.resumed`.

**4.1.2 bundle audit (2026-12-03 — desktop `4.1.2.11125`, CLI `0.18.3`;
public source checkout still at `4.0.0` `a4b44451`; bundle-audited + live
probed, no protocol drift, pin added)**: the machine's desktop updated
`4.0.0` → `4.1.2` (`zcode.cjs` sha256 `4d21a0e0…`). Audited directly against
the installed bundle and compared to the `4.0.0` source baseline: zero diff on
the V3 method table (`zcodeProtocolMethods`), V3 event union, V4 command union,
and all server→client `requestClient` targets. All bridge-depended strict zod
schemas (`session/create`, `session/resume`, `session/send`, `session/setModel`,
`session/requestRuntimePreferences` including `agentAlwaysBackgroundEnabled`,
`session/readReplyLanguage`, `zcodeProtocolMcpServerSchema`) and runtime
invariants (`persistence: "deferred"` non-mutating create/close,
`requiresClientRequestSigning`, `activeAbortController` stop, `session_compacted`
/ `session_compact_failed` / `session_compact_cancelled` compact outcomes,
foreground-only bash `watchProgress`, `toolDenylist` + `CronPauseSelf`,
`ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` / `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE`,
and `app.asar` `enc:v2:os` / `enc:v2:env` / `oauth:linked_bigmodel` / `zai_cn`
credential handling) are unchanged. Bundled `zcode-builtin.json` moved revision
`44` → `47` (adds `GLM-5.4` and `supportsPdf` model-rule capabilities). Verified
live (zero-cost probe): `pushAccountProviderConfig` pushed 10 providers
(`received`), `session/create` with `persistence: "deferred"` returned the full
model catalog including `GLM-5.4` (`low`/`high`/`max`), `session/lifecycle/getState`
reported `ready`, and `session/close` (`expectedPersistence: "deferred"`) closed
cleanly; `4.1.2` added to `AUDITED` in `src/config/deferred-probe-capability.ts`
and verified live via `probeInitialModelCatalog` in an isolated temp `HOME`
(`pin=match`, `session`/`session_entry`/`session_input`/`session_runtime_presence`
all 0 rows in `db.sqlite`).

**4.0.0 audit (2026-11-24, commit `a4b44451` — source root 4.0.0, CLI 0.18.0;
checkout synced, protocol purely additive, ONE default behavior change; three
small bridge items shipped; the desktop on this machine is still 3.18.2)**:
2,209 files, mostly desktop/UI, MCP and tool-search work. The shared protocol
schema (`packages/shared/src/zcode-protocol/index.ts`) is +76/−1 — purely
additive: (1) a new server→client ask `session/readReplyLanguage` (params
`{sessionId}`, strict result `{language: string | null}`, 2s CLI-side cap,
index.ts:2175-2183); (2) two defaulted keys on the
`session/requestRuntimePreferences` RESULT — `totalTokensReminderEnabled`
(default `false`) and `agentAlwaysBackgroundEnabled` (default `true`,
index.ts:2206-2226); (3) an optional `turn.started` payload field
`isFirstMessage` (the mapper strips it for legacy clients,
`session-mapper.ts:396-402`); (4) the workspace-hook trust reason code
`workspace_hook_script_unavailable`; (5) `ZCODE_PROVIDER_PROJECT_TOKEN_NETWORK_ERROR`
= -32033 (a host answer code for the interactive-account token refresh); (6)
plugin `workspaceTrust` + the `plugins/workspaceTrust` method; (7) the plugin
store listing's `regions`. No method or field was removed.

The ONE behavior change: **Agent calls default to the background**
(`AgentRuntimeConfig.subagents.alwaysBackground`, `07-subagent.md:638-639`).
Every Agent call returns `async_launched` at once, the parent turn ends, and
the result comes back through a backend-owned follow-up turn
(`inputSource:"background_task"`). The bridge's follow-up turns are text-only
today (the BackgroundTaskListener forwards deltas; no tool cards, permission
or sandbox asks, and nothing for `session/cancel` to find), so `ensureBackend`
pins `agentAlwaysBackgroundEnabled:false` on >= 4.0.0 desktop bundles and omits
the key on <= 3.18.2 (strict schema there — "Unrecognized key"). Running
follow-up turns inside the still-open prompt is the agreed next step. Related
wire fact: a background subagent's own tool calls are mirrored onto the parent
session's stream with `source:"subagent"`
(`core/src/subagent/tool-event-mirror.ts:38-83`); the bridge does not
distinguish them yet, so they render as ordinary tool cards — decide after
live testing whether to fold them.

Bridge items shipped with this audit:

1. **ALIGNED — `session/readReplyLanguage` is answered at frame arrival.** The
   CLI reads the Agent reply-language setting from its host before EVERY
   input-attachment collection on a main turn and never caches it
   (`core/src/runtime/methods/context-refresh.ts:140-165`); unanswered it only
   skipped that announcement, but the bridge warned on every ask.
   `readReplyLanguage` (src/config/reply-language.ts) reads `replyLanguage`
   from `~/.zcode/v2/setting.json` live — the same setting the desktop host
   answers from (`desktop/src/main/index.ts:1323,2368`) — pass-through, `null`
   when unset. No bridge-side validation.
2. **ALIGNED — the runtime-preferences reply carries
   `agentAlwaysBackgroundEnabled` on >= 4.0.0 bundles only, following the
   upstream default (true) with a user-config opt-out**
   (`ZcodeBackend.agentAlwaysBackgroundEnabled`, set in `ensureBackend` through
   `desktopBundleAtLeast("4.0.0")`; `subagents.alwaysBackground` in the user
   config overrides — an explicit value on an older bundle warns once and is
   ignored, its strict schema cannot carry the key). The follow-up turns this
   posture produces are covered by the held-prompt chain shipped with this
   audit (`runEventTurn` holds the open prompt for outstanding subagent work
   and adopts each follow-up turn into it — ADR-0034); without a readable
   desktop bundle the key is omitted and a 4.0 backend there runs
   always-background.
3. **ALIGNED — a failed client-config fetch reads
   `{mode:"onDemand", enabled:true, source:"default"}`.** Upstream's own fold
   (`zcodeAgentService.ts:4466-4492`: "读取抛错说明不了服务端意图", latched for
   the host process; `alwaysOn` is rejected there because it registers ten
   workflow tools in every new session's first turn). The bridge used to read
   that failure `{mode:"unknown", enabled:false}`, which closed the workflow
   entry points on every offline boot. A 200 without the key still reads
   disabled; `mode:"unknown"` remains only the no-verdict face. ADR-0029
   revised.

Verified unchanged against the bridge's dependencies (zero diff):
`provider-runtime-env.ts`, `runtime-paths.ts`,
`zcode-builtin-provider-config-source.ts`, `registry-service.ts`,
`model-catalog-port.ts`, `session-mode-port.ts`, `execution-state.ts`,
`verification-policy.ts`, `session-flow.ts` (the v4/command stop), and
`credential-security/bridge.ts` + `credentialCipherReplySchema`
(`validation.ts:51-55` — the host-delegation reply the bridge answers).
Small diffs with no hunk on a bridge wire: `server-operations.ts` (+48/−12 —
the two new preference keys threaded to `createRecord`, the `session/read`
`contentProfile` pass-through, `listSessionSubagents includeAllEnded`, an async
bash-shell resolver; stop's `activeAbortController`, compact, setModel and the
-32010 send-busy path are untouched), `turn-stop.ts` (+3/−1),
`session-mapper.ts` (+7), `cli/src/run.ts` (+80/−4 — new launch-only flags
`--agent-always-background` / `--total-tokens-reminder`; `toolDisallowlist`
still reaches only prompt/target/tui, never the app-server command),
`skills/roots.ts` (+2/−1, an `export`), the Edit/Write/Read/Bash handlers
(failure wording, read-state freshness, input validation order — the success
output shapes the bridge renders are untouched), and the `enc:v2:os` seal/open
path of `systemCredentialCipher.ts` (its +230/−78 is the Desktop auto-reset
and failure diagnostics — Gotcha in AGENTS.md). Two model-facing texts changed
and the bridge matches neither: the denylist denial in `permission/service.ts`
("Tool X is explicitly disallowed" → "Permission to use X has been denied.")
and the no-client denial reason in `permission/broker.ts`. Deferred: the
preinstalled document-tools PATH mirror (waits until that directory exists on
a real install), reading `enc:v2:env` credentials, and the v4 additive fields.

Live verification on the 4.0.0 bundle (desktop auto-upgraded 2026-11-24
same day; `zcode.cjs` sha256 `0de95ddd…` — the `AUDITED` row is added,
deferred-probe-capability.ts): VERIFIED LIVE over one stdio-ACP probe
session — the catalog-probe pin holds (no mismatch warn; the
`deferredProbeCapabilityVerified` tests pass against the installed bundle),
`session/readReplyLanguage` answered at arrival on every input gather (no
unsupported-request warn), one guarded turn with a Bash tool call ran
end-to-end (tool card, output in the reply, end_turn), `/compact`
succeeded ("✓ compacted conversation context"), the provider registry
built its 6 providers, the runtime-preferences host-less default engaged
(always-background ON), and the Agent call demonstrably went BACKGROUND
(`async_launched` → `bg_*` task card → task completed). PARTIALLY verified:
the full held-prompt chain — the probe run's prompt was stopped from the
App (the probe inherited the remote env and a remote-desktop client
attached mid-run), the cancel correctly ended the PROMPT while the
subagent kept running and its follow-up fell back to the no-prompt
notification path (ADR-0034 rule 5 exercised live), but the
adopt-into-held-prompt path itself did not get its end-to-end pass. Still
open for a manual run: the held chain end-to-end, a `/model` switch, and
one TUI + one App attach. The bun-boot observation was followed up the
same day: retested after the bun upgrade (1.4.5) — still deterministic,
root cause pinned. The 4.0 core STATICALLY imports `node:sea`
(`apps/zcode-cli/packages/core/src/environment.ts:1`; every other
node:sea use upstream is the guarded `process.getBuiltinModule` form) and
bun implements `node:sqlite` but not `node:sea` ("No such built-in
module", exit 1). The interpreter ladder's module probe now requires BOTH
modules (`nodeSupportsBackendRuntime`, resolve.ts), so bun's node shim —
first on PATH under mise — is skipped upfront instead of costing one dead
spawn per boot; a future bun that implements node:sea passes the probe
again.

**3.17.2 + 3.18.0 audit (2026-11-11, commits `a9fe401e`/`b95ebaff` — checkout
synced, purely additive protocol, ONE follow-up = #371)**: the machine's
desktop auto-updated 3.17.1 → 3.17.2 (runtime provider sync already ran; its
`zcode.cjs` still self-reports CLI `0.17.1`). 3.17.2's schema diff is +4
lines: the `sessionLifecycleWorkspace` runtime capability and a new
`sessionLifecycleActivationParamsSchema` (optional `workspace`) that
`lifecycle/ensureReady`/`restart` now parse — `getState` and the `changed`
notification are untouched, and the bridge consumes only those two, so 3.17.2
is a zero-impact ride for the running bridge.

3.18.0 (`b95ebaff`, 5,099 files) is the NEXT desktop update target; audited
from the synced checkout. The shared protocol schema
(`packages/shared/src/zcode-protocol/index.ts`) is +107/−0 — purely additive:
new runtime capability bits (`highspeedCardOwner`, `pluginDiscoveryUi`,
`worktreeCwd`, `extensionInputSource`, `conversationQuoteComment`,
`pluginExtensionSummary`), new methods (`session/releaseUnderDirectory`,
`plugins/readUserOptions`, `plugins/mentionItems`, the `appControl*` family,
`interaction/requestCredentialCipher`), optional params (`session/messages`
`direction`, `session/send` `modelSelectionBasis`, plugins overview
`includeExtensionSummary`, `pluginInfo.dataPath`), the
`startup/pluginsDegraded` notification, and defensive optional fields on
strict event payloads (`turn.started` `workflowLaunch`/`epilogueStart`/
`inputOrigin`, `turn.steerQueued` `inputPresentation`/`automationId` — the
bridge ignores unknown payload fields). The dispatch switch only GROWS (no
method removed). The new server→client ask
`interaction/requestCredentialCipher` is a desktop login-flow request
(docs/design/v2/auth-login.md; no app-server emission on the bridge's paths)
— the unhandled-request error path covers it regardless. `session-mapper.ts`
strips MORE v4-only fields from legacy payloads (`toolCall.started`
`readOnly`/`sideEffectScope`, permission `fullAccessSupported`) — protection
FOR old clients, the bridge included. Verified zero-diff on every
Gotchas-cited behavior file: `verification-policy.ts` (request-security
stubs), `provider-runtime-env.ts`, `registry-service.ts`,
`execution-state.ts` (the plan-mode fold), `model-catalog-port.ts` (the
reasoning ladder), the toolDenylist projection, and the compact/setModel/
send-busy semantics in `server-operations.ts` (its 614-line diff is
refactoring: goal-continuation extraction + unified legacy/V4 model admission

- `releaseUnderDirectory` wiring — no hunk touches stop/compact/-32010), the
  lifecycle `getState` schema, and the v4 surfaces the bridge consumes
  (`renameSession`/`resumeWorkflowRun`/`workflowRuns` queries: 0 changes; v4
  rows gained a per-line `unreadable` degradation row + worktree rows —
  display-layer only).

The ONE substantive follow-up — ADR-0031's "no physical delete path"
premise is GONE in 3.18.0: upstream added a real two-phase permanent
deletion face (`bootstrap/src/zcode-protocol/session-data/permanent-deletion.ts`,
v4 `storage/sessionData/*` preview→execute with a revision guard,
retained-artifact allowlist, busy/in-use blocking, `forgetIndexedSession`
sweeping the sessions-index projections). The bridge needs NO change to keep
running (a physically deleted session resume hits the existing
`isSessionGoneError` → sessionEvicted path), but `reviveTombstonesOnActivity`
can resurrect tombstoned rows whose bytes are gone (garbage in /resume), and
the hub's delete endpoints can now be upgraded to REAL deletion — tracked in
#371.

**Correction (2026-11-12)**: the audit above scoped "no bridge change" to the
PROTOCOL surface only — hours after the machine took the 3.18.0 update, the
credential-store migration knocked every bridge session down (all turns
`model_request_failed`; the values moved to `enc:v2:os` OS-keyring
encryption, unreadable to the pre-v2 reader which passed the ciphertext
through as plaintext). Fixed in 0.84.0 (#374): keyring-backed reads via
@napi-rs/keyring, the `interaction/requestCredentialCipher` host delegation
with the strict `{requestId, result}` reply shape, and no
ciphertext-as-plaintext passthrough — full Gotcha in AGENTS.md. The
tombstone follow-up above is unaffected and stays open.

**3.14.0 audit (2026-09-20, app-server 0.16.9 — live-probed end to end)**: the
dynamic-workflow family (ten model tools led by `CreateWorkflow`) is OFF by
default headless and enabled per PROCESS via
`workspace/updateDynamicWorkflowPolicy` — the flag is process-global (the
`workspace` param is echoed, never used for lookup), has no persistence, and
mid-session flips do not reach live sessions. The
`session/requestRuntimePreferences` response schema is `.strict()` and cannot
carry the flag; `session/create` / `session/resume` accept a
`dynamicWorkflowEnabled` param that ORs with the global. (Source-confirmed
2026-09-21: the in-agent gate defaults ON — only an explicit `false` removes
the tools — so the fail-closed default lives only at the protocol layer and
the per-session create param is sufficient; closing the gate also removes the
`dynamic-workflows` skill and `/workflow` command,
`core/src/tool/handlers/index.ts:177-183`, `bootstrap/src/app/create-app.ts:755-807`.)
Run observability lives OUTSIDE the `session/event` stream:
`workflow.lifecycle` (phases are exactly `actor-spawned` / `run-settled`)
arrives on `v4/telemetry/event`, and `sess_dwf-*` child sessions push their
turn/tool events on `computer-use/operation-event`. Bridge wiring (opt-in
enable + narrow observability tap) is designed in ADR-0024, not yet
implemented.

## Removed upstream in 0.16 (verified live: `-32601`)

| Method                  | Replacement                                          | Bridge action                                       |
| ----------------------- | ---------------------------------------------------- | --------------------------------------------------- |
| `session/steer`         | v4 command/conversation API                          | Dropped the ACP extension + `/steer` slash command  |
| `session/rewind`        | `v4/conversation/fileRewindPreview` + v4 rewind flow | Dropped the ACP extension + `/rewind` slash command |
| `session/rewindCascade` | v4 rewind flow                                       | Dropped the ACP extension                           |

Also absent from the 0.16.9 method enum (source-verified 2026-09-21 — bundle
audit had kept them as candidates or "not planned"): the whole
workspace-defaults/provider cluster — `workspace/readState`,
`workspace/setDefaultMode`, `workspace/setDefaultModel`,
`workspace/setDefaultThoughtLevel`, `workspace/upsertModelProvider`,
`workspace/removeModelProvider`, `workspace/updateProviderRegistry`. The only
`workspace/*` methods left: `readPresentation`, `hooks/trustGrant`,
`updateInteractionPreferences`, `updateModelIoPreferences`,
`updateOffPeakToolPolicy`, `updateDynamicWorkflowPolicy`, `generateText`,
`cancelGenerateText` (`index.ts:3597-3611`).

`session/fork` (branch from checkpoint) is the remaining v3 alternative for
rewind-like UX. The backend still emits `rewind.triggered` /
`checkpoint.created` events, so a client can observe rewinds initiated
elsewhere.

## Deprecated in source (0.16.9 enum comments, wire cases kept)

The protocol enum now labels these `@deprecated` (`index.ts:3573-3645`); wire
cases remain, so calls still work, but plan for the v4 successors:

| Method                         | Source note                                                                                         | Bridge call site                    |
| ------------------------------ | --------------------------------------------------------------------------------------------------- | ----------------------------------- |
| `session/send`                 | Main path converged on v4 `sendText`; only the adapter-attachment fallback branch still consumes    | the turn loop (fine until v4 lands) |
| `session/stop`                 | Host client method deleted (stop converged on the v4 stop command)                                  | `stopBackendTurn` (dual-send)       |
| `session/cancelBackgroundTask` | Replacement: v4 `cancelBackgroundWork`                                                              | `handlers/extensions.ts`            |
| `session/fork`                 | Desktop host client chain deleted; v4 `forkAssistant` (via `forkSessionAtMessage`) is the successor | `handlers/extensions.ts`            |
| `usage/stats`                  | Host consumption moved to `v4/usage/stats`; wire-compat case only                                   | not used                            |
| `session/usage`                | Host moved to `v4/conversation/usage`; slated for removal with `usage/stats`                        | candidate only                      |

## Candidate methods (optional enhancements)

Available in the backend but with no ACP-side counterpart yet. Pick them up
when a concrete ACP/editor need appears. Ranked shortlist in
"Alignment opportunities" below.

| Method                                                                                                                                                                                                                                                                                                                                                          | Purpose                                                                                                                                                   | Current bridge behavior                                                                                                                                                                                                                                                                                                                |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `session/subagents` (`index.ts:1520-1618`)                                                                                                                                                                                                                                                                                                                      | Sub-agent states: `running{status: running\|waiting\|blocked}`, `ended{total, items[{status: success\|failed\|cancelled\|lost}], nextCursor}`             | Sub-agent info is parsed from the `Agent` tool result (`_meta.subagent`); the RPC adds waiting/blocked/lost states for stuck-subagent detection (pairs with the watermark liveness logic in `runEventTurn`)                                                                                                                            |
| `session/events` (`{sessionId, afterSeq?, limit?}`, `index.ts:1667-1674`)                                                                                                                                                                                                                                                                                       | Pull-mode event history                                                                                                                                   | Not used; gap-fill after the drain gate's close-escalation reload (re-subscribe + replay only the missed window), durable audit for `/debug`                                                                                                                                                                                           |
| `session/subscribe` `afterSeq` + `includeSnapshot` (`index.ts:1496-1513`)                                                                                                                                                                                                                                                                                       | Resume the event stream from a seq watermark, optionally with a full state snapshot                                                                       | Not used; crash-safe resubscribe instead of full replay                                                                                                                                                                                                                                                                                |
| `session/usage` / `v4/conversation/usage`                                                                                                                                                                                                                                                                                                                       | Per-session cumulative usage: input/output/reasoning/cache tokens, `modelRequestCount`, `modelErrorCount` (`index.ts:1627-1646`)                          | Per-turn billing usage is now carried on the ACP `session/prompt` result (`usage` + `_meta.zcode.usage`), sourced from `turn.completed`; this RPC remains a candidate for session-cumulative reconciliation (deprecated upstream, see table above)                                                                                     |
| `session/compact` `instructions` + `result.compact` (`index.ts:1829-1853`)                                                                                                                                                                                                                                                                                      | Custom compact instructions; result acks `{state: accepted\|already_running, inputId?, operationId?}`                                                     | Not forwarded — `/compact <focus>` could pass instructions; the backend's own `already_running` ack can backstop the bridge's `autoCompactInFlight` single-flight                                                                                                                                                                      |
| `session/debug` (`index.ts:3571`, `bootstrap/src/zcode-protocol/session-debug.ts`)                                                                                                                                                                                                                                                                              | Per-session debug snapshot accumulated from the live event stream                                                                                         | Not used; `zcode-acp` diagnostics command / `/debug` extension                                                                                                                                                                                                                                                                         |
| `session/list` rich params (`sessionIds` incl. hidden, `includeArchived`, `limit`, `index.ts:1600-1609`)                                                                                                                                                                                                                                                        | Explicit identity lookup, archived sessions                                                                                                               | Not used                                                                                                                                                                                                                                                                                                                               |
| `session/create` extras: `toolAllowlist`/`toolDenylist` (per-session tool face — could move Cron* hiding off process-wide `--disallowed-tools`), `importedHistory` (claudeCode / sharedContext+sha256 provenance), `persistence:"immediate"\|"deferred"`, `titleGenerationEnabled:false` (bridge sets its own titles), `parentSessionId` (`index.ts:1558-1580`) | Session-creation knobs                                                                                                                                    | `toolDenylist` **WIRED (2026-10-26, #340)** on create AND every resume site (`toolDenylistParam`, handlers/session.ts) — see alignment item 10 below. `toolAllowlist`, `importedHistory`, `persistence`, `titleGenerationEnabled`, `parentSessionId` still not forwarded                                                               |
| `mcp/list` `mode:"status"` (`index.ts:686-723`)                                                                                                                                                                                                                                                                                                                 | Status without connecting: per-server `{status, transport, toolCount, failureKind(19-value enum), authorization{authorizationUrl}}`                       | Not used; editor MCP health panel + OAuth start URL without new transport                                                                                                                                                                                                                                                              |
| `process/childProcesses` (3.12.3)                                                                                                                                                                                                                                                                                                                               | List a session's child processes (`{pid, serverName, mcpSource, pluginName?}`, pure memory)                                                               | Not used; potentially useful for background-task diagnostics                                                                                                                                                                                                                                                                           |
| `skills/referenceCatalog`, `plugins/referenceCatalog[WithCategory]` (categorized variant new in 0.16.9)                                                                                                                                                                                                                                                         | Session-scoped FROZEN catalogs — the authoritative per-session view vs the bridge's live disk reads                                                       | Not used; fixes the stale-catalog class of bug (backend freezes discovery at session start)                                                                                                                                                                                                                                            |
| `workspace/readPresentation` (3.12.3)                                                                                                                                                                                                                                                                                                                           | The backend's own view of workspace mode + slash-command list                                                                                             | Not used; cross-check the bridge's disk-based slash discovery for drift                                                                                                                                                                                                                                                                |
| `workflows/*` family (NEW 0.16.9: `list/get/updateMeta/delete/runs/move`, `index.ts:2685-2937, 3618-3625`)                                                                                                                                                                                                                                                      | Session-less management of saved dynamic workflows (`<cwd>/.zcode/workflows/`, project+global scopes), run history with `artifacts`, cross-cwd runs query | **WIRED (2026-09-24, ADR-0029)**: proxied under `/settings/workflows*` + the local `/workflows` slash listing; availability is the remote `/client/configs` verdict (`src/config/workflow-gate.ts`), and `v4/command startSavedWorkflow`/`resumeWorkflowRun` + the `workflowRun*` queries are wired with it (see the v4 section below) |
| `provider/testModelConnectivity` (3.12.3)                                                                                                                                                                                                                                                                                                                       | Probe a provider/model endpoint                                                                                                                           | Not used; model availability comes from the `session/create` response                                                                                                                                                                                                                                                                  |
| `runtime/capabilities` (3.12.3; returns `{independentPlanState:true}`)                                                                                                                                                                                                                                                                                          | Trivial capability handshake                                                                                                                              | Not used; cheap preflight for a `zcode-acp doctor` command                                                                                                                                                                                                                                                                             |
| `interaction/providerRuntimeHeadersCancelled` notification (`index.ts:336, 2396-2406`)                                                                                                                                                                                                                                                                          | Backend cancels a pending runtime-headers refresh (workspace/session/requestId scoped)                                                                    | Moot by design: the bridge answers the ask at frame ARRIVAL (`providerRuntimeHeadersResponder`), so nothing is ever pending to cancel — received, logged, acknowledged (client.ts)                                                                                                                                                     |
| `workspace/generateText` / `workspace/cancelGenerateText` (0.16.5)                                                                                                                                                                                                                                                                                              | Workspace-scoped one-shot text generation                                                                                                                 | Not used; no ACP counterpart                                                                                                                                                                                                                                                                                                           |
| `workspace/updateInteractionPreferences` / `workspace/updateModelIoPreferences`                                                                                                                                                                                                                                                                                 | Client preference updates                                                                                                                                 | Not used                                                                                                                                                                                                                                                                                                                               |
| `offPeak/{create,list}`, `workspace/updateOffPeakToolPolicy` (3.12.3)                                                                                                                                                                                                                                                                                           | Off-peak (discounted-hours) task family                                                                                                                   | Not used; `session/send` carries the matching `offPeakTaskId`/`offPeakRunType` params — candidate if a client wants to schedule discounted-hours runs. Off-peak tools are fail-closed at the protocol layer with three unlock channels (per-session param OR'd, process policy method, `offPeakPort` injection)                        |
| `automation/{create,update,list,delete,checkTaskBinding}` (3.12.3)                                                                                                                                                                                                                                                                                              | Scheduled (cron) task family — served by the host over `automation/*` requests                                                                            | Not planned (see below)                                                                                                                                                                                                                                                                                                                |
| `plugins/{list,setEnabled,overview,install,uninstall,update,cancelOperation,restoreBuiltin,configure,resetConfig,validate,describe}` + `plugins/marketplace/{add,remove,update}` (3.12.3)                                                                                                                                                                       | Full plugin management + marketplace family                                                                                                               | Not used — **compat watchpoint**: if upstream moves plugin distribution to the marketplace, the bridge's disk-based discovery (`config/plugin-commands.ts`) may go stale                                                                                                                                                               |

### `session/send` params (0.16.9-verified, `index.ts:1730-1768`)

Actual field list: `sessionId, modelSelection, modelExecution, inputId, queryId,
content, attachments, browserAmbientContext, expectedRevision,
expectedProviderRevision, automationId, offPeakTaskId, offPeakRunType,
toolDenylist`. Not forwarded by the bridge today:

- `modelSelection` — per-message model override `{providerId, modelId,
options:{reasoningLevel?}}` (`packages/shared/src/model-selection.ts`); the
  previously-listed `runtimeModel` does NOT exist in 0.16.9 (bundle-audit
  error). Enables per-turn model switching without a `session/setModel`
  round-trip.
- `modelExecution` — requires `modelSelection` (superRefine); carries per-turn
  credentials `requestAuth:{apiKey?, headers?}` plus sub-agent policy
  (`subagents:{foregroundModel, background}`) and
  `memoryExtraction:"skip"`. Complements `answerProviderRuntimeHeaders`.
- `toolDenylist` — per-message tool deny list.
- `browserAmbientContext` — browser context for the turn.
- `expectedRevision` / `expectedProviderRevision` — optimistic concurrency
  guards. (`expectedModelRuntimeRevision`, previously listed, does not exist.)
- `automationId` / `offPeakTaskId` / `offPeakRunType` — scheduled/off-peak tasks.

### Event vocabulary (0.16.9 envelope union — exactly 25 types, `index.ts:1100-1126`)

`session.created`, `session.resumed`, `session.updated`, `session.titleUpdated`,
`session.closed`, `turn.started`, `turn.steerQueued`, `turn.steerDrained`,
`turn.completed`, `turn.failed`, `message.upserted`, `message.removed`,
`part.started`, `part.delta`, `part.upserted`, `part.removed`,
`model.streaming`, `tool.updated`, `permission.requested`,
`permission.resolved`, `userInput.requested`, `userInput.resolved`,
`checkpoint.created`, `rewind.triggered`, `streamRecovery.updated`.

Notes per type (the ones with known bridge relevance):

| Event                                                                    | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `session.titleUpdated`                                                   | **Wired** — `SessionTitleListener` adopts `generated`/`custom` pushes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `message.upserted` / `message.removed`                                   | Message-granular upsert/remove; the projection differ reconciles instead                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `part.started` / `part.delta` / `part.upserted` / `part.removed`         | Message-PART granular streaming (the v4 conversation model on the v3 envelope)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `permission.requested` / `permission.resolved`                           | Interaction lifecycle OBSERVER events; the bridge serves the request methods                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `userInput.requested` / `userInput.resolved`                             | Same, for user-input interactions                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `checkpoint.created` / `rewind.triggered`                                | Checkpoint + rewind lifecycle (rewinds initiated elsewhere are observable)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `streamRecovery.updated`                                                 | Stream recovery progress — payload is an untyped `jsonObjectSchema` upstream; useful for the replay/gap-fill path                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `turn.started` payload extras (`index.ts:1168-1186`)                     | `executionKind:"agent"\|"controlOnly"` (controlOnly = no model turn — the bridge's own boot-resume ack could be classified by this instead of text-matching), `foregroundExecutionId` (feeds the precise v4 stop), `backgroundSource`, `intent`, `originMeta`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `turn.steerQueued` / `turn.steerDrained` payloads (`index.ts:1191-1229`) | Queue length, `commandKind`, `delivery`, `targetTurnId`, drained `injectedMessageIds`. Steer is REACHABLE again since `_session/steering` (#352, `v4/command` sendText). **Drain echo WIRED (2026-11-02)**: `turn.steerDrained` mirrors every drained input (a persisted USER message upstream, `persistUserPrompt` at drain) to the clients as `user_message_chunk` (`echoSteeredInputs`, io.ts) — from the turn loop while live, from BackgroundTaskListener in the no-turn-loop window (pendingTurns-gated so the two paths never double-echo), EXCLUDING steering clients (`steerEchoSuppressedRoots`: martty's Send Now cell renders the text locally — verified in martty source, `steer_ext_deferred` keeps the cell on injected/startedNewTurn — an unconditional echo would double-render there). Residual: `turn.steerQueued` still only feeds the steer-swallow guard — no live "queued behind running turn, position N" indicator |
| `turn.completed` `resultType` + `cacheStats` (`index.ts:1230-1261`)      | `resultType: success\|cancelled\|error_max_turns\|error_max_budget\|error_during_execution\|error_max_tool_calls`; `cacheStats{totalMessages, cachedMessages, lastCacheHit, cacheReadTokens?}` — rich terminal lines + cache-health visibility                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `turn.failed` `turnPhase` (`index.ts:1262-1269`)                         | Failure phase string for better triage                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `model.streaming` kinds (`index.ts:987-1014`)                            | 13 kinds incl. `reasoning_*` deltas — relevant if thinking streams are ever surfaced directly                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `session.updated` with `state.updated` mutation reasons                  | Compact terminal state IS observable here: `session_compacted` / `session_compact_cancelled` / `session_compact_failed` (source: `server-operations.ts:2082-2119`) — WIRED: the bridge records the reason (`onCompactOutcome`) and `compact()` reports real failure instead of assuming success from the RPC ack                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

**Corrected 2026-09-21 (source)**: `rewind.started` / `rewind.failed` /
`rewind.completed`, `turn.attachments.resolved`, `usage.delta`, and
`turn.terminal` are NOT in the 0.16.9 union — bundle-audit false positives;
rows removed.

Unknown event types fall through the translator's else-chain untranslated and
silently — new backend events never produce noise or errors, so additions
here are informational, not blocking.

Not on this stream (verified live 2026-09-20, 3.14.0): `workflow.lifecycle`
arrives on `v4/telemetry/event`, and `sess_dwf-*` workflow child sessions push
their own turn/tool events on `computer-use/operation-event`; neither is a
`session/event` type. The bridge ignores both channels today — the workflow
observability design (ADR-0024) taps them narrowly and re-attributes child
events to the parent session.

### CLI→host notifications (bridge IS the host — currently ignored)

`startup/storageState` (DB phases checking/waiting_for_lock/migrating/
committing/ready/failed — could drive a real "backend starting" indicator;
control frames `startup/storagePath|storagePrepared|storagePathReady`),
`process/mcpTelemetry` (process_start/process_crash/session_startup/memory),
`process/mcpResourceSamples` (5-min MCP RSS/CPU), `process/toolExecResource`
(bash completion facts), `process/resourceSample`,
`plugins/operationProgress` (`index.ts:334-451, 3696-3713`).

## v4 protocol family (strategic)

0.16 ships a parallel **v4** API used by the desktop client, alongside the v3
`session/*` surface this bridge speaks. Full method table:
`packages/shared/src/zcode-protocol-v4/transport.ts:307-359` (larger than the
list below — see source for the authoritative set).

`v4/connection/flow`, `v4/controller/{subscribe,resync,unsubscribe}`,
`v4/conversation/{subscribe,resync,unsubscribe,rowsRange,plans,fileChanges,
fileRewindPreview,usage,attachmentRead,attachmentStat,frame,backgroundBashOutput,
workflowRunEvents,workflowRuns,workflowRunArtifacts,workflowRunArtifactData,
workflowRunArtifactRead,workflowRunWorkspace,workflowRunNodeResult}`,
`v4/attachment/{begin,chunk,commit,abort,read,previewSource}` (≤512KiB
chunks), `v4/usage/stats`, `v4/conversation/usage`, `v4/commands/query`
(idempotency probe), `v4/command`, `v4/command_fact`,
`v4/shared_context_import`, `v4/telemetry/event`, `v4/telemetry/local-ttft`,
`v4/cua/permission-observation`, `v4/fork_start_failure`.

Topic model (`transport.ts:83-161`): subscribe with
`{topic, base:{logEpoch, seq}, visibility}` → ACK
`{subscriptionId, mode: snapshot|resume, logEpoch}`; frames are `(fromSeq,
toSeq]` deltas — the watermark/CAS vocabulary row-targeting commands require
(`baseRevision` + `baseLogEpoch`, `command.ts:293-317`).

The bridge already speaks `v4/command` (the dual stop), and since 2026-09-24
also `startSavedWorkflow` / `resumeWorkflowRun` (Settings API launch routes,
ADR-0029 — the ack is terminal, awaited via `request()`) plus the seven
`v4/conversation/workflowRun*` read queries (run progress poller + run-detail
routes). The launch consent is the API call itself (upstream skips the
permission popup for hub clicks). Its payload union
(`command.ts:43-244`) is a single-method stepping stone to
rewind/edit-turn/feedback/queue UX over ACP without implementing the v4
subscription mesh: `sendText (requestedDelivery startNow|queue|guide,
heldQueueDisposition)`, `stop (expectedForegroundExecutionId — obtainable
from `turn.started`; the CLI uses it to reject late stops that would kill a
newer unrelated execution)`, `compact`, `forkAssistant`, `applyFileRewind`,
`editUserQuery`, `retryTurn`, `setAssistantFeedback`, queue ops
(`sendQueuedNow`, `editQueueItem`, `reorderQueueItem`, `deleteQueueItem`,
`setAutoDrain`), `resolveInteraction`, `snoozeInteractionAutoResolution`,
`switchModelConfig`, `switchCollaborationMode (build|edit|plan|yolo)`,
`pauseGoal`/`resumeGoal`, `cancelBackgroundWork`, workflow ops
(`startSavedWorkflow`, `resumeWorkflowRun`, `amendWorkflowRunSettings`),
`renameSession`, `deleteSession`, `discardSharedContext`.

Hook trust is also v4 now: `respondWorkspaceHookReview` /
`toggleWorkspaceHookReviewItem` / `revokeWorkspaceHookTrust` /
`requestWorkspaceHookReview` (`command.ts:186-200`). The v3
`workspace/hooks/trustGrant` is CLI-HOSTED (host→CLI; the CLI's dispatch
handles it — `bootstrap/src/zcode-protocol/server.ts:607-625`), so the bridge
will never RECEIVE it (previous BACKLOG framing was wrong).

## Not planned (client/config layer)

These methods belong to the desktop client or workspace configuration layer and
have no ACP equivalent. Listed for completeness only — the bridge does not
intend to surface them.

`automation/*` (scheduled tasks), `usage/stats`, `workspace/generateText`,
`workspace/cancelGenerateText`, `mcp/list` (connect mode), `plugins/*` (the
bridge reads plugin commands from disk instead).

**Automation tool gating, corrected against source (2026-09-21)**: there is NO
backend env gate — `ZCODE_ENABLE_AUTOMATION_TOOLS` exists only in the bridge
(`src/backend/resolve.ts`). The backend registers `CronCreate/CronList/
CronUpdate/CronDelete` (+ `CronPauseSelf` since 0.17.1 — see the 3.17.1
audit entry) whenever an `automationPort` is injected
(`core/src/runtime/helpers/runtime-tools.ts:66`), and the legacy protocol
server injects one for every session create
(`server-operations.ts:3370`) — so the backend ALWAYS registers them in
app-server mode. Opting out is entirely the bridge's per-session
`toolDenylist` on create/resume (the `--disallowed-tools` argv flag is parsed
but NOT consumed on the app-server path — #340, alignment item 10). Bonus:
`AUTOMATION_MUTATION_TOOL_NAMES = [CronCreate, CronUpdate, CronDelete]` gets
special turn-loop treatment (`turn-loop-state.ts:23`; upstream keeps
`CronPauseSelf` OUT of it by design).

## Alignment opportunities (2026-09-21, source-verified — ranked)

Status markers updated after the 2026-09-21 implementation pass. Details and
`file:line` in `.zcode/scratch/alignment-protocol.md`.

1. ~~**Precise ESC**~~ **WIRED (already present)** — `stopBackendTurn`
   already captures `foregroundExecutionId` from `turn.started` and sends it
   in the v4 stop, with a compaction guard for never-started turns; the
   source pass only corrected the outdated comment.
2. ~~**`/compact <focus>`**~~ **WIRED** — instructions forwarded (trimmed);
   `already_running` ack surfaced; falls through to the same lock wait.
3. ~~**Real compact failure reporting**~~ **WIRED** — `state.updated`
   reasons (`session_compact_failed`/`_cancelled`) recorded via
   `ZcodeBackend.onCompactOutcome` → `server.compactOutcomes`; compact()
   reports `__compactFailed` (slash + auto-compact paths); usage refresh
   suppressed on failure. Regression tests: `tests/compact-outcome.test.ts`.
   Bonus fix from the same source pass: `waitForTurnIdle`'s lock probe now
   matches 0.16.9's "A prompt is already running" wording (previously only
   the 0.16.5 "prompt is running" substring — on 0.16.9 every probe fell to
   the NON-LOCK branch and relied on the 30s grace).
4. ~~**Drain-gate simplification**~~ **WIRED (behavior-adaptive,
   2026-09-21)** — `server.observedSendBusyReject`: once this backend
   process has rejected a send with -32010 "A prompt is already running for
   this session" (code AND message — -32010 is shared by unrelated errors),
   the drain gate's pre-send poll (and its close-escalation) is skipped and
   the send busy-retry loop is the single authority. Parity kept: one-shot
   queued note on busy waits, post-accept differ re-baseline
   (`sendAttempt > 1` ⇒ the abandoned turn unwound during our retries).
   Backends that never showed the rejection keep the full legacy gate.
   Regression tests: `tests/drain-gate-fast-path.test.ts`.
5. ~~**`session/subagents`** + **`session/events` afterSeq**~~ **WIRED
   (2026-09-21)** — sub-agent status text lines during silent phases: the
   stall-reconcile probe polls `session/subagents` and surfaces roster
   CHANGES as one-line `agent_message_chunk` updates (running/waiting/blocked
   - a one-shot ended summary with failed/cancelled counts; best-effort,
     -32601 backends are silent). Gap-fill landed via the ALREADY-WIRED
     subscribe channel instead of the pull RPC: `resubscribe` consumes the
     missed window the backend returns IN the subscribe response (`events`,
     seq-ordered, deduped against the watermark), and the initial `subscribe`
     now OMITS `afterSeq` — the old explicit `afterSeq: 0` made the backend
     materialize the FULL event log into a response the bridge discarded,
     every turn. `session/events` itself stays a `/debug`-only candidate.
     Regression tests: `tests/subagent-status.test.ts`,
     `tests/resubscribe-gap-fill.test.ts`.
6. ~~**`mcp/list mode:"status"`**~~ **WIRED (2026-09-21)** — `/mcp` upgraded
   to a live health panel (per-server `name · status · N tools ·
failureKind`, OAuth `authorizationUrl` indented beneath its server; any
   RPC failure falls back to the local-discovery card). Regression tests:
   `tests/mcp-health.test.ts`.
7. ~~**Retire `session/updateRuntimeModelConfig`**~~ **DONE** — the ACP
   extension method and handler were removed (absent from the 0.16.9 enum,
   every call answered -32601); `setModel` + `applyModelSwitch` cover the
   path on all builds.
8. ~~**Cancel stale header answerers**~~ **DONE (minimal)** — the responder
   answers at frame arrival, so nothing is ever pending;
   `interaction/providerRuntimeHeadersCancelled` is now logged-and-acked
   instead of silently ignored.
9. ~~**`turn.completed` `resultType`/`cacheStats`**~~ **WIRED (2026-09-21)** —
   one turn-end status line per reply (agent_message_chunk, distinct
   messageId): success renders prompt-cache stats (`cache N/M messages ·
cache-read tokens`), non-success resultTypes surface verbatim as a
   warning line. Regression tests: `tests/turn-info-line.test.ts`.
10. ~~**Per-session `toolDenylist` at create/resume**~~ **WIRED (2026-10-26,
    #340)** — the merged `ZCODE_DISALLOWED_TOOLS` + Cron* default list rides
    session/create and every session/resume site as `toolDenylist`
    (`toolDenylistParam`, handlers/session.ts; the array form is
    `disallowedToolList` in backend/resolve.ts). Root cause from source: the
    app-server command path PARSES `--disallowed-tools` but never consumes it
    (`cli/src/run.ts` hands `toolDisallowlist` to `runPrompt`/`runTuiCommand`
    only; `runZCodeProtocolCommand` takes none), so the argv flag the bridge
    had passed since #190 was a no-op and every "disallowed" tool reached the
    model. The backend projects the param onto
    `runtimeConfig.toolDisallowlist` (`server-operations.ts` createRecord,
    shared by create and resume — a registry-level removal). Compat: a
    pre-toolDenylist strict schema rejects the key → drop + one retry, verdict
    pinned per backend generation (`server.toolDenylistRejected`, reset on
    respawn), warned once. The argv flag stays (harmless; a future CLI may
    wire it). NOT sent on session/send: the per-turn list is a
    provider-visibility hint only, and a turn list holding every Cron
    mutation tool is upstream's "automation turn" signal
    (`isAutomationMutationRestrictedTurn`) which ordinary prompts must not
    spoof. Residual: `session/fork` has no tool-face field and
    `registerForkedSession`'s `inherit` copies memory/toolSearch/shell but
    NOT the tool lists, so a fork runs without the policy until its next
    resume (upstream gap, also hits the desktop). `toolAllowlist` (an
    allow-list env var) is a reasonable follow-up — same two sites,
    `session/send` rejects it. Regression tests: `tests/tool-denylist.test.ts`.
11. **v4/command channel** as the single implementation surface for
    rewind/edit/feedback/queue UX later. The steer half landed (#352):
    `_session/steering` → `sendText requestedDelivery guide|queue` (src/handlers/steering.ts).
    PENDING: rewind/edit-turn/feedback/queue UX.

## Supported backend floor and legacy cleanup (2026-12-25)

The bridge now supports **ZCode >= 4.0.0** only (user decision, 2026-12-25).
Removed old-backend (< 4.0.0) compatibility branches, verified against the
v4.2.0 source (`~/Develop/NoBackup/ZCode`, commit `82a618d4`): AUDITED pins
for 3.18.0/3.18.2 (4.0.0+ pins stay), `REWIND_BUNDLE_FLOOR` /
`rewindBundleSupported`, `CLIENT_SIGNING_BUNDLE_FLOOR` (client-signing shape
gate is now unconditional), the `desktopBundleAtLeast("4.0.0")`
`agentAlwaysBackgroundEnabled` gate, session-create/resume compat switches
(`rejectsModeGuarded`, `workflowModeOnWire` / `rejectsPolicyModeKey`,
`toolDenylistRejected` / `rejectsToolDenylistKey`, `rejectsMcpServersParam`,
`observedSendBusyReject` / `drainBackendAfterCancel` drain gate), the
pre-3.18 `info.id` pass-through in `normalizeWireMessages`, payload-carried
`turnId` fallbacks, the `workspace/updateProviderRegistry` and
`provider/updateAccountConfig` -32601 no-op fallbacks, old `-32601`/no-v4-face
comment fallbacks, `neutralizeSlashText`, and the `provider-registry.ts`
builder behind the removed push (`buildModelElement` moved into
`runtime-model.ts`). `ensureBackend` warns once when the installed desktop
bundle is older than 4.0.0 and continues best-effort. What the drain gate's
removal KEPT (review 2026-12-25): the differ re-baseline after an accepted
send behind a recent cancel — the legacy prompt lock covers legacy-sent turns
alone, so a send behind the stop of a v4-started turn is accepted at once
while that turn's finalisation still lands (`runOneTurn`).
The `enc:v1:` credential read path is **kept**: v4.2.0 still carries the
legacy cipher and migration (`systemCredentialCipher.ts:32,177-210,524-534`,
`bridge.ts:48`). Tests: `tests/drain-gate-fast-path.test.ts` rewritten for
4.x whole-turn busy semantics; `tests/account-provider.test.ts` signing
fixtures updated to shaped keys.

## Verification method

The bundled CLI is minified, so a literal `grep "session/rewind"` returns 0
hits even when the method is fully supported — and vice versa, string absence
proves nothing. To audit reliably:

```sh
cd /Applications/ZCode.app/Contents/Resources/glm
# 1. Extract the RPC dispatch switch (all `case XX.method:` labels).
#    The `default:` branch throws -32601, so a method with no case is gone.
python3 - <<'EOF'
import re
src = open('zcode.cjs', encoding='utf-8', errors='replace').read()
i = src.find('case rr.sessionCreate')
start = src.rfind('switch', 0, i)
cases = re.findall(r'case (?:rr|Pc)\.([a-zA-Z]+)', src[start:start+20000])
print(' '.join(dict.fromkeys(cases)))
EOF
# 2. Confirm with a live call — the envelope has NO `jsonrpc` field:
#    {"id":1,"method":"session/steer","params":{...}} → -32601 means removed.
```

Never conclude a method was removed from a single string-literal search; a
missing dispatch case plus a live `-32601` is the proof. With the open-source
checkout available, prefer reading `packages/shared/src/zcode-protocol/index.ts`

- the dispatch switch in
  `apps/zcode-cli/packages/bootstrap/src/zcode-protocol/server.ts` first; fall
  back to this method only for released versions newer than the checkout.
