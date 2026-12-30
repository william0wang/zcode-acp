# Agent Instructions

## Project overview

**zcode-acp-server** — a Node.js bridge that connects the ZCode agent backend
(`zcode app-server --stdio`) to any ACP-compatible editor (Zed, JetBrains, …)
via JSON-RPC over stdio. Translates ACP protocol requests into ZCode session
methods and streams events back as ACP `session/update` notifications.

## Related project directories (one product family, this machine)

| Path                               | What it is                                                                                                                                                                                                                                               |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `~/Develop/tools/zcode-acp-server` | This bridge — the coordinator                                                                                                                                                                                                                            |
| `~/Develop/tools/zcode-acp-app`    | The mobile app (npm package `zcode-acp-remote`). Its cross-repo requirement specs + ADRs live in that repo's `.zcode/docs/` (e.g. `workflow-parity-backend-requirements.md`, `push-backend-requirements.md`) — read specs from there, not from this repo |
| `~/Develop/tools/zcode-acp-martty` | Retired Martty TUI source (no longer a dependency; the desktop app replaced it)                                                                                                                                                                          |
| `~/Develop/NoBackup/ZCode`         | Open-source ZCode upstream (see the next section)                                                                                                                                                                                                        |

## ZCode upstream source (open-sourced 2026-09)

ZCode went open source (Apache-2.0): a local checkout lives at
`~/Develop/NoBackup/ZCode` (remote `github.com/zai-org/ZCode`; checkout synced
to source root **v4.2.0** — commit `82a618d4`, one sync commit on 2026-12-07,
audited 2026-12-08 — see docs/BACKLOG.md). The bridge runs
desktop **4.2.4** (build `4.2.4.14551`, installed 2026-12-30 and
bundle-audited 2026-12-30; the CLI self-reports 0.18.4; `zcode.cjs` sha256
`7da17e0b…`, matching the catalog-probe pin in
`src/config/deferred-probe-capability.ts`; the 4.2.3 pin and earlier stay for rollbacks). The 3.18.x audit found the protocol surface purely additive EXCEPT
that ADR-0031's "no physical delete path" premise is gone: upstream added a
v4-only permanent-deletion face
(`storage/sessionData/*`, `bootstrap/src/zcode-protocol/session-data/
permanent-deletion.ts`; follow-up in #371), AND its credential store
migrated to `enc:v2:os` OS-keyring encryption (the 2026-11-12 outage — see
the credential-store Gotcha below; fixed in 0.84.0, #374). The Gotchas below were written
against 0.16.9 and re-verified file-by-file at the 0.17.0 audits
(2026-10-19/20), the 3.17.1 audit (2026-11-02 — all invariants held; one
bridge fix: `CronPauseSelf` joined the default tool denylist), the
3.17.2/3.18.0 audit (2026-11-11 — all invariants held), the live
3.18.0 credential-migration incident (2026-11-12), and the 3.18.1/3.18.2
audit (2026-11-14 — protocol schema byte-identical both hops; 3.18.1 is
telemetry-only, 3.18.2 adds host-only credential features and a Start-Plan
identity split, neither touches the bridge's wires), and the 4.0.0 audit
(2026-11-24 — protocol purely additive again; ONE default behavior change,
Agent calls always in the background, plus two new host handshakes — see the
two 4.0 Gotchas below), and the v4.2.0 source sync (2026-12-08 — the V3
schema byte-identical, everything else additive; four bridge items aligned —
see the 4.2 Gotchas below), and the 4.2.0 bundle audit (2026-12-09 — no
protocol drift; the missing pin and the Bun-host interpreter gate of the
catalog probe, see the Gotcha after the #491 one), and the 4.2.1 bundle
audit (2026-12-16 — bundle-only, no source tag yet; no protocol drift,
pin added), and the 4.2.3 bundle audit (2026-12-30 — bundle-only, source
still at v4.2.0; no protocol drift, pin added), and the 4.2.4 bundle
audit (2026-12-30 — bundle-only, source still at v4.2.0; no protocol drift,
pin added); the bundle
recipe in docs/BACKLOG.md "Verification method" remains the way to re-prove a
note against the binary. The agent runtime is under `apps/zcode-cli/packages/core/`;
`packages/zcode-server-cli` is only a thin CLI shell. **Read the source BEFORE
probing or reverse-engineering the bundled CLI** — every "verified against
app-server" note in Gotchas below predates it and now has an authoritative
reference. Key map:

- `packages/shared/src/zcode-protocol/index.ts` — the full RPC schema: method
  enums, request/response zod shapes, server→client requests, event union
  (this is what `zcode.cjs` minifies; `docs/BACKLOG.md` audits against it)
- `apps/zcode-cli/packages/bootstrap/src/zcode-protocol/` — the
  `zcode app-server` protocol server (`server-operations.ts`, `validation.ts`);
  `packages/zcode-server-cli/` is the SSH Source Server shell, not the
  app-server
- `packages/server/` + `packages/services/` — session/turn/provider runtime
- `packages/client/` — what the official client sends and expects
- `packages/provider/` / `packages/provider-node/` — provider registry &
  entitlement
- `packages/desktop/` — the Electron host (provider env injection, TCC, v4)

**Supported backend floor: ZCode >= 4.0.0** (user decision, 2026-12-25).
Compatibility branches for older backends (pre-4.0.0 bundle pins, schema-key
retries, payload-carried `turnId`, `-32601` fallbacks, the drain gate) were
removed; `ensureBackend` warns once when the installed bundle is older than
4.0.0 and continues best-effort. `AUDITED` pins 4.0.0+ only.

**On every backend version bump**: `git -C ~/Develop/NoBackup/ZCode pull` (or
fetch the matching tag), re-read `packages/shared/src/zcode-protocol/index.ts`
for schema drift, and diff the behaviors Gotchas depends on (stop, provider
bootstrap, runtime headers, compact, setModel strictness) against the source
instead of the binary. Update `docs/BACKLOG.md` and the Gotchas bullets from
source evidence (`file:line`), not bundle probes. The 3.14.3 commit was
REWRITTEN upstream (2026-09-28: `328c1a0` → `29628c9`, same release; workflow
runtime internals + bundled skills only — every protocol surface the Gotchas
cite was byte-identical), so a non-fast-forward `pull` there means re-align
with `git reset --hard origin/main`, not a local divergence.

## Commands

| Task                        | Command                               |
| --------------------------- | ------------------------------------- |
| Build                       | `pnpm build`                          |
| Typecheck                   | `pnpm typecheck`                      |
| Test (all)                  | `pnpm test`                           |
| Test (single file)          | `npx vitest run tests/<file>.test.ts` |
| Lint                        | `pnpm lint`                           |
| Format (changed files only) | `pnpm prettier --write <path>`        |
| Smoke test                  | `pnpm smoke`                          |

**Package manager**: pnpm. **Node**: >=24. **Module system**: ESM (`"type": "module"`).

**Release**: the release process is written in ONE place —
`.zcode/docs/releasing-runbook.md` (gitignored, internal). Before any release
work, read it and follow its steps in order; never skip, reorder or improvise
a step, and never restate the steps here.

## Architecture

```
src/
├── index.ts              Entry point — wires server to stdio ACP stream
├── server.ts             ZcodeAcpServer — shared state + handler registration
├── backend/              Backend subprocess layer (ADR-0023 BackendAdapter seam)
│   ├── adapter.ts        BackendKind + capability table (single gate source), BackendAdapter interface
│   ├── jsonrpc-child.ts  Shared stdio JSON-RPC transport (read-loop mux, watchdog, dialect hooks)
│   ├── client.ts         ZcodeBackend — zcode dialect (bare frames, arrival responders)
│   ├── credentials.ts    Reads ~/.zcode/v2/config.json for GLM API key
│   ├── keyring.ts        The OS-keyring entry opener (the one home of the platform rule)
│   ├── keyring-read.ts   Shebang helper a compiled executable runs to read that entry
│   ├── listener.ts       EventStreamListener — subscribes to session/events
│   └── types.ts          ZCode protocol types
├── handlers/             ACP method handlers
│   ├── session.ts        session/new, session/prompt (turn loop), load, resume
│   ├── session-lifecycle.ts  Shared close/archive/unarchive/set_title cores and
│   │                     the archived filter of session/list (both faces)
│   ├── slash.ts          Slash-command interception (/compact, /mcp, etc.)
│   ├── account.ts        plan quota pipeline behind quota/status (both faces) + hub /api/quota
│   ├── extensions.ts     ZCode extensions (fork, compact, goal, model, mode, …)
│   ├── compaction.ts     compaction_update lifecycle for both faces (begin / settle / fail)
│   ├── dispatch.ts       InternalEvent → ACP session/update dispatch
│   ├── replay.ts         Tail replay: load limit, _zcode/session/load_earlier pagination (V2)
│   ├── io.ts             Client notification helpers
│   └── server-requests.ts  Server→client requests (permission, elicitation)
├── config/               Discovery + runtime config
│   ├── plugin-commands.ts  Load plugin commands from ~/.zcode/cli/
│   ├── skill-discovery.ts  Discover Skills from filesystem
│   ├── mcp-discovery.ts    Discover MCP servers from config + plugins
│   ├── auto-compact.ts     Threshold-based auto-compaction
│   ├── options.ts          Config options (model/mode/thought dropdowns)
│   ├── user-config.ts      Global user config (~/.config/zcode-acp/config.json)
│   └── runtime-model.ts    Model switching overlay
├── translators/          ZCode event → ACP translation
│   ├── event-translator.ts  Stream event → InternalEvent
│   ├── projection-differ.ts  Snapshot diff for turn-completion reconciliation
│   └── tool-helpers.ts       Diff builder, location extractor
├── interaction/          Permission, ExitPlanMode, AskUserQuestion handling
├── v2/                   The ACP V2 face (ADR-0039): one app per protocol
│   │                    version over the SAME session engine; a connection's
│   │                    face is fixed by its initialize (index.ts router)
│   ├── app.ts           V2 method surface — shared handlers behind V2 answers
│   ├── initialize.ts     Face declaration (only what a product client calls)
│   ├── project.ts        V1-shaped client messages → V2 wire (update/request)
│   ├── session.ts       new/prompt/cancel/close/set_config_option, holders
│   ├── resume.ts        V2 replay contract over the shared load path
│   ├── ops.ts           list/archive/unarchive/fork (V2 face completeness)
│   ├── queue.ts          v4 conversation tracker — merged per-session state,
│   │                    CAS watermark, drain nudge (single queue source)
│   ├── commands.ts       v4/command sender — one envelope, CAS retry, typed
│   │                    errors carrying upstream reasonCode
│   ├── tools.ts          The private `_zcode/*` surface + `_zcode/queue_changed`
│   ├── background.ts     V2 background items: terminals, tool calls, subagents
│   ├── child-mirror.ts   Subagent child transcript via the child's v4 topic
│   ├── orphan.ts         Backend-owned turns through the shared turn loop
│   ├── state.ts          V2 state store — phase derived from engine facts,
│   │                    state_update snapshots, loading progress
│   └── prompt-keys.ts    session/prompt idempotency keys (durable JSON store)
├── archive-store.ts      Archive flag per backend session (session/list filter
│                         + hub heartbeat + /sessions honor it; durable store)
├── remote/               Remote access (opt-in via ZCODE_ACP_REMOTE=1)
│   ├── broadcast.ts      ClientRegistry + broadcast proxy (notify fan-out, request first-wins, per-connection session caps)
│   ├── client-handle.ts  Per-connection V2 ClientHandle (face identity, holders)
│   ├── config.ts         ENV parsing (gate, mandatory token, hub/bridge ports)
│   ├── endpoint.ts       Loopback ACP endpoint + hub registration heartbeat
│   ├── file-endpoint.ts  Read-only /fs/list + /fs/file, session-root scoped (ADR-0004)
│   ├── session-archive-endpoint.ts  POST archive|unarchive, any-bridge flag flip
│   └── hub-server.ts     Hub daemon: auth, discovery, byte-level proxy (ACP WS + /fs files), ?probe=1 liveness
├── quota/                Combined quota's sections: GLM Coding Plan usage API client (/quota command),
│                         Opencode Go, Ollama Cloud, Start Plan; antigravity.ts = the engine's limits
├── push/                 Offline WeCom push (spec: zcode-acp-app
│                         .zcode/docs/push-backend-requirements.md; channel
│                         decision ADR-0010 there): config.ts = the single
│                         ACTIVE predicate (enabled && corpId/agentId/secret),
│                         wecom.ts = zero-dep HTTP client (token cache +
│                         40014/42001 one-retry), push.ts = pushIfOffline
│                         dispatch (fires only at clients.size === 0) and the
│                         §6 interaction-hold predicate
├── engines/              The engine registry and what every engine shares (ADR-0040)
│   ├── registry.ts        EngineProfile + loadEngineRegistry: zcode, antigravity, pi, dsh, custom:<id>;
│   │                      `shortName` = the engine's `/engine:<name>` command
│   ├── capabilities.ts    Capability Contract: what an upstream's `initialize` declares (the relay's single gate)
│   ├── custom-config.ts   `backends.custom` read-modify-write under the config lock
│   ├── probe.ts           One throwaway `initialize` per engine: ready / warning (-32000) / error
│   ├── agents-command.ts  `zcode-acp agents`: engine table + paste-ready editor entries (never writes editor config)
│   └── pi/                The pi Engine Adapter (ADR-0042): ACP v1 over stdio ↔ pi's JSONL RPC
│       ├── adapter-main.ts  Entry the registry launches (process.execPath + this file)
│       ├── agent.ts        ACP surface: one ACP session = one pi child, prompt queue, permission asks
│       ├── turn.ts         pi events → ACP updates; a turn ends only at `agent_settled`
│       ├── sessions.ts     pi's session files (its RPC has no list/delete): listing + title, findExecutable
│       ├── options.ts      model / pi-mode / thinking-level selects, the command list
│       ├── mode-file.ts    The mode's hand-off to a child: one temp file per child, gone with it
│       ├── rpc.ts          PiRpcProcess: strict-LF framing on bytes, request ids, orderly close
│       └── bridge-extension.ts  Loaded into every pi child: MCP servers from ZCODE_ACP_PI_MCPS, the
│       │                    pi modes (tool gate, plan's tool list + prompt section), title generation
├── relay/                The Relay Bridge (ADR-0040): every non-ZCode engine behind both faces
│   ├── server.ts          AcpRelayServer: upstream link, Bridge Queue, state synthesis, the V1 + V2 apps
│   ├── run.ts             `zcode-acp serve|server --backend <kind>`; relayRouter; the hosted idle exit
│   ├── queue.ts           Bridge Queue: one upstream prompt at a time; each job settles a V1 answer
│   ├── upstream.ts        AcpUpstream over JsonRpcChild — NOT the SDK's validating V1 client
│   ├── state.ts           `state_update` synthesis for V2 clients
│   ├── transcript.ts      Bounded transcript cache exportTranscript reads (Session Handoff)
│   ├── interactions.ts    Upstream asks (permission, elicitation): first answer wins, resend on attach
│   ├── engine-router.ts   Universal Entry (ADR-0041): `/engine:<short>`, frame routing to hosted relays
│   ├── hosted-relay.ts    A relay child process of the Universal Entry and its handshake
│   └── engine-aliases.ts  Durable outer id → (engine, upstream id) store + composite ids
├── runtime.ts            How this package's own processes start: compiled executable → `bun --smol` → node
├── compiled.ts           The in-place build and its cache (<zcode home>/v2/acp-compiled/)
├── standalone.ts         What a compiled executable knows about itself (the one build-time constant)
├── cli.ts                Unified CLI entry (`zcode-acp`): subcommand dispatch
│                         (bare invocation → desktop app launcher) (ADR-0007, ADR-0020)
├── desktop-app.ts        Launches the ZCode ACP desktop workbench (probes
│                         platform install paths, `ZCODE_ACP_APP_PATH` override)
└── bin/
    ├── hub.ts            Hub daemon entry (`zcode-acp hub`; spawned by absolute path)
    └── quota.ts          Quota cards entry (`zcode-acp quota`)
```

**Key boundary**: `backend/` talks to the ZCode subprocess. `handlers/` talks to
the ACP client (editor). `translators/` bridges the two event models. Never mix
ZCode protocol types into ACP notifications directly — always translate.

## Conventions

- **Logging**: use `log()` / `warn()` from `src/utils.ts`. Both write to stderr.
  **Never use `console.log`** — stdout is the ACP JSON-RPC stream and any stray
  output corrupts the protocol.
- **Debug logs**: `log()` is gated behind `ZCODE_ACP_DEBUG=1`. Use it for
  verbose diagnostics. `warn()` is always emitted.
- **Formatting**: double quotes, semicolons, trailing commas, 100 char width.
- **Imports**: use `.js` extensions in relative imports (NodeNext resolution).
  Sort imports alphabetically (ESLint `sort-imports` rule).
- **Error handling**: best-effort in event handlers — failures are logged via
  `warn()`, never thrown into the event loop (would crash the bridge).
- **Tests**: mock `node:fs` with `vi.mock` and Map/Set-based fake filesystem.
  See `tests/plugin-commands.test.ts` for the pattern.

## Gotchas

- **The ACP V2 face is a projection, not a second engine (ADR-0039; shipped
  0.98.0)**: one bridge, one session engine, TWO protocol faces routed per
  connection by the SDK's protocol router (`buildProtocolRouter`, index.ts —
  a connection's face is fixed by its `initialize`; the bundled TUI and
  external editors stay on V1, the product clients speak V2). Every shared
  handler keeps its V1-shaped signature: a V2 connection is wrapped in a
  `ClientHandle` (remote/client-handle.ts) whose `notify`/`request` project
  through `v2/project.ts` (update kinds mapped one by one; turn-state
  notifications DROPPED — V2 reads `state_update` snapshots from the v2
  state store, whose phase is DERIVED from engine facts at emit time, never
  counted at the emit points). Invariants that will bite anyone "simplifying"
  either side:
  - **The V2 face targets ZCode 4.0 and later ONLY** (user, 2026-12-01):
    no compat branch for a pre-4.0 backend is added on this face — the V1
    face keeps its own compatibility paths. The V2 facts below were read
    from the 4.0.0 source, not probed from the bundle.
  - **`turn.face` gating**: `runEventTurn` settles V2 turns through
    `noteV2TurnEnd` on EVERY terminal — early cancel exits included
    (`cancelledResult`, session.ts ~4937). A `cancelledResult` call must
    STAY a wrapper function that records then returns `turnResult(...)`:
    an earlier shape returned `turnResult(...)` directly from inside
    `cancelledResult`, and under **bun/JSC** that not-quite-tail-call
    self-recursed without growing the stack and wedged the whole bridge
    (`_zcode/ping` dead after a mid-stream cancel) — node/V8 never
    reproduced it. The cancel-repro probe
    (`.zcode/scratch/v2-probes/cancel-repro.mjs`) is the reproducer; run
    it under `REPRO_BUN=<bun>` when touching any cancel/terminal path.
  - **V2 answers `session/prompt` at INSERTION, not at turn end**: the
    request resolves with the message id (`_meta.zcode.delivery` on V2
    alone), the turn itself reports through `state_update` snapshots. The V1
    `session/prompt` answer carries the `stopReason` and standard `usage` alone.
    Probes and clients must not await the response as "turn finished"
    (cancel-repro sends the prompt without awaiting for exactly this reason).
  - **v4 `sendText` CANNOT be a draft session's first input** (probe P5
    delivery finding 2): a legacy-created session is a deferred draft
    until its first input and the v4 ledger write fails "FOREIGN KEY
    constraint failed" — after which the session stays broken for later
    `sendText`. The V2 face therefore keeps the legacy `session/send` path
    for an idle session with an EMPTY queue and uses v4 `sendText` only
    while a turn runs or the queue is non-empty. Legacy `session/send`
    during a backend follow-up turn parks as steer (never for V2
    follow-ups); a mid-turn probe send during a REGULAR turn fails -32010.
  - **v4 CAS commands need the conversation watermark, and auto-drain is
    ONLY re-evaluated from v4 command handlers upstream** (probe journal
    `.zcode/scratch/acp-v2-probes-2026-11-29.md`): the tracker (v2/queue.ts)
    merges the topic's snapshot + `state.updated` patches per session —
    `revision`/`logEpoch` are the CAS watermark, and `queueCommand` waits
    for the first snapshot before ANY queue command (upstream rejects a
    bare command with `proto.invalidPayload`). After a turn NOT started by
    a v4 command ends with a non-empty auto-drain queue, the bridge must
    nudge (`setAutoDrain`, CAS, idle-only, debounced) or the queued item
    sticks forever. **A cancel's nudge must BYPASS the tracker-phase guard
    (2026-12-11)**: the turn-end nudge fires while the stop pair has already
    killed the generation, but `isV4ForegroundActive` still reads running —
    and upstream NEVER publishes a phase change for a stop-terminated turn,
    so waiting for the patch strands the queued item forever (observed live
    across five probe runs: the phase stays "running" even after the stopped
    turn's last byte). The settle-time nudge therefore passes
    `ignoreForeground` for a cancelled turn (the v2 turn path and the orphan
    chain alike), which bypasses the tracker-phase guard ALONE — every other
    guard (pending turns, foreign turns, compaction, debounce) still applies.
    Upstream itself never promotes a queue behind its own live generation,
    so arming the drain during the stop's wind-down is safe. **Re-opening the
    drain re-opened a replay hole (2026-12-11, fixed the same day)**: a
    cancelled turn's store row is persisted only AFTER its loop settled (no
    completion diff runs on a cancel, so the row is never marked seen), and
    the next turn's entry (`resetTurn`) used to clear the live-delivery
    record that was the only dedup able to identify it — the queued turn's
    completion diff then re-sent the interrupted reply whole (observed live:
    the stopped turn's 445 chars arrived as one chunk on the queued turn's
    idle snapshot). `resetTurn` now KEEPS the live-delivery window; only the
    completion diff's `markSeen` clears it (`resetLiveDelivery`), and every
    `fetchLastReply` fallback re-checks it (`isReplyAlreadyLiveDelivered`) —
    a stalled or text-less turn must not surface the cancelled predecessor's
    reply either. Rewind clears the record explicitly (it re-delivers the old
    branch on purpose). While a turn
    runs the revision moves constantly →
    `status: "stale"` is routine; retry with a refreshed watermark
    (bounded, `sendV4Command`). A queue-command RESPONSE carries whatever
    the tracker holds when the ACK returns: usually the pre-command view,
    but the v4 frame can beat the RPC reply and the response then already
    holds the new state (both orders observed live, 2026-11-30). Clients
    apply responses and `_zcode/queue_changed` pushes alike, idempotently
    (the React App dedupes through `sameQueueView`), and read the push as
    the truth — a frame ingested before the ACK is in the response, one
    ingested after it pushes after the response. Do not make the response
    wait for a frame; and if a deleted queue item ever reappears on a
    client, suspect a stale response landing after a newer push — none
    was observed.
  - **One backend turn has ONE loop — a chain loop between two members owns
    the next turn; read its `betweenMembers` mark, never
    `primaryDone && !holding` (2026-12-24; the third duplicate-text incident
    after #527 and the 12-11 replay)**: a V2 prompt holding for subagent
    work adopts its notification turns as chain members. Between an adopted
    member's terminal and the loop's hold decision (last-reply fallback,
    completion diff, mode reconciliation) the loop awaits, and with several
    subagents finishing close together the next notification turn starts
    right there (18 ms after the member's terminal, observed live). Three
    pieces, all reading the mark the loop sets on entering that window
    (`PendingTurn.betweenMembers`, `runEventTurn`'s terminal block):
    - `adoptForV2` (background-tasks.ts) hands a turn to an orphan loop only
      when no loop has a claim on it: an unfinished first turn, a hold, or
      the between-members window with subagent work outstanding. It used to
      read `primaryDone && !holding` as "on its way out", created an orphan
      loop inside the window, and the chain loop then re-armed its hold and
      adopted the SAME turn at its own filter — two loops dispatched every
      delta, reasoning chunk and tool card until the session was reopened,
      the reloaded history correct (`adopted backend turn c1b7a481` → 839 ms
      → `adopted turn c1b7a481 into held prompt`; the adoption had disarmed
      forwarding, so #527's `turnId#seq` ledger held nothing).
    - The listener's text-forwarding arm treats that loop as the held prompt
      (`reholdingChainLoop`; V2 loops on a V2-held session alone). Armed at
      the window turn's start it would have CLAIMED the turn — the hold
      filter leaves a forwarding-claimed turn to the forwarding path: text
      only, no tool cards — for the window every multi-subagent chain hits
      (caught in review of the first fix). Unforwarded, the same loop adopts
      the turn and runs the full turn path. A stale reading is safe: the
      loop exits and its exit paths take the queued turn (runOneTurn's
      finally hand-off, runOrphanTurn's continuation); a V1 loop has neither,
      so its window turns keep the forwarding.
    - `rivalOrphanLoop` (handlers/session.ts) is the belt for a reading that
      goes stale the other way (the turn went to an orphan because nothing
      was outstanding, and a subagent was sighted again before the diff
      returned): the chain is the orphan's from that turn on, so the loop
      ends instead of re-holding beside it.
      Why a mark: a loop whose adopted member is STILL RUNNING reads
      `primaryDone && !holding` too (its terminal was lost) and drops the next
      turn's events — read as "about to re-hold", that turn got neither the
      forwarding nor an orphan loop. The running loop holds no claim, so the
      orphan takes it. Do not clear `primaryDone` on adoption either: it also
      means "this prompt's input is delivered, never resend it" (`runOneTurn`'s
      held-follow-up failure branch). Regression tests: `tests/v2-prompt.test.ts`
      ("a held chain keeps a notification turn that starts during an adopted
      member's completion diff to one loop" — text once AND its tool card
      rendered; "a held chain steps aside when an orphan loop was handed the
      turn it meant to adopt"; "a notification turn that starts while an
      adopted member is still running is rendered once").
  - **Child sessions speak ONLY v4** (probe P1): `session/subscribe` /
    `session/messages` on a subagent child answer "runtime is not ready"
    (no protocol record upstream); the child transcript mirror
    (v2/child-mirror.ts) rides the child's OWN v4 conversation topic.
    Side chats (selection chat) are the mirror opposite: legacy methods
    work, the restricted v4 command set rejects CAS commands with
    `guard.selectionSideChatRestrictedCommand`.
  - **The archive bit is bridge-owned state, not upstream's**:
    `src/archive-store.ts` (durable, temp+rename) is honored by the V2
    `session/list` filter, the hub heartbeat and the `/sessions` rows; ANY
    bridge can flip it (remote/session-archive-endpoint.ts) because the
    bridge that lists a project is seldom the one holding the conversation.
    Archiving also has an HTTP path — `POST /api/instances/{id}/sessions/
{sid}/archive|unarchive`, relayed by the hub to the bridge's route —
    because the session list and the history dialog hold no ACP connection.
  - **A background shell's output is NOT on the wire while it runs** (source
    2026-12-01, 4.0.0): the Bash execution adapter watches output progress
    for FOREGROUND runs alone (`file.watchProgress` only when the run is not
    backgrounded, node-execution-adapter-run.ts), and a background record's
    bytes and tails come from progress events alone
    (`updateBackgroundTaskRecordFromEvent`) — so a backgrounded shell emits
    no `BackgroundTaskUpdated` while it runs, and the END event's
    `outputTail` is `result.stdout.text`, the HEAD of the output file
    (`readBashOutput(path, maxBytes, tail=false)`, the inline limit — 10 MiB
    by default), never its tail. No RPC reads a running task's output either
    (`readBackgroundBashOutput` is an internal port method behind the
    TaskOutput tool). `v2/background.ts` therefore reads the task's output
    file itself — every task event names it (`outputPath`; a Bash task's
    stdout and stderr are MERGED into one file under
    `$TMPDIR/zcode-bash-*/<session>/<toolCall>-stdout.log`, else
    `<~/.zcode | ZCODE_STORAGE_DIR>/cli/exec/<session>/…`): every 500 ms
    while the task is live, the first read catches up the last 64 KiB cut to
    a line start, a chunk is at most 256 KiB and never split inside a UTF-8
    sequence, the file is read to its end BEFORE the exit frame
    (`flushV2OutputFile`), and once the file delivered anything the end
    event's tail is NOT sent — it would repeat output the client already
    has. The event-tail path (`noteV2TerminalOutput`, snapshot diffing)
    remains only for a file that could not be read. Tailing runs whether or
    not a V2 connection holds the session (the 8 KiB tail a resume replays
    stays current for a late joiner); chunks go to whoever holds it. Live
    2026-12-01: a tick-per-second shell reached the client as one chunk per
    second, exit frame last.
  - **A background agent's first event is `SubagentSpawned`, which names no
    `taskKind`** (source 2026-12-01): a generic `session.updated` carrying
    `taskId`, `childSessionId` and `background: true`, written when the
    child is ready — BEFORE the Agent call returns; `BackgroundTaskStarted`
    with `taskKind: "subagent"` follows. A task is classified by its
    `taskKind`, else by a `childSessionId` (`kindOf`): by first sighting
    alone it was filed as "other" for good (a fake terminal plus a
    cancellable tool call, no child transcript). Upstream's terminal
    statuses are `completed`, `failed`, `timed_out`, `cancelled`,
    `spawn_error`, `lost` (+ runtime `killed` / `stopped`): anything not
    known to mean live ends the V2 item (`v2TaskOutcome`), so no wording can
    strand it in the `background` list.
  - **A subagent that SendMessage resumes is a SECOND run of the same V2
    item** (source 2026-12-08, v4.2.0 `subagent/runner.ts:1519-1540`,
    `event-reducer-helpers.ts:165-205`; in the 4.1.2 bundle too): the resumed
    run writes ONLY `SubagentSpawned {background: true, resumed: true,
status: "running"}` — no `BackgroundTaskStarted` follows — and upstream's
    task projection replaces the finished entry with a running one in place.
    `noteV2TaskRegistered` returned on a known task id, so the item stayed
    `done`: unlisted, the child never re-announced, its mirror dead, the run's
    terminal swallowed. Now that sighting reopens the item under the
    listener's current card and `ChildMirror.resume()` takes its mirror back
    with the rows it kept (the same child session continues; a NEW mirror
    would have got no snapshot — `ensureV4Conversation` is idempotent per
    backend generation), the announcement carries `_meta.zcode.resumed: true`
    and is followed by `replayHeld()` (an announcement with `capabilities` is
    the clients' signal to CLEAR the child transcript), and `mirrorRelease`
    cancels the pending 3s release. **A released mirror is SILENT, never
    deaf**: the run's opening rows — the message that resumed the agent, its
    first reply — travel on the child's OWN topic and reach the bridge BEFORE
    the spawn event is worked through (that one arrives on the parent's
    stream, behind `onTaskStatus`), so a mirror that unsubscribed on release
    lost them for good (the topic stays subscribed: no snapshot ever re-sends
    them; caught in review). `release()` mutes the sends and the phase
    callbacks alone; only `stop()` (the conversation closed) drops the frames.
    The listener resets `terminalPushed` on the same sighting, or the second
    end never pushes. A parked agent is NOT this case: it never
    finished, so no spawn is written (see the next bullet).
  - **`parked` is not a terminal** (source 2026-12-08, v4.2.0
    `subagent/runner.ts:1803-1924`; in the 4.1.2 bundle too): a background
    subagent whose round ended while background work of its own still runs
    sends `BackgroundTaskUpdated {status: "running", parked: true}`; the
    terminal event carries `parked: false`. The task stays listed and
    cancellable, and the flag rides `_meta.zcode.parked` on every
    `subagent_update` of the item (a `_meta` is read whole, never merged); a
    sighting that omits the flag is no news — upstream's merge keeps the value
    an update leaves out. The
    interim `<status>parked</status>` notification turn is an ordinary
    notification turn here: its text is forwarded, nothing is pushed, and the
    held prompt keeps waiting (the task is still outstanding).
  - **Only a client that declared `_meta.terminal_output` (Zed) reuses the
    launch card** — `terminalSentData` is seeded by `dispatchTerminalUpdate`
    alone — so the product clients' tasks mint `bg_<uuid>` cards, and those
    are the V2 `terminalId`s. Anything forwarded on the reused-launch-card
    path alone never reaches React / GPUI; V2 output rides every task event
    (and the file above) instead, and V2 notes settle per session in event
    order (`settleV2`) so two task events cannot land out of order.
  - **`session/prompt` on a busy or paused session answers
    `attachmentsNotQueued`** (`-32603`, `reasonCode` in the error data) when
    the prompt carries non-text blocks: that path is the v4 `sendText` (see
    above), which would drop the images; the client keeps the input for the
    legacy send. A `noop` queue-command ACK is a success (`sendV4Command`
    with `noopOk`), and `_zcode/queue/lockEdit` / `releaseEdit` are the
    upstream edit lock behind in-place queue editing.
  - **A client's `mcpServers` are converted to the backend's wire shape, on
    both faces** (2026-12-01, #457): the backend's `session/create·resume`
    take ONE shape (strict zod, `zcodeProtocolMcpServerSchema`) — a stdio
    entry `{name, command, args, env}` with `env` a REQUIRED `[{name,
value}]` array and no `type`, an http/sse entry `{name, type, url,
headers}`, neither with `_meta` — and nothing else. Forwarded verbatim
    (0.98.0), T3 Code's V2 `{type: "stdio", …}` failed every session's
    create with `Unrecognized key: "type"`, and so did a V2 entry carrying
    the `_meta` its own schema allows. The SDK 2.12.0 bump ALSO dropped the
    SDK 1.x spelling (`env` / `headers` as string maps, fields optional)
    from its V1 schema — the shape every V1 client written against SDK 1.x
    sends — so 0.98.0's V1 `session/new` answered -32602 where 0.97.0's
    took it. Two pieces (`src/config/client-mcp-servers.ts`): the V1
    routes `session/new|resume|load|fork` parse `mcpServers` themselves
    (`v1SessionParams`, index.ts — the rest of each request keeps the SDK's
    required fields), and every face converts where it remembers the list
    (`toWireMcpServers` at the top of `newSession` / `resumeSession` /
    `loadSession` and of the shared `fork()`, before any state is recorded
    and before the backend forks, so a malformed entry leaves no
    placeholder behind). The stored list is wire-valid by construction
    and every later create / resume / reload sends it as is. A `type` the
    backend has no field for (V2's schema passes unknown transports
    through) is a -32602 at `session/new` / `session/fork`, never a create
    failure later;
    the V2 face advertises `session.mcp.stdio` and `session.mcp.http`. Do
    not forward a client entry again — the shape matrix was measured live
    against 4.0.0 (`.zcode/scratch/v2-probes/live/mcp-shapes.live.ts`, no
    model call).
  - **A child transcript replay goes to the connection that resumed, never
    around** (the history-replay rule): `replayBackground` re-announces each
    live subagent with a `subagent_update` that CARRIES `capabilities` — the
    clients' signal to clear the child transcript they hold — then the rows
    the mirror has sent so far (≤ 2000), then the child's state.
  - **MCP authorization's URL form is offered only to a connection that
    declared BOTH `elicitation.url` and same-machine** (the OAuth callback
    is the backend's loopback); nobody local, everybody declining, or 10 s
    unanswered → the bridge opens the browser on its own machine and tells
    the holders through `_zcode/mcp_authorization {openedLocal: true}`; a
    finished flow clears that fallback (it used to pop a browser 10 s after
    the client had completed the authorization).
  - **`_zcode/rewind/*` reads are v4 QUERIES with the CAS watermark**
    (`sendV4Query`: ensure the topic subscription, carry
    `baseRevision` / `baseLogEpoch`, refresh and retry on a stale verdict)
    — the v4 gateway schema is strict and rejected the earlier bare reads;
    `_zcode/turn_summaries {sessionId}` lets a re-entering client read back
    the file-change summaries of the turns already in its row window.
  - **The V2 face speaks the ACP standard wherever the standard has a
    carrier (SDK 2.16.0; 2026-12-24, ONE-SHOT — no compat window)**: the
    rule (user) is that everything the standard can express moves to it,
    and only what it has no carrier for stays `_zcode/*`. The bridge and
    both clients ship together: the bridge no longer emits the private
    form of anything below on V2, and a client reads the standard form
    ALONE — no "prefer standard, else private" branch, no older-bridge
    fallback (a new client on an old bridge loses these signals; so does a
    third-party V2 client built on the private forms). The V1 face serves
    the official ACP surface alone: its private request routes were dropped
    2026-12-25 and its turn-state notifications, `$/zcode/ask_settled`,
    `$`-spelled `session_closed`/`workflowListChanged`, the `rewind` /
    `turnState` capability declarations and the private `session/prompt` /
    `load` / `resume` response fields (`_meta.zcode.usage`, `.delivery`,
    `.sessionClosed`) went with them. The V1 `quota/status` reuses the V2
    answer; `session/close`, `session/archive`, `session/unarchive`,
    `session/set_title` and `session/list`'s `archived` filter/field ride
    the SAME shared cores as V2 (handlers/session-lifecycle.ts); and a
    losing client's open ask dismisses through the official
    `$/cancel_request` the SDK sends when the first answer aborts its
    attempt (`handlers/server-requests.ts`; pinned on the wire by
    `tests/interaction.test.ts`). Kept on V1 on purpose: `_meta.zcode.fs` /
    `pendingBackgroundWork`, the standard `PromptResponse.usage`,
    `_meta.terminal_*`, `_meta.claudeCode` / `subagent` / `backgroundTask` /
    `workflowRun` and the update `_meta.zcode.*` the V2 projection still
    reads. Moved: the idle
    `state_update.usage` → `token_usage` + `usage_update.cumulativeUsage`;
    `_zcode_loading` + the `loadingState` client capability →
    `state: "running"` + `_meta.zcode.loading`; `_meta.zcode.diff` →
    `Diff.patch` (`changes` + `patch.text`); `_meta.zcode.terminalOutput`
    / `terminalExit` → `terminal_output_chunk` / `exitStatus`;
    `_zcode/session/{edit_user_message,retry_turn}` and
    `capabilities._meta.zcode.rewind` → `session/rewind` with rewind
    cursors and `session_rewound`, plus the client's `session.rewind`; hub
    REST quota → `quota/status` (src/v2/quota.ts); the REST rename of a
    session the bridge knows → `session/set_title`. The client contract:
    `.zcode/scratch/sdk-upstream/client-contract.md`. **What stays
    private BY DESIGN — `_meta.zcode.providers` / `currentProviderId`
    (user, 2026-12-25)**: the standard has no carrier for it (2.16's
    `providers/list` is UNSTABLE routing config — protocol and base URL,
    no name, selectability reason or default model) and a third-party
    integrator's client renders its provider picker from it (#400 by
    ijry, shipped 0.88.0); neither product client reads it. Do not
    propose it for deletion as "unread" again. Traps:
    - `Usage.inputTokens` is cache-INCLUSIVE under 2.16.0
      (`totalTokens = inputTokens + outputTokens`); the V1 answer's
      `usage` stays cache-EXCLUSIVE (`toAcpTurnUsage`) — never feed that
      to the standard updates (`src/handlers/token-usage.ts`). A
      `token_usage` is per BACKEND turn, so a held chain sends several
      before ONE idle snapshot; `cumulativeUsage` REPLACES as a whole. The
      clients add `token_usage` up per foreground work, so a backend turn
      NO loop reports in a work's own order (compaction's internal turn,
      the abandoned turn after a cancel, a foreign wake-up turn) moves the
      cumulative total ALONE, never as a `token_usage`
      (`noteUnclaimedTerminal`): an auto-compaction is armed before the
      turn's END, so the idle snapshot that closes the turn comes only
      after the compaction window, and the compaction's tokens reported as
      `token_usage` were counted as that turn's (caught in review
      2026-12-24). The idle snapshot carries no `usage` (the store keeps
      it for `tps` alone). The relay engines report the same two updates
      from their own ledger (`src/relay/usage.ts`, V2 holders only, before
      their idle snapshot).
    - The attach marker is foreground work: `state: "running"` with
      `_meta.zcode.loading`, always — what tells an attach from a turn's
      end is the closing idle snapshot.
    - The standard terminal frames are SYNTHESIZED in `projectNotify`
      (`legacyTerminalFrames`, src/remote/broadcast.ts) from the V1
      `_meta.terminal_output` carrier, so they reach V2 connections only
      while a client that declared it (Zed) makes the bridge stream a
      foreground shell. A background-owned terminal (`bg_*`) is skipped
      there — the list streams its own bytes and end frame — and the
      legacy carrier's exit code is stashed for that end frame.
    - `session/rewind` cuts nothing upstream by itself: upstream has no
      command that cuts without new input, so the handler records the cut
      (`pendingRewinds`, in memory — a bridge restart drops it) and the
      session's next V2 prompt carries it as the edit
      (`sendFusedRewind`) — forced through the turn pipeline, never the
      bare v4 `sendText` a running loop would take. A prompt carrying the
      rewound message's own text is the regenerate (`retryTurn`, its
      attachments included). The pending cut lives in `v2/pending-rewind.ts`
      and is written BEFORE `session/rewind` stops the turn, because it stands
      the settle-time drain nudge down (`nudgeV4QueueDrain` reads it, a
      cancelled turn's nudge included): the prompt that carries the edit
      starts the replacement turn, and a queued item drained behind the
      stopped turn would run on the branch being cut and make the edit refuse
      (`rewindLost`); the replacement turn's own end nudges again (caught in
      review 2026-12-24). Rewind cursors go only to connections that
      declared `session.rewind`, and EVERY V2 attach closes with the newest
      user row's cursor (`lastReplayableUserMessageId`): a tail replay after
      its last row, a state-only attach (`replayFrom` omitted) off the same
      history — the TS client drops the cursor with the view on a session
      switch and re-learns it from that announce, so without it a
      tail-unchanged re-entry offered no rewind until its next turn (caught in
      review 2026-12-24). `projectNotify` tracks the rewindable cursor per
      (connection, session): a newer cursor withdraws its OWN session's
      previous one (`clearRewindCursor`, under that session's id) and never
      another session's (it used to keep one per connection and send the
      withdrawal under the wrong session); any other insertion voids the
      pending cut (`forgetPendingRewind`). A refused edit fails the prompt
      with `rewindLost` (reload, keep the draft), attachments with
      `rewindNeedsText`. Tests: `tests/v2-standard.test.ts`,
      `tests/token-usage.test.ts`.
- **`session.notices` / `session.compaction` are PER-CONNECTION V1 client
  capabilities: gate `notice` and `compaction_update` per receiving
  connection, and never merge `session` into the process-wide capabilities**:
  V1 lets an agent send a `notice` only to a client that advertised
  `session.notices`, and a `compaction_update` only with `session.compaction`
  (`{}` advertises, omitted or `null` do not — SDK 2.12.0
  `ClientSessionCapabilities` doc comments), and nothing downstream enforces
  it: the SDK forwards both kinds unfiltered (1.3.0 through 2.12.0, measured),
  so a client built on 1.3.0 drops them without a warning. Three pieces, each
  pinned by a test that fails when it breaks (`tests/session-notices.test.ts`;
  the V2 side of the pick in `tests/v2-*.test.ts`):
  - **Record, per connection**: `initialize` (server.ts) hands the V1
    connection's `clientCapabilities.session` to
    `ClientRegistry.recordSessionCapabilities`, keyed by the connection ROOT
    exactly like `nameConnection` — the handler receives a per-request
    context while the registry holds the connection-level one, and only
    `connectionContext` is shared between them.
  - **Never merge**: `mergeClientCapabilities` DELETES `session` from the
    merged copy. That union exists for "any attached client" switches (`fs`,
    `terminal`, `elicitation.form`, `_meta.terminal_output`); `session` gates
    a send to ONE connection, and the plain spread made it last-wins — a
    trap for the next reader of `clientCapabilities.session`. V2 keeps no
    record: `advertisesSession` answers false for V2 handles, and the V2 face
    requires no capability for either update.
  - **Read per receiving connection**: `sendSessionUpdatePerClient` (io.ts)
    picks the update per client. `dispatchTurnInfo` sends the turn status
    line as a `notice` (`info` on success, `warning` on an early stop; live
    only — it enters neither the reply nor the history) to V2 connections
    and V1 advertisers, and the `turninfo_` `agent_message_chunk` to everyone
    else. Paseo and zcode-acp-app advertise neither (checked 2026-11-30), so
    their screens are unchanged, and the on/off gate
    (`showCompletionStatus() ?? false`) is untouched by the form.
  - **The compaction lifecycle is ONE module for both faces**
    (`handlers/compaction.ts`). Every entry path (/compact, the ACP method,
    auto-compact, the goal loop) shares the same in-flight RPC and
    `compactionId` per backend session, across ACP aliases.
    `backend.onCompactOutcome` → `settleCompaction` ends it from the
    backend's `state.updated` reason (`session_compacted` → `completed`,
    `session_compact_cancelled` → `cancelled`, `session_compact_failed` →
    `failed`; v4.0.0 `server-operations.ts:2375-2481`,
    `goal-compact.ts:179-195`). V1 advertisers get each update through
    `emitV1Compaction` (once per alias), V2 holders through `emitV2` — the
    SAME object and id on both, never twice on one face. Three traps:
    - The success reason does NOT share the failures' `session_compact_`
      prefix: the reader's filter names `session_compacted` explicitly,
      because a `startsWith("session_compact_")` filter drops exactly the
      successes and stranded every good compaction at `in_progress`. The
      filter is an explicit allowlist of the three terminal reasons, not a
      prefix: a future non-terminal `session_compact_*` reason must never
      overwrite a recorded failure in `compactOutcomes`.
    - `error` is a plain STRING on both faces: the schema types it
      `string | null` for V2 as well as V1, and an SDK client parses anything
      else to `undefined` (the field is a catch schema), which silently
      dropped every V2 failure reason while the V2 branch sent `{ message }`
      (0.98.0 through 0.100.3). `WireUpdate` is an untyped record, so nothing
      type-checks this — `tests/v2-resume.test.ts` does.
    - An explicit preflight rejection of a new compaction ends its ID.
      A transport timeout leaves the ID active because ZCode starts the
      background turn before replying. The terminal event can still arrive
      and must use that ID. Reader shutdown ends the remaining IDs for that
      backend instance as `failed`; the lock probe stays on the instance
      that received the compact request.
      The accept-time `compact_started` reason is filtered on purpose; a
      compaction the BACKEND started alone (the desktop app) therefore reaches
      clients as a lone terminal update — legal, the first update for an id
      creates the entity.
- **ZCode backend version drift**: the backend may change event payloads between
  releases. When diff display or event handling breaks, check the raw backend
  event with `ZCODE_ACP_DEBUG=1` before changing translator code.
- **3.12.3+ desktop bundles pass the CLI's provider table via env, not the
  filesystem** (observed 2026-09; the CLI still self-reports "0.16.5"): the
  desktop host resolves `zcode-builtin.json` at `Resources/config/provider/`
  and injects it as `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` (verified in
  app.asar). The CLI's own lookup only knows `<entryDir>/provider/` and a
  five-up `config/` for the dev monorepo tree — which lands on `/` under the
  .app layout — so a bare bundle spawn exits in <1s (the
  "无法定位 CLI ZCode Built-in Provider Config" error, code 1) and stays dead
  after each app update until the CLI's
  `~/.zcode/v2/runtime/provider/<plat>/<ver>/endpoint-<hash>/` sync happens
  to run (itself needing a valid source). `builtinProviderEnv`
  (src/backend/resolve.ts, merged in `ensureBackend`) mirrors the host's
  injection: locate the config next to the CLI entry (sibling `provider/`, or
  `../config/provider/`) and set the env for the spawn. The derived value
  OVERRIDES any inherited ambient copy — the host injects version-keyed
  runtime paths that go stale across app updates. Boot frames are queued, not
  dropped, but a COLD first boot can exceed 20s (provider sync fetch) — a
  one-off request timeout; the next attempt succeeds. The update is otherwise
  compatible: session/create already speaks the `{workspace:{…}}` /
  `result.session.*` shape the bridge uses, `startup/storageState`
  notifications are boot noise, tasks-index.sqlite only grew defaulted
  columns after our INSERT list, and unknown server→client requests
  (`interaction/requestOfficialMcpAuthHeaders`) land safely in the
  unhandled-request error path.
- **3.12+ model switching: account-plan providers are HOST-pushed, and
  `session/setModel` lost its `runtimeModel` overlay.** Two coupled changes
  (both verified 2026-09 against the bare app-server): (1) the registry is
  built from the bundled table + `provider_config.json` + an ACCOUNT snapshot
  the desktop host computes and pushes over `provider/updateAccountConfig`;
  headless launches have no host, so every `account:*` coding-plan provider
  reads `entitled:false`, the GLM models never appear in
  `settings.model.available`, and switches fail with "Provider Registry 中不存在
  Model". The bridge now pushes that snapshot itself (`config/account-provider.ts`,
  called from `syncProviderRegistry` before session/create). The payload's
  `basedOnZCodeBuiltinRevision` MUST be `zcode-builtin:<file.revision>:<sha256(PATH)>`
  — the hash covers the provider-table PATH, not the bytes, and a mismatch
  makes the backend accept the push but silently ignore it; derive it from the
  SAME path `ensureBackend` injects (reading the ambient env first points at a
  version-keyed runtime copy and yields a rejected revision — that failure
  mode is the trap). **Both env vars are load-bearing** — source-confirmed 2026-09-21 as the
  CLI's own verbatim-use fast path (`provider-runtime-env.ts:58-66`; both
  required together, `runtime-paths.ts:20-36`; revision = sha256 of the
  PATH, `zcode-builtin-provider-config-source.ts:41,213`; mismatch silently
  ignored, `registry-service.ts:205-213`; app-server has NO standalone
  account mode — the bridge's host push is the only headless path): the
  CLI's provider bootstrap uses the injected builtin path VERBATIM only when
  `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE` is set alongside
  `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE`; with the builtin alone it re-syncs the
  table into a version-keyed runtime copy (`~/.zcode/v2/runtime/provider/<plat>/<ver>/…`)
  and rewires its configRevision to THAT copy's path — every account switch
  then answers "Provider Registry 中不存在 Model" while probe environments
  without the re-sync trigger look perfectly healthy (observed 2026-09-17:
  the user's terminal took the re-sync path deterministically, the dev shell
  never did; `builtinProviderEnv` now injects both vars). 3.12 also renamed
  the config-file model spelling to `custom:<urlencoded providerId>:<modelId>`
  (see `~/.zcode/agents/*.md`); `parseModelValue` accepts it. Entitlement
  comes from legacy `config.json`
  (`builtin:*` enabled + apiKey) → manual plan keys in `provider_config.json`
  (access.type `zhipu-coding-plan-api-key`, family by official baseUrl —
  `manualCodingPlanKeys`, the source-1 tier, #344); a 3.15+ OAuth selection
  (`providerFamilyConnectionSelections` + `oauth:<family>:access_token`)
  unions in UNCONDITIONALLY — both signals only exist on 3.15+ layouts, so
  nothing older can speak against it; `setting.json`'s
  `modelProviderFamilySelectedKeys` is a _selection_ record, not an
  entitlement — only as a last resort when both are empty. Desktop 4.0's
  regional login (#456): a CN sign-in is `zai_cn` and stores no
  `oauth:bigmodel:access_token` — the BigModel plan it is linked to rides
  `oauth:linked_bigmodel` (`{userId, customerId, accessToken}`), honored
  only while `userId` is the active profile's ZCode user id and preferred
  over a direct sign-in's own token, exactly as upstream's
  `materialFromSnapshot`; `codingPlanLoginToken` (config/project-token.ts)
  is the ONE reader of a family's plan login JWT (entitlement, the
  project-token exchange, official MCP auth, the reset cards) — never read
  `oauth:<family>:access_token` directly again. A `zai_cn` login alone
  holds no plan (upstream derives no `zai` material from it either).
  `coding-plan-cache.json` (the 3.12–3.14 verdict) is deliberately NOT read —
  transitional releases, and a leftover cache surviving a 3.15+ upgrade would
  suppress the OAuth union (#359). A bridge account
  (`acp-accounts.json`, `zcode-acp setup`) entitles its own family's
  individual coding plan on top of that ladder and never counts as a verdict.
  It entitles only when the overlay
  applied (`bridgeOverlays`), so a family the installed catalog lacks gains
  nothing. The #320 store fallback must still
  see only the raw desktop files (`desktopEntitledBuiltinProviders`) — the
  provider_config rung lives in the `entitledBuiltinProviders` wrapper, not
  the raw view. `authenticate` (#344) answers Xcode's sign-in call via
  `zcodeCredentialsPresent` (handlers/authenticate.ts). (2) `session/setModel`
  is now strict: `{sessionId, model:{providerId, modelId, options?}, persistAsWorkspaceLastUsed}`,
  NO `runtimeModel` (`Unrecognized key`), and the OBJECT form requires
  `options.reasoningLevel` for level-bearing models ("Reasoning level is
  required for <p>/<m>") — the string form skips that check but carries no
  level. Provider ids must also be translated to the registry's spelling
  (`builtin:bigmodel-coding-plan` → `account:bigmodel-individual-coding-plan`,
  `accountProviderIdFor`). `session/create` AND `session/resume`/`fork` return the
  FULL `settings.model.available` list (with authoritative `reasoning.defaultLevel`
  - `reasoning.levels`); `session/read` answers `"current"` only, so the snapshot
    is cached in `server.modelAvailability` (levels list included) for switch-time
    level resolution. **Switch-time level resolution is a LADDER, not a single
    shot** (2026-09-28): BOTH local files can lie — config.json is legacy-stale by
    design, and even provider_config.json's own rule disagreed with the live
    registry (`Reasoning effort "max" is not supported by <p>/<m>`, four
    consecutive failed switches to one model). `candidateReasoningLevels` orders
    candidates snapshot → personal rule (default = LAST value, the upstream
    `values.at(-1)` rule, model-catalog-port.ts) → legacy config.json; a snapshot
    hit declaring NO levels is FINAL (level-less — file variants are suppressed).
    `applyModelSwitch` walks `[best, omit, rest]` (≤5 attempts), retrying ONLY on
    the two level-shape rejections (`is not supported by` / `Reasoning level is
required for`); any other error aborts. Display side, `buildConfigOptions`
    CLAMPS the advertised thought current to the model's available list (upstream
    session-mapper.ts does the same server-side: "setModel 后 runtime 可能短暂
    保留上一个模型的 thoughtLevel") — without the clamp the CLI keeps showing
    and re-sending the previous model's level. And a REBUILT dist does NOT
    restart RUNNING bridges — CLI windows keep serving the old code until
    closed (the post-0.48.1 "deleted model still listed" report was stale
    processes, not a fix regression). The HUB is the exception:
    `pnpm build`'s last step (and the npm `postinstall`) pokes
    `POST /api/upgrade` (hub-upgrade-notify.ts) and the hub restarts itself
    onto the fresh dist when its frozen fingerprint / version / dist mtimes
    say the disk is newer (`restartSoon` → `respawnSelf`); verified live
    2026-10-01 — the 0.60.0 rebuild auto-updated the running hub with no
    manual restart. A newly started bridge on the newer build votes a stale
    hub out the same way via the register reply. **A stale bridge is never
    REUSED for new work (2026-11-10)**: the hub's `pickServeForNewWork` skips
    any serve bridge whose self-reported `codeFingerprint` differs from the
    dist on disk (mtime fallback for fingerprint-less builds), so a create or
    a resume of an idle conversation incubates a bridge on the CURRENT code —
    and `incubateServe`'s poll likewise refuses a stale registration, or the
    skipped bridge would answer its own replacement's poll and the spawn would
    be wasted. Those skips were the whole "Start Plan models still listed after
    the release" report: one serve bridge per workspace, reused forever, so new
    conversations kept the pre-build model list (the editor list is computed
    per-process by `loadAllModels`, never by the hub — the hub is a byte proxy
    and knows nothing of `configOptions`). Two invariants: a resume that has a
    LIVE holder (any origin) always wins over the staleness check (two bridges
    must never load one conversation), and the stale bridge is NOT killed — it
    keeps serving attached clients/turns and idles out on its own
    `SERVE_IDLE_MS`. **The restarting hub hands its registry to its successor
    (2026-12-04)**: `restartSoon` writes the registry down
    (`src/remote/hub-handoff.ts`, `~/.zcode/v2/acp-hub-handoff-<port>.json`)
    and the successor restores it — live pids only — before it answers.
    Without it the successor was blind until the bridges' next heartbeat
    (≤10s, `HEARTBEAT_MS`); the desktop app's reconnect ladder (three failed
    connects, about 3s) found its instance missing and re-incubated, and a
    session with a turn in flight was resumed on a SECOND bridge while the
    first kept running it (observed live 2026-12-04: two sessions moved, and
    the orphaned copies had to be stopped with
    `POST /api/instances/{id}/shutdown`). A hub born without a predecessor
    (crash, kill) still starts empty. `workspace/updateProviderRegistry` is
    GONE in 3.12+ (method-not-found) — the bridge no longer calls it; the
    account snapshot push (`provider/updateAccountConfig`) is the whole
    registry sync on 4.x. Also note `session.model_selection.persist_failed` ("FOREIGN KEY
    constraint failed") — ROOT CAUSE found in source (2026-09-21): the
    per-session model selection is a `session_entry` with a session FK, but
    the session row is only created at FIRST INPUT (`ensureSessionPersisted`,
    core events.ts) — so a setModel/setThoughtLevel BEFORE the first prompt
    applies in-memory but cannot persist, and a session resumed without an
    entry silently reverts to the workspace default
    (`restorePersistedModelSelection` → `setSessionModelSelection(undefined)`)
    while the editor dropdown keeps showing the user's choice ("displayed
    default ≠ actually called", observed 2026-09-21). NOT a switch failure
    itself (the following `session.model.updated` event is the success
    signal); the bridge compensates: every switch path records the choice
    (`server.sessionModelChoices` + `LazySessionRecord.modelChoice` in the
    lazy-alias store, surviving bridge restarts; choices carry an `at` stamp —
    store recovery is NEWER-WINS because two aliases can record the SAME
    backend session) and `reassertModelChoice` re-applies it after EVERY
    resume flight (silent, best-effort; model and thought re-applied
    independently; `repairUnavailableModel` still wins for unavailable
    models). A RESET (thought level absent/null) is remembered as an EMPTY
    level — recording nothing would resurrect the old level on every resume.
    Same-process
    drafts self-heal: first-input persistence captures the runtime's then-
    current selection. Don't chase persist_failed as a switching bug — chase
    it as a stickiness bug only if the re-assert stops firing.
    **Account turns
    also need runtime headers**: the backend asks its host
    `interaction/requestProviderRuntimeHeaders` before EVERY model request on a
    `zhipu-account` provider and a `headersApplied:false` answer throws -32031
    (every send on a GLM model dies in a retry loop — observed 2026-09-17 after
    switching started working; the switch looked fine, sends never ran). The
    bridge answers `headersApplied:true, requestAuth:{apiKey}` with the plan's
    config.json key for individual coding plans
    (`answerProviderRuntimeHeaders`, server-requests.ts) — the same key the
    pre-3.12 `builtin:` provider used. On 0.17.x backends the desktop host also
    answers `account:<family>-start-plan` directly with
    `{apiKey: zcodejwttoken}` from `~/.zcode/v2/credentials.json` — the 0.17.1
    request-security edition stubs `requiresRequestVerification()` to `false`
    and `requestVerificationInteractionAvailable` to `false`
    (verification-policy.ts; zcodeAgentService.ts:1754-1763), so
    `respondAccountRequestAuthWithoutInteraction` ALWAYS runs and the remote
    client-config captcha flag is never read (if a future edition re-enables
    verification, expect gateway 403s — revisit then). The bridge mirrors the
    host (`startPlanRequestAuthFor`) and injects `ZCODE_APP_VERSION` into the
    backend env (`builtinProviderEnv`); Start Plan asks with no local
    credential stay declined (#123). Start Plan ENTITLEMENT is
    BILLING-AUTHORITATIVE (#406, 2026-11-19): `queryStartPlan`
    (quota/startplan.ts) writes a process-wide verdict
    (config/start-plan-verdict.ts) on every completed `billing/balance`
    query — `entitled` (entitles any coding-plan family with an OAuth login,
    WITHOUT the connection-selection flag, and its grant `modelIds` filter
    the advertised/pushed start-plan models), `none` (authoritative negative,
    suppresses even a start-plan flag), mirroring upstream
    codingPlanProviderAvailability.ts (`hasActiveStartPlan`). The verdict is
    warmed (bounded 2s) in `syncProviderRegistry` before the account push;
    failures leave it `unknown`, where the LEGACY gate holds — ONLY a
    `providerFamilyConnectionSelections` kind `start-plan` selection +
    `zcodejwttoken` entitles, NOT the login alone (observed 2026-11-10: an
    OAuth sign-in for the Coding Plan leaves the JWT in the store but holds
    no Start Plan, and the login-based union once listed GLM-5.2/GLM-5-Turbo
    for accounts that never activated it; observed 2026-11-18 #406: 3.17+
    serves Start Plan as an OVERLAY whose selection stays
    `individual-coding-plan` forever — the flag is neither necessary nor a
    safe lever, flipping it by hand breaks the desktop's own credential
    resolution). **The answer is wired at frame ARRIVAL**
    (`ZcodeBackend.providerRuntimeHeadersResponder`, set in ensureBackend), not
    just the turn-loop queue: a headers ask that lands while no turn loop is
    polling — compact's internal turn above all — used to sit unanswered until
    the backend's 180s cap killed the generation as "Captcha verification
    request timed out" (observed 2026-09-19: auto-compact "succeeded" per the
    bridge for weeks while never compacting; backend log `~/.zcode/cli/log/`
    carries the truth, `querySource: "compact"`). The backend's own
    "standalone" self-signing channel needs
    an identity credential pair in its ENCRYPTED store
    (`account-provider:…:account:<uid>:api-key` exists but the `…:identity`
    half was never written on the observed machine), so the bridge cannot rely
    on it.
- **The first `session/new` response WAITS for the cold catalog probe — do not
  re-async it** (#491, 2026-12-07): `initialCatalogForNew` (handlers/session.ts)
  awaits the in-flight `probeInitialModelCatalog` flight before the response's
  configOptions are built, because some clients (T3 Code) validate the FIRST
  response's model menu against it, treat the advertised current as already
  selected, skip their own switch, and IGNORE the follow-up
  `config_option_update` — a pre-probe menu locked the thread to the shorter
  local-file list (observed: only GLM-5.3 where the backend holds GLM-5.4 +
  GLM-5.3 + GLM-5.3-Flash, so GLM-5.4 + `max` was rejected before any prompt).
  The probe's own 15s deadline bounds the wait and a null result degrades to
  the local projection (`canonicalizeInitialModelOption`) — the old
  fire-and-forget + deferred `config_option_update` shape was deleted with
  `updateInitialCatalog`; the wait is per workspace and cached, so only the
  first create of a cold bridge pays it.
- **The catalog probe is REFUSED on a Bun host unless the interpreter gate knows
  the resolver's Node — and refused on every host the day the desktop updates
  past the pinned table** (2026-12-09): the probe runs the bundled `zcode.cjs`
  as `<interpreter> … -e <loader> <entry> app-server --stdio`, and
  `parseEntryIndex` (src/config/deferred-probe-capability.ts) judged an argv a
  plain launch only when its interpreter was the bridge's own
  `process.execPath`. A Bun host never meets that: `zcode.cjs` loads
  `node:sea`, which Bun lacks, so `resolveZcodeCommand` launches the backend
  under the first Node that passes `nodeSupportsBackendRuntime` — and the
  probe argv, built by the same resolver, carries that Node. Two refusals
  stacked on the observed machine (desktop 4.2.0 since 12-07 with no `AUDITED`
  row, bridge on Bun 1.4.5 — the default runtime wherever Bun >= 1.4 is
  installed): #491's symptom, and a SILENT one — the gate answers -1 before
  the pin is read, so even the `pin mismatch` warning never fired there. Now
  `probeInterpreterTrusted`: the bridge's own interpreter, or — on a Bun host
  alone — the interpreter `resolveZcodeCommand({ catalogProbe: true })` picks,
  which is exactly what the only caller passes (memoized per process);
  nothing else runs, and the entry bytes stay pinned and are re-hashed inside
  the child. A Node host still accepts its own interpreter alone. The rule is
  JUDGED, never thrown (review 2026-12-12): inside an executable this
  process's own interpreter is the executable, whose file a later build
  sweeps while the bridge keeps running — the earlier bare
  `realpathSync(process.execPath)` threw there, read as "not verified", and
  cost that bridge the catalog probe for the rest of its life. To see why a
  probe is refused: `catalogProbeDiagnostic()` names the bundle state, and a
  false `deferredProbeCapabilityVerified(resolveZcodeCommand({ catalogProbe:
true }))` with a matching pin means the interpreter gate. **Every desktop
  update needs its pin the same day** — add the row from the installed bundle
  after the audit ("On every backend version bump" above), or the first
  `session/new` of every cold bridge quietly falls back to the local files.
- **The backend's Node floor is 22.16, and a launch that cannot meet it is
  REFUSED with the fix in the message** (#509, 2026-12-10): the CLI's
  migration runner reads `db.isTransaction` unconditionally
  (`packages/shared/src/sqlite-migrations/runner.ts:51`), so Node 22.14 and
  22.15 — which open `node:sqlite` fine — passed an "opens sqlite" probe and
  then died during boot on "SQLite migration initialization failed" /
  "Migration transaction ownership mismatch", naming neither cause nor fix.
  `nodeSupportsBackendRuntime` (resolve.ts) probes for the boolean property
  too (the child names its verdict on stderr: `no-is-transaction`,
  `no-sqlite`, `no-sea`), which raises the floor for EVERY backend version,
  an older CLI that boots on Node 22.14 included. The bridge's own
  executable is a candidate on every platform now (after the PATH `node` on
  POSIX), so a bridge running on a capable Node is not stranded by an older
  one on PATH — the shebang fallback would have launched the CLI on exactly
  the Node the probe just refused. Inside a compiled executable, where
  `process.execPath` is the executable, the interpreter its first launch ran
  on stands in that place (`standaloneInfo().launcher`; review 2026-12-12):
  the Node the editor started the package with, which a GUI launch's PATH may
  not name once Bun is gone after the build — the probe refuses a Bun found
  there. And `ensureBackend` asks
  `backendRuntimeProblem(argv[0], env)` before it spawns: a JS entry the
  resolver hands back bare has no capable Node in front (POSIX: it runs on
  the `node` its shebang finds on the LAUNCH env's PATH, judged here because
  that env's PATH is the bridge's own, not the login-shell union —
  `mergeEnvWithCreds` re-spreads `process.env`; Windows: it cannot start at
  all), so the request fails with "ZCode's CLI needs Node 22.16 or later
  …", one line per refused Node, and the upgrade hint — warned once per
  situation. An npm-style bin link counts as a JS entry too
  (`launchesThroughNode`, follow-up of 2026-12-10): it used to be launched on
  its own shebang — on whatever `node` the launch PATH held, past the probe
  and `ZCODE_NODE` alike — and now goes through the same candidates as a
  named `.cjs` (the link, not its target, stays the entry; Node resolves it
  for module loading exactly as the shebang did). The link is followed for an
  ABSOLUTE path alone: a bare or relative name resolves against the bridge's
  working directory here but against PATH at spawn, so a workspace could
  supply a link of its own. Not judged: a native launcher (or a link to one),
  and an explicit Node first on the argv. `builtinProviderEnv` and the bundle
  gates keep the raw test — a PATH install boots on the CLI's own table
  lookup, as before.
- **The bridge compiles itself IN PLACE, and the compiled executable is the
  same bridge with no disk behind its modules** (2026-12-11; Bun >= 1.4
  only): **the build belongs to the update flow.** `hub-upgrade-notify`
  (src/remote/hub-upgrade-notify.ts — `pnpm build`'s last step, and the npm
  `postinstall`'s payload through scripts/postinstall.mjs) builds the dist
  just written in a bounded child FIRST, hub configured or not, and only then
  pokes `POST /api/upgrade`; so the first launch after an upgrade — the hub's
  own restart, a serve bridge, an editor's agent, all long-lived — is already
  handed to the executable (`handOver`, src/runtime.ts), ~85 ms sooner at the
  ACP handshake than the node→bun handover. Until the owner's correction that
  day the build was the first launch's alone: every long-lived surface IS the
  first launch after an upgrade, so none of them ever reached the executable
  ("它优点一点没展示出来"), and the notify skipped it entirely without a hub
  token. A dist first hop that STILL finds no executable (scripts skipped,
  that build failed) starts a detached `dist/cli.js __compile` (`bun build
--compile dist/cli.js`, ~3 s on macOS, ~95 MB into `<zcode home>/v2/acp-compiled/
<key>/`) and runs today's path — the fallback, never the plan.
  `ZCODE_ACP_COMPILE=0` never builds or uses it, `=1` builds synchronously
  and hands over, `ZCODE_ACP_RUNTIME=node` implies off. An optimization path
  ONLY — the interpreted launch is the fallback at every refusal and
  failure. Rules:
  - **Of the installers, only npm runs that install script unasked**
    (measured 2026-12-12 against real global installs of the packed tarball):
    `npm install -g` runs it (npm 11.21 prints an `install-scripts` warning
    naming `--allow-scripts`); `bun install -g` holds it back (`Blocked 1
postinstall`) until `bun pm -g trust zcode-acp-server`; `pnpm add -g`
    lists it as awaiting approval until `pnpm approve -g --all`. Each remedy
    runs the pending script at once — under Bun in the package's final
    directory, under pnpm in a STAGING directory (`node_modules/.pnpm-<hash>`)
    that it renames away afterwards, so that build is keyed on a root no
    launch ever has: never found, swept by the next successful build once it
    is 10 min old, ~95 MB wasted — left as is. Without the remedy those users
    have the fallback alone, and it holds (verified on a `bun install -g`
    copy): the first real launch's Node hop starts the background build
    (`--version` returns before `handOver` and starts nothing), and every
    launch after it takes the executable.
  - **No LAUNCH waits for a build and nothing may depend on it — only the
    update flow does.** The synchronous builds: the update flow's
    (`hub-upgrade-notify` → the dist's `__compile` in a BOUNDED child,
    `compileInChild`, 60 s — it sits inside `npm install` and `pnpm build`,
    which must not wait on a build for minutes; a failed or refused build
    only means the next launch runs the dist and builds in the background),
    `ZCODE_ACP_COMPILE=1`, and a stale executable's hand-back (30 s). The
    npm wrapper must NOT exit at the import: scripts/postinstall.mjs used to
    call `process.exit(0)` right after `await import(...)`, and since the
    module has no top-level await that import resolves while its work is
    still pending — the build had run, the poke was killed every time
    (pinned by tests/postinstall.test.ts; a stand-in WITH a top-level await
    passes against the old wrapper too and proves nothing). The poke needs
    only a token and a port, and the ENVIRONMENT supplies both when the config
    file names none: a shell spawned by a serve bridge (an agent session's
    tools) inherits the REAL `ZCODE_ACP_REMOTE_TOKEN` / `ZCODE_ACP_HUB_PORT`,
    so a verification that isolates `ZCODE_HOME` / `XDG_CONFIG_HOME` alone
    reaches the live hub — three restarts on 2026-12-11 before that was
    found. Unset both for anything that runs the notify. An `__compile`
    that finds its dist's executable installed builds nothing (a rebuild
    that changed nothing, a hand-back after the background build). ONE
    background build per dist per minute: a
    launch records it in `<key>.started.json` by exclusive create before it
    spawns (`noteBackgroundBuild`) — editors open several bridges at once, and
    each first hop would otherwise start the same ~1 s / ~700 MB build. A
    failed build writes `<key>.failed.json` (honored 24 h with the same Bun
    version); an executable that cannot be SPAWNED because the FILE is
    unusable (ENOENT / EACCES / EPERM / ENOEXEC) is dropped by
    `forgetCompiled` under the same mark — no rebuild loop — while a refusal
    of the moment (EAGAIN, ENOMEM) drops nothing: a day of interpreted
    launches must not follow one hiccup. A file damaged in a way the OS
    names otherwise (an errno outside that list, a trial killed outright) is
    dropped by nothing either: every launch falls back interpreted with its
    warning until the next build builds over it.
    `ZCODE_ACP_COMPILE=0` is obeyed wherever a build would start, an explicit
    `__compile` included.
  - **Identity comes from ONE build-time constant** (`--define
__ZCODE_ACP_STANDALONE__`, read only in src/standalone.ts:
    `{sourceRoot, fingerprint, version, launcher}`). Inside the executable
    `import.meta.url` / `process.argv[1]` are virtual (`/$bunfs/...`), so a
    package file that must be READ from disk goes through
    `packageFile("dist/…", ordinary)` and `createRequire` anchors on
    `packageRequireAnchor()` — a path derived from a module URL finds
    nothing. `readCodeFingerprint()` without a dist answers the BAKED
    fingerprint there, never the dist's: a rebuild must not relabel a
    running process. **The fingerprint is the identity of everything an
    executable bakes — the dist AND the package facts beside it**
    (caught in review 2026-12-12): `write-code-fingerprint.mjs` hashes
    `package.json`'s `version` and its `dependencies` /
    `optionalDependencies` / `peerDependencies` declarations in with the
    `.js` files. A release that changes only those rewrites no `.js` file,
    and with the dist alone hashed the executable of the release before was
    reused — still reporting the old version, so `/api/upgrade` restarted
    the hub onto the same executable at every call. A forced reinstall of
    the SAME version that re-resolves a floating dependency is still not
    seen (left as is).
  - **A compiled executable must NOT read the OS keyring itself**: macOS
    keychain ACLs are per code signature and Bun executables are ad-hoc
    signed, so every rebuild is a new application with a new "allow access"
    prompt — and a bridge nobody watches would sit on it. `credential-store.ts`
    spawns `dist/backend/keyring-read.js` under a real interpreter
    (`plainRuntime()`: a Bun >= 1.4, else the baked launcher while it is
    still installed, else a Node on the PATH — uninstalling Bun must not
    strand the helpers on a machine that still has a Node;
    `ZCODE_ACP_RUNTIME=node` puts that Node first, as it does for an
    ordinary launch) and takes the
    password from the pipe, never from an argv — and asks on EVERY key ask,
    never caching: the ordinary path reads the vault on each decrypt pass and
    cipher op too, because the desktop may replace the key (a store reset, a
    new sign-in), and a process still holding the old one can neither read
    the store nor encrypt anything the desktop can open again (upstream fixed
    exactly that in its own cipher). A failure is said once per process.
    `openKeyringEntry` (keyring.ts) is the single home of the platform rule.
    The hub itself changes identity the same way once it handed over in
    place: a launchd-relaunched hub IS the ad-hoc executable, so a TCC grant
    keyed to its code (the Automation ask of the Ghostty `osascript` path)
    may need a new approval per build — unverified; probing it would put a
    prompt on the user's screen.
  - **Whatever is WRITTEN to disk names a dist file, never the executable** —
    the executable sits at a cache path a newer build sweeps. The hub's
    terminal script goes through `diskCliLaunch()`; its launchd job keeps the
    argv it always had (`distFileLaunch` → an interpreter and
    `dist/bin/hub.js hub`), and only a hub born inside an executable routes
    that job through the dist's CLI entry. Same for the launch a STALE executable hands back:
    the DIST builds the executable of the day (`compileInChild` — the dist's
    own `__compile`, never the old binary's build logic), then the launch goes
    to `<source>/dist/cli.js`. A Bun-hosted dist first hop therefore starts no
    build but DOES take an existing executable, or that hand-back would
    spend its whole life on the dist (a hub restarts rarely).
  - **Nor is the executable's path HANDED to a process that keeps it** — the
    retired Martty TUI used to keep its agent's argv for the window's whole
    life; the desktop app replaced it, and the same rule stands for any future
    long-lived launcher. Each spawn hands over to the executable of the day and
    is replaced, so no interpreter stays parked. The cache root is resolved
    ABSOLUTE for the same reason (`cacheEnv`): a relative `ZCODE_HOME` put a
    relative path on the serve bridges the hub spawns in the workspace's
    directory. Left as is, on purpose: `forgetCompiled` drops on ENOENT /
    EACCES / EPERM / ENOEXEC, so a refusal that belongs to ONE caller's
    sandbox (a profile denying exec of the cache path — this repo's own allows
    exec) costs every launch the executable for a day (interpreted, as before
    the feature); and the bound
    of `compileInChild` kills the `__compile` child alone — a `bun build` that
    hangs may outlive it, and its partial is the next build's to drop.
  - **An executable names its own path only while its dist has not moved on**
    (caught in review before release): the first build of the new dist sweeps
    the old entry at once — UNDER the processes still running from it (a hub,
    a serve bridge, an editor bridge: the inode lives on, the path is gone).
    So once `standaloneIsStale()`, `packageLaunch` goes through the dist's
    CLI entry (which finds the executable of the day) and
    `inlineScriptLaunch` through a real interpreter; the hub's restart and the
    serve bridges it starts after an upgrade otherwise died on ENOENT. A dist
    that is merely GONE is not stale: the executable then keeps naming
    itself, there is nothing else left to run. **The switch is read here
    too** (caught in review 2026-12-12): a launch made from INSIDE a current
    executable with `ZCODE_ACP_COMPILE=0` (or `ZCODE_ACP_RUNTIME=node`) is
    handed to the dist entry the same way, without a build — a hub running
    inside one names the executable for the bridges it starts, in a
    login-shell env, past the dist entry that would have read the switch —
    and only while that entry exists. **Its own FILE counts too** (review
    2026-12-12): nothing left at the executable's path while its dist is
    still there is stale as well — what a rollback finds after the newer
    dist's build swept the entry; the fingerprints agree again, and processes
    still running inside it would name a path that starts nothing (a hub's
    respawn, the backend watchdog). A dist that is gone stays NOT stale,
    whatever became of the file.
  - **The handover REPLACES the process that started it — no interpreter is
    left parked beside the bridge** (2026-12-12, measured on Node 22.23 /
    22.24 / 24.24 and Bun 1.4.5): `replaceOrMirror` (src/runtime.ts) calls
    `process.execve` (POSIX, Node >= 22.15, Bun) — the same pid, the stdio
    it was started with, its own exit code and signals. Before, the first
    hop (`node dist/index.js`: what every editor, terminal and launchd job
    starts) stayed for the bridge's whole life to mirror the child's exit —
    ~53 MB per bridge on Node (a parked Bun first hop is ~10 MB), as much
    as the executable it started — and SIGTERM killed that first hop and
    orphaned the bridge. Two facts the code stands on:
    - **A failed `process.execve` is NOT an exception in Node — the process
      ABORTS (exit 134)**, whatever the docs' "will never return, unless an
      error occurred" suggests (Bun throws). So nothing reaches it on a
      guess: `refusedByTrial` first starts the launch's own program once in
      a child — `--version`, every stdio stream ignored, `BUN_BE_BUN=1` so
      the executable answers as Bun, bounded at 5 s — and a refusal there
      (ENOENT / EACCES / ENOEXEC / EPERM …) is the one the spawned handover
      always met, with the same fallback and the same drop of an unusable
      file. The trial costs ~10 ms; the Bun `detectBun` probed in this very
      process is not tried again (`startedHere`). A trial that ran but did
      not exit cleanly proves nothing: the launch falls back and the file
      stays (before, such a launch died with the child's exit code).
    - A replacement discards everything of the first hop without an `exit`
      event — safe because both entries hand over before they touch stdin
      (data an editor wrote before it waits in the pipe) and no module
      registers exit-time cleanup (checked).
      Where the process cannot replace itself (Windows, a Node older than
      22.15) the launch is spawned and this process stays beside it to mirror
      its exit — and on THAT path **Node THROWS most exec failures**: only
      EACCES / EAGAIN / EMFILE / ENFILE / ENOENT arrive as an `'error'` event;
      EPERM and the ENOEXEC of a damaged executable are thrown by `spawn`
      itself, which the spawn path catches (caught in review 2026-12-12).
    - **The file is looked for again between the proof and the
      replacement** (review 2026-12-12): the trial takes time, and a build
      that lands in it sweeps the file an older executable names — a
      replacement that finds no file aborts (134), so that one launch falls
      back instead of replacing.
    - **A handover never carries `BUN_BE_BUN` on** (adversary finding
      2026-12-12): the switch is set for ONE child, and only `dist/cli.js`
      deleted it — `BUN_BE_BUN=1 node dist/index.js` handed the launch to the
      executable in CLI mode, which read the bridge's own `server` as a
      script name (`Script not found`, exit 1, no fallback).
      `replaceOrMirror` strips an inherited switch from every launch that
      names no environment of its own; a launch that names it keeps it, being
      that very child (the executable acting as Bun for the dist entry).
    - **A handover forwards a launch's arguments, except those of an entry
      that reads none — the `zcode-acp-server` alias and `dist/index.js`**
      (review 2026-12-12): each is the stdio server whatever follows it
      (`resolveInvocation`, cli.ts; index.ts reads no argv), so `handOver`
      gives the executable its entry alone. Forwarded, `--backend pi` after
      either was nothing interpreted and started a pi relay once an
      executable existed.
  - **`BUN_BE_BUN=1 <executable> -e <script>` (or `--smol file.js`) is how
    the executable acts as Bun** — the backend watchdog, and the last resort
    when no interpreter is left; `dist/cli.js`'s main deletes the variable
    first thing so it never reaches a grandchild. That resort serves ONE
    child: whatever it starts in turn finds no interpreter either. Left as
    is — on a machine with neither Bun nor Node the `zcode` backend cannot
    run at all.
  - **`BUN_BE_BUN=1` turns ANY Bun-built executable into the Bun CLI — never
    start one with free-form words (incident 2026-12-12)**: a reviewer's
    throwaway probe executable, started as `BUN_BE_BUN=1 <probe-exe> a b`
    with the shell's cwd silently back at the repo root, ran `bun add b`
    there — package.json (`+b`, `+trustedDependencies`), a `bun.lock`,
    node_modules relaid by Bun, and through Bun's lifecycle the REAL
    `postinstall`: an executable built into the real
    `~/.zcode/v2/acp-compiled/` and `POST /api/upgrade` to the LIVE hub,
    which restarted onto it. A probe of a compiled or Bun-built binary is
    ONE command that starts with `cd <scratch> &&` and runs under `env -i`;
    the cwd an earlier shell command left is never assumed. The repair:
    `git checkout -- package.json pnpm-lock.yaml`, drop `bun.lock`, then
    `pnpm install --frozen-lockfile --ignore-scripts` — left undone, pnpm's
    verify-deps re-writes the lockfile from the modified package.json at
    the very next `pnpm exec`.
  - **A fresh executable is trusted only after it has served a launch**: it
    must print this build's version for `--version` (the build-time constant
    parsed and main ran) AND answer an ACP `initialize` as `server` in an
    empty home — the bridge's whole module graph loaded; a bundle failing
    only there would take every editor launch down with it, since the launch
    BECOMES that executable — before the rename, and `build.json`
    is written last, so a half-installed entry is never picked up. **Then it
    is started once more AT ITS FINAL PATH** (`--version`, result ignored;
    2026-12-12): macOS assesses a new executable once, about a second, PER
    PATH — the rename voids the assessment the checks just paid at the build
    path — and left to the first launch it cost 1.0–1.4 s at the ACP
    handshake of exactly the launch a user watches after an upgrade
    (measured on an npm-installed bin link: 1366 ms → 147 ms; the launch
    after a background build 1015 ms → 102 ms; the build itself 2 → 3 s). A
    start that fails THERE still installs: the file served the same start at
    its build path, and the next launch's trial reports and drops it. The build
    child runs in the package's own directory, never in the project the
    launch came from. The key hashes the dist fingerprint + package root +
    platform (two installs never share an entry); the sweep after a
    successful build removes entries whose source moved on, record-less dirs
    older than 10 min and aged started records — a superseded entry younger
    than those 10 minutes is left until the next successful build, the grace
    being unable to tell it from an interrupted install — and touches
    nothing that is not named by a key. Windows never compiles — an explicit `buildBlocker`
    answer (`windows`, force included), not a failed Bun lookup.
- **Desktop 3.12+ writes user-added models to `provider_config.json` and legacy
  config.json has STOPPED syncing — the dropdown must union both, EXCEPT custom
  providers where the personal list is authoritative** (observed
  2026-09-20: a model added in the app landed only in
  `~/.zcode/v2/provider_config.json` `modelConfigRules.providerModelRules`,
  config.json's mtime stayed days stale, and the dropdown built from
  `loadAllModels()` never showed it while the backend registry accepted the
  model fine. Observed 2026-09-28: DELETIONS behave the same way — a model
  removed in the app vanishes from the personal file only, config.json keeps
  it, and the union resurrected it in the dropdown. The desktop also mirrors
  the full custom-provider list into
  `providerConfigRules.providerRules[].config.personalModelIds`, and the
  backend registry knows custom-provider models from NO source but the
  personal file — a config.json-only entry is a deleted-model ghost that would
  fail on switch). `loadAllModels` (src/config/options.ts) therefore merges:
  config.json stays authoritative for enablement/credentials; for CUSTOM
  providers (non-`builtin:`) with ≥1 personal model rule the personal list
  REPLACES config.json's models; for builtin providers the union holds (their
  catalog comes from the account snapshot — a personal rule is an override,
  not a complete list); the personal config also contributes WHOLE providers
  config.json lacks (same `providerSelectable` rule applied to the rule's own
  `config.access.apiKey` / `config.api.baseUrl`). Shapes that bite: personal
  rule ids use the REGISTRY spelling (`account:…` — normalize through
  `configProviderIdFor` before matching config.json's `builtin:*` keys), the
  enabled flag nests under `config.enabled` (not top-level), and models carry
  `config.properties.contextWindow` + `optionSpecs.reasoningLevel.values`.
  `modelContextWindow` and `resolveDefaultReasoningLevel` fall back to the
  personal rule too — a model added after session/create is absent from BOTH
  the captured availability snapshot and config.json, and omitting `options`
  hard-fails a level-bearing `session/setModel`.
- **Cancel is bridge-side first**: `session/stop` is honored on 4.x
  (`stopSession` aborts `activeAbortController`, `server-operations.ts:3054-3071`),
  but ESC must not wait for the backend's terminal event — the turn loop
  returns `cancelled` at once, and the next prompt's turn-attribution gate
  (armed on a recent cancel) drops the abandoned turn's leftover stream. Never
  "wait for the backend terminal event" after a cancel — that made ESC feel
  dead for the whole remaining generation.
- **`session/prompt` ordering**: subscribe to events BEFORE calling `session/send`
  — short turns can complete before a late subscribe catches them.
- **One-shot gateway failures are resent even when the backend marks them
  `retryable: false`** (2026-10-28): the upstream classifier tags provider
  4xx/unknown request failures (`invalid_model_request`,
  `model_request_failed`, `provider_not_configured`) as non-retryable — a
  verdict about the REQUEST shape, not the gateway's health. Relay gateways
  break that assumption (observed live: a local OpenAI-compatible relay
  intermittently answered 400 `invalid_request_error` mid-conversation; the
  resend succeeded — same session, minutes apart, and `attempt:1/11` meant
  the backend's own 10-retry budget never engaged). `isGatewayBlipTurnError`
  (src/translators/tool-helpers.ts) feeds those codes into the SAME bounded
  resend ladder as transient failures (6 attempts, 1s/2s/4s/4s/4s); quota
  (`model_rate_limited`), context-exceeded and model-not-found stay
  terminal — quota has its own wait machinery and a resend cannot fix the
  others. Exhausting the ladder now falls through to the graceful degrade
  (`requestFailed` notice + end_turn) instead of throwing the raw
  TurnFailedError: the pre-fix final attempt bypassed the degrade block and
  hard-stopped the session, and the goal-loop path also lost the structured
  RequestError its quota classifier reads. Do not "tighten" the classifier
  back to retryable-only, and do not widen it by message keywords — the
  code-only match is what keeps quota wording out.
- **A provider content-safety refusal is TERMINAL and must be VISIBLE — a
  resend re-submits the refused request verbatim** (2026-11-27): bigmodel's
  1301 ("系统检测到输入或生成内容可能包含不安全或敏感内容") is absent from
  upstream's business-code table, so it reaches the wire as a FLAT
  `turn.failed` error — `type: "unknown_error"`, `code: "1301"` IS the
  business code (error-payload.ts `selectErrorCode` promotes `providerCode`),
  the provider text repeating it in a leading bracket; a stream ended by the
  provider's filter carries upstream's own content-filter reason instead
  (`attribution.reason: "content_filter"`, model-errors.ts
  `createContentFilteredModelResultError` — "同一上下文重发会被同样拦截").
  `isContentBlockedTurnError` (src/translators/tool-helpers.ts) reads both by
  shape and OUTRANKS the transient and gateway-blip classifiers: every later
  turn re-sends the same conversation context, so a resend can only be refused
  again (observed: an 80-minute turn died on it mid-flight and the next five
  prompts of that conversation failed the same way within seconds each —
  shorter prompts, a re-selected model and a lower reasoning level changed
  nothing). Every TERMINAL turn failure on an ordinary prompt now ENDS the
  turn (`settleFailedTurn`, the same degrade as exhausted retries) with its
  reason sent as a LIVE notice — not persisted, not replayed on a cold
  re-attach; the settled push is what reaches an unattended user — instead
  of failing the request: the desktop app discards `session/prompt` errors —
  it only retracts the bubble, re-queues the draft and re-sends it on every
  later attach (zcode-acp-app session.rs `on_prompt_failed` →
  `flush_pending`) — so the error alone read as "the session suddenly
  stopped and nothing recovers it", and a notice PLUS the error would
  re-refuse the draft on every wake. On a TERMINAL failure, goal-loop and
  sandbox-continuation rounds keep the structured RequestError: their owner
  handles the failure and must not be told to resend. A degraded turn
  resolves `end_turn` carrying a non-enumerable marker
  (`DEGRADED_AFTER_FAILURE`) so `prompt()`'s settled push still says
  "turn failed" with the reason. Wordings: `contentBlocked` (a model from
  another provider, or a new conversation), `turnFailed` (neutral — a plain
  resend cannot fix it), `requestFailed` only where a resend is the way out.
  The bridge cannot and must not work the refusal around — it is the
  provider's verdict on the content; compaction is no way out either (its
  request carries the same context).
- **A task-index row can outlive its conversation, and the App has no way to
  drop it — `POST /api/maintenance/orphan-archives` is the bridge's answer**
  (2026-12-09): the desktop App's archive management deletes a session
  through the CLI's v4 face, whose preview walks the STORE's own `session`
  table and answers `not-found` when the row is absent
  (`bootstrap/.../session-data/permanent-deletion.ts`, `listOwnedSessionTrees`
  in `adapters/.../session-store/repositories/sessions.ts`) — and upstream has
  NO "the bytes are already gone, drop the index row" path
  (`completePermanentDeletion` runs only after a successful delete). So a CLI
  store that was rebuilt/migrated strands `tasks-index.sqlite` rows in the
  archive page reporting `archives.reason.not-found` forever (observed
  2026-12-09: 279 archived rows, ALL with `cli_created_at` — Host-written —
  and ZERO present in `~/.zcode/cli/db/db.sqlite`, whose oldest session is
  ~3 months younger than the oldest such row). Do not chase this as a bridge
  write-timing bug: the bridge's own `session/new` rows carry no
  `cli_created_at`, and the desktop task query hard-filters
  `cli_created_at IS NOT NULL` (`taskIndexRepo.ts`), so bridge rows are
  invisible to the App and never archived. The sweep's rules, each load-
  bearing: the VERDICT comes from the backend's v4 deletion preview alone
  (`src/remote/orphan-archive-endpoint.ts` — `not-found` or `completed` ⇒
  `dead`, everything else INCLUDING a preview failure ⇒ `alive`), so this
  repo never learns the CLI schema; the HUB owns the row write
  (`deleteTaskRows`) and only after a `dead` verdict; candidates default to
  archived rows, `includeLive` is opt-in, and rows younger than a day stay
  out (a session created but not yet prompted has no store row yet and
  previews like a lost one); only index rows are removed, so the route is
  NOT gated on `delete.purge` (no bytes are destroyed); and a bridge that
  answers fewer ids than asked leaves the rest `skipped`, never removed.
  **Never ask the preview per root, and never per workspace** (caught in
  review before release): for a root that still holds artifact files the
  preview runs upstream's artifact reference scan — 13 synchronous
  full-table scans, 27 s for the heaviest one on the observed 7.4 GB store,
  blocking the asked backend's event loop — so the per-root first cut burned
  its whole 30 s timeout on every live session (62% of the observed visible
  rows) and answered nothing. The bridge therefore pre-filters with
  `probeGoneBackendSessions` (the #376 oracle, `session/list {sessionIds}`:
  a session the store still LISTS is alive by construction) and sends only
  the no-longer-listed ids to `deletionPreviewBatch` (≤ 100 per call; the
  scan runs once per BATCH, which is why that face exists). The hub asks ONE
  fresh ZCode serve bridge for the whole sweep (`pickSweepBridge` — the store
  is machine-wide): the per-workspace first cut incubated a backend per
  project (53 on the observed machine) and asked the live ones. And one
  request covers the whole scope — a capped window starting at the first row
  never advances past a run of rows that are all alive.
- **Auto-compact runs DETACHED from the turn that armed it — do not re-couple
  them**: `runOneTurn` arms it on end_turn; the `finally` starts it only AFTER
  `pendingTurns` cleanup + `running:false` (`runAutoCompactDetached`). The old
  blocking shape kept the FINISHED turn registered through the whole
  compaction, so any cancel or follow-up prompt preempted it — stopBackendTurn
  killed the compaction's internal AI turn, `waitForTurnIdle` read the dead
  lock as "released", and the bridge
  reported a FALSE "✓ compressed" while the context never shrank (observed
  from the App 2026-09: compaction "failed" whenever the user stopped or
  resent during the 🔄 window — the reply was done, the spinner wasn't, so
  users ESC'd into the kill chain). The DEEPER cause of "compacts but nothing
  shrinks" was the unanswered runtime-headers ask (see the 3.12 bullet above)
  — 3.12+ `session/compact` submits `/compact` as a background prompt and
  swallows its failure into an event the bridge never saw; both layers are
  now fixed. (Source 2026-09-21: the swallow target is a `state.updated`
  broadcast with mutation reason `session_compacted` /
  `session_compact_cancelled` / `session_compact_failed`,
  `server-operations.ts:2082-2119` — real compact failure is now OBSERVABLE
  on the v3 stream and WIRED into the bridge's success reporting:
  `ZcodeBackend.onCompactOutcome` records the reason per session and
  `compact()` reads it after the lock wait — a `session_compact_failed` /
  `session_compact_cancelled` outcome warns "context NOT compressed" instead
  of assuming success from the RPC ack.) Invariants that must stay: single-flight per sid
  (`server.autoCompactInFlight` — keyed by the BACKEND sid and covering manual
  /compact too, not just auto), with the busy-retry extended to the compact
  settle bound instead of failing. The
  flag is set at ARMING, a below-threshold check included, and V2 reads it as
  `running` (`phaseOf` → `busy`): the settled turn's idle-only follow-up —
  `offerPromptSuggestions` — therefore chains on the promise
  `runAutoCompactDetached` returns; offered straight after the arming it saw
  that flag and was dropped after EVERY `end_turn` (2026-12-02 — the App's
  next-input suggestions had not appeared behind a settled turn since the V2
  face shipped). Backend-owned turns arm the compaction under the same rule
  as `runOneTurn` (`runOrphanTurn`'s finally: end_turn alone — never a user
  stop, never a stall-recovered end — and only when nothing else took the
  session) — until 2026-12-02 that path armed nothing, and on the V2 face
  most turns are backend-owned, so the threshold was never reached from
  there. **A turn the USER stopped arms NOTHING (2026-12-08; it used to arm
  on a user cancel too)**: the compaction reads as busy for its whole run
  (`autoCompactInFlight` → `running`; 190 s measured on a full context), so
  every stop of a long turn left the client spinning with Cancel where Send
  belonged, and a second stop inside the window is ignored by design (ESC
  must not kill a compaction) — reported as "the stop integration does not
  work" (2 of that day's 5 stops sat in exactly that window). The
  un-compacted context rides into the next prompt, whose own natural end
  arms the compaction; the backend's mid-turn compaction stays the backstop.
  Do not re-add the cancel arming without first making the compaction window
  invisible to the client phase. The
  compaction window is reported as BUSY by `compact()` itself (extensions.ts:
  broadcast `running:true` at entry — every client, every entry path — settle
  in the finally; `maybeAutoCompact` no longer raises its own indicator) —
  a client that tracks only turns would otherwise read the whole window as
  idle, drop its spinner, and offer Send where Cancel belongs (manual /compact
  had exactly that hole: the prompt hit the backend's compact lock and died as
  "backend still busy" instead of queueing). A prompt landing
  in the window is HELD, never queued behind the lock: `runPrompt` announces
  the neutral `autoCompactHeld` notice and waits via `waitForAutoCompactIdle`
  BEFORE the turn registers and BEFORE the listener subscribes — the only
  residue-free place to wait. A subscribed listener would accumulate the
  compaction's whole internal-turn stream as this prompt's own output once the
  lock releases (its turn.completed even ends the turn before the real reply
  starts; observed as corrupted follow-up turns). After the wait the prompt
  runs the normal send path, and the send loop's busy-retry absorbs the tail
  where the flag cleared but the backend's lock is still held. Only a
  compaction that outlived `AUTO_COMPACT_SETTLE_MS` (330s) falls back to a
  rejection with the `autoCompactBusy` resend notice — never a silent drop.
  Flows with no user to resend use the same pre-subscribe wait
  (`waitForAutoCompactIdle`): goal-loop rounds retry via
  `turn.compactRejected` — the neutral `autoCompactGoalWait` note, never the
  resend notice; a round rejected TWICE throws → `paused-crash`, never counted
  as a completed round — and sandbox continuations wait at prompt entry.
- **Preempt lock**: concurrent prompts for the same session are serialized via
  `withPreemptLock`. Don't bypass it — two simultaneous turns corrupt the listener.
- **The lazy-alias store (`~/.zcode/v2/acp-lazy-sessions.json`) is shared by
  EVERY bridge process and must never be written non-atomically**: it maps lazy
  placeholder ids → cwd/backend id and is the only recovery for an idle editor
  thread after a bridge restart. A torn/interleaved whole-file write corrupts
  it, the next reader treats corruption as `{}` and the overwrite wipes all
  aliases — the thread then fails with the backend's cryptic "Session ID
  不存在" (observed 2026-09; a vitest run racing a live Zed bridge did exactly
  this). Writes go through `persist()` (temp file + rename + stale-tmp sweep +
  merge-at-write) — never `writeFileSync` the store path directly.
  **Since #595 (2026-12-25) `persist()` also holds ZCode's cross-process
  file lock** (`settings/file-lock.js`, a `<store>.lock/` directory) around
  the WHOLE fresh read → edit → rename: merge-at-write alone still lost a
  record — bridge A paused before its rename, bridge B saved a backend id
  for another alias, A's rename restored B's old placeholder, and a fresh
  process answered `session/create` instead of recovering the conversation
  (the PR's two-writer reproducer). The store functions return promises
  that never reject — a lock timeout (8 s cap) or an unreadable store is a
  warning, and an unreadable store is never overwritten; lookups stay
  synchronous, drop expired placeholders at once and prune them under the
  lock in the background. A request that materializes a placeholder
  dispatches at once and awaits the save only before answering success
  (`resolveSessionForRequest` → `aliasSaved`; `ensureRealSession` is the
  standalone wrapper that waits and re-checks the backend generation) —
  never await the save ahead of the dispatch, a later request would
  overtake the first. A bridge still on the unlocked write is outside the
  guarantee while it lives. Tests run
  under a hermetic temp HOME (`tests/setup/hermetic-home.ts`, set by direct
  `process.env.HOME` assignment so `vi.unstubAllEnvs()` cannot leak back to
  the real HOME), and it FAILS CLOSED — no test of the file runs — when the
  host's own `os.homedir()` does not answer inside the temp dir (Node follows
  the reassigned HOME at call time; Bun resolves it once at launch, so a
  `bun --bun x vitest` run must be started with `HOME="$(mktemp -d)"` — the
  2026-12-08 rewrite of the real credential store was a Bun run without it;
  and because the setup then reassigns HOME to a temp dir of its own, Bun
  keeps answering the LAUNCH dir and EVERY file is refused — observed
  2026-12-09: no vitest file runs under Bun at all, even started safely, so a
  Bun host is verified by a targeted probe under a closed HOME, never by the
  suite);
  the same setup DELETES `ZCODE_ACP_REMOTE_ORIGIN`, because a vitest run
  started from inside an incubated bridge inherits it and the session-close
  endpoint would signal the REAL process tree from a test (observed live
  2026-09-08 — the run killed its own host window). Keep new tests store-safe
  by default and don't bypass the setup file.
- **The bridge's data root has a MIDDLE rung: `ZCODE_DATA_BASE_DIR`** (source
  2026-12-08, v4.2.0): `zcodeHomeDirFor` (utils.ts) resolves `ZCODE_HOME` >
  `$ZCODE_DATA_BASE_DIR/.zcode` > `~/.zcode` — the backend's own order for the
  env (`getDataBaseDir`, `packages/services/src/paths.ts:80-92`; the CLI reads
  the env alone, `adapters/src/config/config-factory.ts:603-610`). The
  variable names the PARENT of `.zcode`, and the desktop passes it to its
  agents once the data directory was moved; a bridge that ignored it read
  `~/.zcode` while the backend it spawned read `<base>/.zcode`. The bootstrap
  `dataBaseDir` in `~/.zcode/v2/setting.json` is the desktop main's own
  (`desktop/src/main/desktopDataBaseDirBootstrap.ts`) and is deliberately not
  read — nothing the bridge spawns reads it. `ZCODE_CREDENTIALS_FILE` is not
  honored either: upstream sets it only as a Source Server Core's process
  assembly and deletes it at desktop boot. `crash-guards.ts` keeps a COPY of
  the resolution (a static import cycle keeps it off utils) — a change to the
  rungs is a change to both — and the hermetic setup DELETES the variable so a
  developer's export cannot pull the suite off the temp HOME.
- **A project access token expires by its RELATIVE lifetime, and the account
  scope is off the login's access token** (source 2026-12-08, v4.2.0
  `packages/shared/src/project-access-token.ts:214-222`,
  `accountProviderRequestAuthService.ts:125-149`): the local expiry is
  `startedAt + expiresIn` alone — the server's absolute `expiresAt` is on the
  SERVER's clock and a format check only; under the old `min` of the two a
  machine clock ahead by more than `expiresIn` read every fresh PAT as expired
  (`project_token_invalid_response` on each issue). A PAT the server really
  expired comes back as a 401 and is re-issued through the reject fingerprint.
  `accountScopeFor` hashes family / plan kind / team ids / the ZCode JWT — not
  the login token: the desktop rotates that in the background, and a scope
  that moved with it answered a running task's retry
  `project_token_scope_invalidated`, which nothing retries (a new login always
  brings a new JWT, so an account switch still moves the scope).
- **NEVER write a credential store outside the hermetic HOME — the real one
  holds the desktop's sign-in, and the bridge can only read it** (incidents
  2026-12-07 and 2026-12-08): the real `~/.zcode/v2/credentials.json` was
  found overwritten with a test fixture value (`{"fromEnv": "<enc:v2:env …>"}`
  — byte-identical to what `tests/credential-cipher.test.ts`'s `fromEnv`
  write left behind), and with `zcodejwttoken` and every `oauth:*` entry
  gone. Model turns kept working (the legacy `config.json` API key) but all
  four coding-plan providers' reset cards answered
  `coding_plan_zcode_jwt_required` — reported as "the feature is completely
  unusable". No bridge code writes that file; only a re-login in the ZCode
  app restores it. Root cause (2026-12-08, replayed): the suite's hermetic
  HOME is a reassigned `process.env.HOME`, which `os.homedir()` follows on
  Node but NOT on Bun (resolved once at launch) — under `bun --bun x vitest`
  every `homedir()` path was the REAL home, and the test's fixture store
  landed on the real file. Guards since: the hermetic setup deletes
  `ZCODE_DATA_BASE_DIR` / `ZCODE_CREDENTIALS_FILE` /
  `ZCODE_CREDENTIAL_SECRET(_FILE)`, FAILS CLOSED when the host's
  `os.homedir()` does not answer inside the temp dir, and no test writes a
  credential store file any more (that block is gone; a store-writing
  `credential-secret` would RE-KEY real `enc:v2:env` entries). A store that
  decrypts but holds no sign-in now answers a typed
  `SignInRequiredError` (`src/settings/errors.ts`): `code` stays
  `coding_plan_zcode_jwt_required` / `coding_plan_maas_jwt_required` for a
  client to match (`/settings/all`'s `resetCards.reason`), the message says to
  sign in again — never collapse the two back into a bare code.
- **DWF journal rows can LIE about a living run — the hub corrects them
  server-side; never trust `dwf_run.status` for liveness** (source + live
  2026-10-02): upstream's orphan reconciliation (`reconcileOrphanRuns`,
  bootstrap.app, runs at EVERY app construction) assumes "no in-flight run in
  MY process registry ⇒ every non-terminal row of this session is a dead
  process's leftover" and writes `stopped(interrupted)` onto runs still
  executing in ANOTHER process — observed live: a second process constructed
  the ai-hot-app session (11:44) and marked a run interrupted that kept
  dispatching sub-agents until it truly completed 2.5h later; the row never
  flips back mid-run, so every journal read (v3 `workflows/runs`, global
  scope included) reports "stopped" for the whole flight — the reported "有
  运行中工作流但活动列表为空". The TRUSTWORTHY live read is the session-scoped
  v4 registry overlay (`/settings/workflow-runs?sessionId=` →
  `v4/conversation/workflowRuns` → `listRunsForSession`, upstream comment:
  "否则这一面会独自显示一个被外来写入标死的 run" — its live registry beats the
  foreign journal write). `buildWorkflowOverview` (workflow-overview.ts)
  therefore probes rows carrying `stopReason:"interrupted"` against the owner
  WORKSPACE's bridges and joins by `runId`, overriding the false verdict (and
  setting `ownerInstanceId` from the answering instance — the live-truth
  owner wins over the session-listing heuristic, which can pick a sibling
  bridge that merely lists the same alias); keep every NEW liveness consumer
  on the same read, not the journal. Two traps that shaped
  the probe: (a) the parent session reads IDLE while its workflow flies — a
  "running sessions only" trigger misses exactly the reported case; (b) the
  row's `acpSessionId` spelling differs per bridge (editor alias vs backend
  id) — probe each instance with ITS OWN listed session ids, never the row's.
  App side: the page polls every 5s unconditionally while open (a
  falsely-terminal row would keep a "looks live" gate off forever). Also:
  the engine's own settle (run-settled event) OVERWRITES the interrupted
  verdict when the run truly finishes — a row that later reads completed does
  not mean the correction was unnecessary during the flight.
- **An engine's quota comes from wherever that engine offers it, behind a
  cache of its own — request-driven, so the sweep waits only on the request
  that finds it aged** (2026-12-04): ACP has
  no account surface (SDK 2.12.0's stable and unstable schemas define no
  account method), and `agy acp` advertises none — `account/info` and
  `account/usage_stats` both answer -32601, and `availableCommands` is empty
  on `session/new`. The one way outside a session is the CLI's own `/usage`
  slash command run headless: `agy -p /usage --output-format json` answers a
  local command (`num_turns: 0` — no model turn) with
  `command.data.groups[].buckets[]`; measured about 4.5 s on 1.5.21, and it
  answers while a relay's `agy acp` runs. The BRIDGE reads no credential, but
  the run is the CLI's whole start and it signs ITSELF in (print mode's
  "silent auth": its own keyring login, an expired token refreshed), writing
  one `cli-*.log` per run — so a CLI run happens only when a request finds
  the cache aged, never on a timer (owner, 2026-12-04: request-driven, and
  the cache may be long).
  `src/quota/antigravity.ts` therefore keeps a cache of the section's own
  inside `accountUsageStats()`: an answer stands 30 min, anything else 30 s
  (`unavailable`; and `not_configured`, because the engine's profile exists
  on EVERY registry and the CLI may just have been installed). Inside the
  TTL a request reads the cache and starts no CLI. A request that finds it
  aged, or nothing cached, WAITS for a new query (one at a time, ≤8 s —
  under the clients' 10 s deadline; past it the previous answer, else
  `unavailable`). NOT stale-while-revalidate: `/api/quota` is pull-only on
  both clients (fetched when the quota card or page mounts, on the refresh
  tap, after a reset card is spent, after a hub switch — nothing polls it),
  so an aged answer served first stayed on screen until the next open. The
  desktop's 60 s poll is the DOCK line (`getQuotaDock`, 15 s TTL), and it
  reads this section too (`formatAgyDockSegment`) — with the 30 s re-ask
  that was a CLI run a minute for as long as the login stayed unusable. A
  reply that is not the usage command's answer (a CLI too
  old for the headless command sends the prompt to the model) reads as
  `unavailable`, never as quota. **The read runs by default and checks the
  login only AFTER a failure** (owner, 2026-12-28): a run that answered
  nothing is read for the CLI's own verdict — `authentication required`
  means it could not sign ITSELF in, the periodic read STOPS, and no CLI
  starts for 30 min (`SIGNED_OUT_RECHECK_MS`: signed out is a state a human
  changes, so the next run is the next check); every ask in between gets
  `unavailable` at once. Any other failure keeps the 30 s re-ask — signed
  in and offline, the CLI answers `status: "ERROR"` with the command's own
  failure. And **the run must never be able to open a browser** (2026-12-28,
  live on 1.5.21): a stored login whose token expired and whose refresh
  cannot reach Google fails print mode's silent auth, and the CLI then
  starts an interactive OAuth flow — the browser FIRST, the
  controlling-terminal check after ("triggering interactive OAuth" in its
  `cli-*.log`). `detached` + stdin ignored do not prevent it: the "not
  logged in and no controlling terminal; cannot complete interactive login"
  exit guards a CLI with NO stored login at all (the earlier note here read
  that off the binary strings, without a live expired login). **The opener is
  a BARE command name resolved on the run's PATH — `BROWSER` is not read at
  all** (2026-12-28): a live expired login under a dead proxy, `BROWSER`
  pointed at a recording stub, went into the interactive flow and never
  called the stub. `auth.browserCommand`, disassembled from the 1.5.21
  binary (it is stripped — `go tool objdump` answers nothing; the pclntab
  sits in `__TEXT,__lrodata_gopcln` and reads through `debug/gosym`),
  answers `["open", url]` on darwin, `["xdg-open", url]` on linux,
  `LookPath` over `termux-open-url` / `xdg-open` on android and
  `[..., "url.dll,FileProtocolHandler", url]` on windows; the `BROWSER`
  string in the binary belongs to something else. The run's `PATH` therefore
  starts with `<zcode home>/v2/agy-no-browser/`, whose `open` and `xdg-open`
  scripts exit at once (`withoutBrowser`; POSIX only — a home that cannot be
  written leaves `PATH` alone with one warning, and the stopped read then
  bounds the damage to one page per re-check), on top of the no-terminal
  spawn. A run that prints "Authentication required. Please visit the URL to
  log in" is killed and classified at once — left alone it sits out the
  CLI's 60 s login wait. `agy acp` never logs in by itself: `initialize`
  answers `authMethods`, and the relay's `authenticate` is the client's
  explicit call alone (no interactive flow in any of the machine's 172
  `acp-server-*.log`). Tests: `tests/quota-antigravity.test.ts`.
- **Quota exhaustion (1308 family) is WAITED OUT bridge-side — no component
  upstream ever schedules the "after the reset" continuation** (2026-10-02,
  source-verified): both the workflow policy (`workflow-model-failure-policy.ts`
  WORKFLOW_QUOTA_PROVIDER_CODES → `stopRun` → `stopped(provider)` +
  `ProviderStopDetails{kind:"quota", resetAt?}`, notification text "after the
  reset, call ResumeWorkflowRun") and the /auto loop (turn failure 1308) stop
  and expect a HUMAN/MODEL to act later — with the app asleep nothing does, and
  that was the reported "配额恢复后不自动继续". The bridge owns the waiting now
  (`quota.autoResume`, default on, `ZCODE_ACP_QUOTA_AUTO_RESUME=0` opts out):
  (a) `/auto` driver — on a classified quota failure it pauses the round loop
  WITHOUT ending it, waits for the reset (provider `resetAt` ← Retry-After, else
  the fresh quota card's earliest future `nextResetTime` at ≥98% used, else an
  exponential backoff ladder), then re-enters `runRounds`; ESC//auto pause//auto
  stop take effect within a 30s sleep chunk, and the recovery count is bounded
  (6) so a truly stuck provider still ends in a pause. (b) Workflow watchdog —
  `src/workflow/quota-resume.ts` scans `workflows/runs` (one session-less RPC,
  live backend only, NEVER spawns) for `stopped(provider)` rows, reads each
  parent session's `v4/conversation/workflowRuns` summaries (the failure MESSAGE
  with the `[1308]` bracket is the only quota signal that travels — the summary
  carries no structured providerStop), and schedules a persisted resume in
  `~/.zcode/v2/acp-quota-resumes.json` (shared store, temp+rename merge-at-write
  like the dismissals store). `fire()` re-checks everything at due time — the
  quota card first (a future reset defers WITHOUT burning an attempt), then the
  live run state (running again / completed / not resumable → drop), then sends
  the same `resumeWorkflowRun` command the App's Resume button uses; an accepted
  resume is re-verified after 10min (stopped again → attempt + backoff); ≥6
  attempts announces "resume manually" and drops. The serve bridge's idle-exit
  is EXEMPT while one of its project's resumes is pending (`hasQuotaResumePendingForCwd`)
  or a live /auto loop exists (`server.goalLoops.size` — its quota wait
  registers no turn either) — exiting would kill the only actor able to
  continue while the app is asleep. `workflow_disabled` retires only for a
  REAL verdict: the no-verdict rejection (`gate mode=unknown …` — no backend
  verdict yet) backs off and retries instead of retiring the entry machine-wide
  off one network blip (until 2026-11-24 that face also covered a failed
  client-config fetch; a fetch failure now reads onDemand and never produces
  `workflow_disabled`). Cross-process single-flight: the side-effecting tail of
  a fire runs only under a lock-protected `firing:{pid}` claim on the store entry
  (`claimFire` via the shared settings file lock) — and ALL store mutations
  (schedule merge / reschedule / retire) serialize on that same lock, because
  an unlocked whole-table write could erase a sibling's live claim; a claim
  whose write does not persist is NOT granted (fail closed). So two bridges of
  one workspace (editor + serve) can never resume the same run twice — a
  money-level double execution; a retired (`gaveUp`) entry is never
  re-scheduled by a later scan of the same journal row, and an overdue
  abandoned entry is pruned only past the TTL while a future-dated wait (a
  weekly window's reset) survives it. Classification lives in `src/quota/resume.ts`: structured
  `providerStop.kind` is authoritative, code sets are read by SHAPE
  (RequestError.data / turn.failed cause / WorkflowErrorJson), and the message
  fallback is deliberately narrow (non-retryable + rate_limited + quota wording).
- **A store-recovered alias is NOT resident; "Session not found" ≠ "Session is
  not active" (same -32004!)**: after a bridge restart, `ensureRealSession`'s
  durable-store branch runs the SAME eviction guard as in-memory mappings
  (`ensureBackendResident` in handlers/session.ts): resume-before-first-use,
  seeding `sessionCwds` from the record cwd — except via `resolveResumeTarget`
  (`{ensureResident:false}`), because load/resume do their own resume and THAT
  one must carry the client's freshly declared mcpServers (#193). A backend
  that no longer STORES the session answers resume with "Session not found"
  but setModel/setThoughtLevel with "Session is not active" — identical error
  codes, so `isSessionGoneError` matches on the message text; a gone session
  throws the actionable `messages().sessionEvicted` error instead of deferring
  to the misleading wording (observed 2026-09-18: every model/thought switch
  on a deleted thread failed as "Session is not active"). Probed same day:
  3.12+ `session/resume` rejects BOTH `runtimeModel` and `model` keys
  ("Unrecognized key") — the resume overlay fallback is legacy-build-only, a
  not-found resume never retries the overlay, and a schema-rejected overlay
  rethrows the ORIGINAL failure (the old code masked "Session not found"
  behind "Unrecognized key: runtimeModel"). **On >= 0.17.1 backends the stale
  stamp is settled by an authoritative probe first** (2026-11-02): the
  backend's `SessionLifecycleController` exposes `session/lifecycle/getState`
  (strict `{sessionId}`, side-effect-free, snapshot `{sessionId, state,
generation, revision, lastError}` with states unloaded/starting/ready/
  stopping/faulted; a session it no longer STORES answers "Session not found:
  <sid>" — `isSessionGoneError` matches it as-is). `ensureBackendResident`
  probes before reloading: `ready` merely refreshes the stamp (subscribers /
  interactions / queued commands keep residents alive well past the bridge's
  5-min TTL — the blind full-resume reload ran pointlessly on every stale
  stamp), `gone` throws the evicted error before any reload, everything else
  keeps the reload. The availability verdict is pinned per backend generation
  (`server.backendLifecycleApi`, reset on respawn); an unexpected -32601 is
  paid once and then skipped. The standalone `session/lifecycle/changed` NOTIFICATION (full
  snapshot payload, NOT a session/event) feeds `applyLifecycleSnapshot`
  (wired via `ZcodeBackend.onLifecycleChanged`) as INVALIDATION only: every
  non-`ready` transition (starting/stopping/unloaded/faulted) voids the
  stamps of ALL ACP aliases mapping to that backend session — a
  resident-pool eviction surfaces immediately instead of at the next
  BACKEND_RESIDENT_TTL_MS boundary. `ready` deliberately does NOT re-stamp:
  instance-ready and projection-applied are two separate completion
  conditions upstream (session-runtime-lifecycle.md), and a foreign
  activation (the v4 gateway's cold-resume behind renameSession, an
  automation wake) rebuilds the runtime WITHOUT the bridge's per-load
  mcpServers/toolDenylist — blessing it would let session/load skip its
  resume flight + settle and replay from a possibly mid-hydration projection
  (the replay-race hole). The getState probe is the ONLY ready-verifier, and
  it fires on non-replay paths alone. Related wire fact: `session/resume` on
  an already-resident session is a no-op for config — upstream
  `activateSessionRuntime` early-returns the existing record without
  re-applying resume params — so the pre-0.17.1 blind reload never re-sent
  mcpServers to a still-resident session either. Do NOT replace the reload's
  `session/resume` with `session/lifecycle/ensureReady`: the resume carries
  mcpServers (#193) and toolDenylist (#340), which ensureReady has no field
  for. `stop`/`restart` stay unused (bridge-side close/reload semantics are
  already correct).
- **AGENTS.md is workspace-scoped**: the global `~/.zcode/AGENTS.md` also exists;
  this file takes precedence for this repo.
- **WS proxy frame type**: the SDK's WS server drops non-text frames, and
  `ws.send(buffer)` defaults to a BINARY frame. The hub proxy must forward with
  `{ binary: isBinary }` — losing the flag silently eats every proxied message.
- **Broadcast loser promises settle late**: after first-response-wins, aborted
  loser requests resolve/reject only when the peer answers the cancellation.
  Every raced promise needs a no-op `.catch` or Node crashes on
  unhandledRejection. See `src/remote/broadcast.ts`.
- **History replays are per-connection, NEVER broadcast** (observed 2026-09-21:
  with editor + TUI + app attached to one bridge through the hub, every
  client's session/load / resume / load_earlier (`_zcode/session/load_earlier`
  on V2) replay fanned out to ALL of
  them — each appended the whole history at the bottom of its transcript,
  reading as "replay disorder: my messages sink below newer output"; the
  backend store and the replay pipeline itself were verified ordered).
  session/resume, session/load, `_zcode/session/load_earlier` and the
  boot-resume deferred replay must pass the REQUESTING connection's `ctx.client` into the
  handler — not `server.clients.broadcast()`. Live turn updates DO fan out
  (prompt() keeps the broadcast cx); only replay-shaped dispatch is targeted.
- **Replay history reads are generation-guarded — four aligned facts, do not
  un-align them** (2026-10 wake-reconnect report: first entry after phone
  wake replayed a conversation that "ended in the middle"; re-entry, once
  hydration finished, replayed whole — the mid-hydration prefix from
  `session/messages` meets an unguarded plain read): (1) `backendLoadedSessions`
  stamps are VOID on every spawn (`resetBackendGeneration`) — a stamp that
  survived a respawn kept `isBackendSessionLive` true for a process that never
  loaded the session, so `session/load` skipped the resume RPC and replayed
  from a residentless/mid-re-hydration backend (empty or prefix); the turn
  path's finally re-stamps only while the subscribe-PROVEN instance is still
  the live backend (`residentBackend` — a failed backend-lost recovery must
  not vouch for a session the respawn never loaded); (2) the
  `hydrationWatermark` ENTRY PRESENCE — not its value — is the "this backend
  instance settle-observed the store" marker: `fetchMessagesForReplay`
  settle-polls a no-entry session instead of a plain read (one poll per
  session per generation), `raiseWatermark` materializes the entry at 0
  (observed-empty ≠ never-observed), and create/fork seed 0 (a fresh store is
  complete by construction); (3) the turn-path baseline opts OUT of that
  first-read guard (`guardFirstRead:false`) — no-watermark is unreachable
  there once stamps are void, and a settle's 2×300ms gaps would sit on every
  prompt; (4) a METADATA-ONLY attach (`_meta.zcode.limit 0`, the App's
  cache-reconcile re-entry) opts out of BOTH the resume flight's settle
  (`resumePreservingModel {skipSettle}`) and the replay-read guards (plain
  `fetchMessages`) — its reconcile is CONSERVATIVE (a mid-hydration prefix
  only makes ids/counts mismatch → the client falls back to a full attach,
  which is where the settle then runs, once), and settling every metadata
  attach burned a full settle cap on the cold path before the client even
  knew whether anything changed, then armed `hydrationUnsettled` for the
  follow-up full attach to pay AGAIN (observed 2026-10-06: minute-long
  "session never loads" on wake-reconnect with a fresh cache). A joiner of a
  skipped flight settles itself — no watermark was written, so its replay
  read re-arms the first-read guard. `loadSession`/`resumeIntoSession` also
  feed their just-read history into `buildSnapshot` (`presetMessages`) — the
  differ baseline must never re-scan the store the load just paid for.
  Residual, accepted: a read landing ABOVE the watermark while a
  false-stable hydration still grows ships a prefix — the client-side
  last-message-id reconciliation is that defense.
- **A background NOTIFICATION turn's reply is invisible after re-attach unless
  the load WAITS the turn out (2026-11-15, sess_70cd94db)**: upstream writes
  the notification turn's assistant message ROW at request start but its TEXT
  PARTS only at turn completion (`turn-model-step.ts` persistAssistantMessage /
  persistPart) — so a history fetch racing the turn's tail reads a row with no
  text. The attach ships an empty-shell last reply, the client caches it as
  synced (same message COUNT — the row exists), and every follow-up metadata
  attach sees matching counts, never re-fetching: the task result is invisible
  until the user's next prompt changes the count ("每次都要重新问才能继续",
  reported as desktop-only because the desktop client IS
  `zcode-acp-remote-desktop` — bridge-attached, not the ZCode app). The race
  is near-deterministic: the WeCom "background task done" push fires the
  moment the notification turn STARTS (`pushTaskTerminal` on the task's
  terminal status), so the user's re-open reliably lands inside the
  generation window (observed: push 10:10:23.388, attach fetch 10:10:51.069,
  turn terminal 10:10:51.208 — 140ms short). The store itself is fine (rows +
  semantics `assistant_response`/visible persist correctly; v3 read, v4
  hydration, and `replayMessages` all surface the full text afterwards), and
  a completion-diff supplement is NOT the fix — `forwardText` registers
  `noteLiveTextDelta` even when ZERO clients received the delta, so the
  differ's content suppression would eat the supplement. `waitForBackgroundTurnIdle`
  (session.ts) gates `loadSession` / `resumeSession` / `resumeIntoSession`
  BEFORE their resume flight and BEFORE `registerSession` (250ms poll on
  `notifyTurnActiveSince`, marker staleness 10min mirroring the prompt
  path's busy budget; timeout degrades to the old read, never blocks
  forever). Before-registerSession matters: waiting after the attach takes
  effect would interleave the turn's live `forwardText` deltas with the
  replayed full history. **The wait is a tail guard, not a lock (2026-12-05)**:
  notification turns are full working turns now (a finished background task
  re-invokes the agent), and at the original 45s cap every mobile attach
  spent its whole ~46s load budget on the wait, the reconnect's attach did
  the same, and the session stayed unloadable for the whole turn (a
  seven-minute one, seven reconnects); with the turn sitting on an approval
  only Stop broke it, because an approval is answerable only from a loaded
  session. Three rules, each pinned by `tests/bg-notify-settle.test.ts`: the
  cap is 8s (well inside the budget), it is paid ONCE per notification turn
  (`waitedOutTurns`, keyed by the marker value — the attach ladder and later
  reconnects read at once), and an unanswered ask skips the wait entirely
  (`hasOpenAsk`; the attach then re-sends the ask through
  `resendPendingInteractions`). A load that did not wait attaches mid-turn
  like any attach to an ordinary running turn. Residual window, wider than
  before by design: a turn ending within about a second AFTER a non-waiting
  attach's read ships the shell again (the old cap only moved that race to
  its own 45s edge); a notification turn STARTING between the wait check
  and the fetch (sub-second); a shell cached by a pre-fix attach stays
  invisible until the next prompt (App-side reconcile should eventually also
  verify the last assistant message's `finish`, not just the count —
  zcode-acp-app follow-up, not owed here).
- **Remote failures never touch stdio**: any remote-side failure (port, hub,
  token) must warn and disable remote only — the editor link stays up.
- **A remote close's retirement must OUTLIVE the serve bridge (ADR-0006
  2026-10-28 amendment)**: `retireDiscovery`'s stamp is in-memory and a
  serve-origin bridge EXITS on its last close, so the hub-incubated
  successor has no retirement memory — a reconnect ladder's auto
  `session/load` re-armed discovery on the fresh process, the heartbeat
  re-advertised, the hub cleared its tombstone as "real use", and the closed
  conversation resurrected on every surface (observed 2026-10-28: closed
  00:48, resurrected 01:07 with a live turn; the intent gate never engaged
  because the fresh process's stamp map was empty). The durable half is
  `src/closed-sessions.ts` (`~/.zcode/v2/acp-closed-sessions.json`,
  temp+rename like the lazy-alias store): the close endpoint records EVERY
  id spelling (aliases + backend sess_ id), `loadSession`'s auto-intent gate
  reads it alongside the in-memory stamp, and `markSessionActive` (a
  prompt, a user-intent load) CLEARS it — the self-heal contract holds on
  both sides of a respawn. Entries expire after 30 days (a desktop-side
  reopen that never passed through a bridge must not keep the App's tab
  retired forever). Do not "simplify" the gate back to the in-memory stamp
  only, and keep new close/retire paths recording through
  `recordClosedSessionIds`. Instance SHUTDOWN follows the same retirement
  (2026-10-29): `/api/instances/{id}/shutdown` relays the bridge's close
  route per advertised session (`{force:true}`) BEFORE the kill — killing
  alone left no retirement memory anywhere, and old clients' "close
  instance" gesture resurrected through the same hole; a wedged or
  unreachable bridge falls back to hub-side stamps + the durable record on
  the advertised spelling.
- **Login-shell env completion must be NON-INTERACTIVE, and its PATH must be
  unioned — never caller-wins** (`src/remote/login-shell-env.ts`,
  `envWithLoginShell`; wired at the hub spawn `endpoint.ts`, the hub's
  per-incubation env `hub-server.ts`, and the backend spawn `server.ts`).
  Observed 2026-09-23 (#242, released 0.47.2): the probe shipped as
  `zsh -ilc 'env -0'`, and every hub-incubated serve bridge froze COMPLETELY —
  a manual session resume aborted too — one root cause, same fix. (a) The
  shell must not be interactive: `-i` arms job control / zle / prompt /
  terminal modes inside a process that only wants a value back, and it runs
  INSIDE a live bridge's process tree, where that is exactly wrong — several
  rc tools (compinit, autosuggestions, orbstack) assume a terminal it does
  not have. Use a login shell that sources the rc explicitly
  (`. "$HOME/.zshrc"` guarded by `[ -r ]`, then `env -0`): the toolchain paths
  live in `~/.zshrc` (interactive-only), so it is sourced EXPLICITLY, which
  gets every path with none of the interactive state (`zsh -lc` alone loses
  them — only `.zshenv`/`.zprofile` are read non-interactively). (b) `PATH` is
  a UNION (shell first, deduped), NOT caller-wins: the editor-launched bridge
  already carries launchd's bare PATH, so caller-wins silently DROPPED every
  toolchain dir — the probe did not even achieve its goal, it only leaked ~40
  unrelated vars (JAVA_HOME, PROMPT, mise session state). Non-env names are
  rejected (an rc that prints to stdout would glue noise onto the first
  record). (c) Do NOT force a `cwd` on the backend spawn (the reverted half of
  #242): the directory already arrives by INHERITANCE — the headless serve
  spawn passes `cwd` (defaultSpawnServe) — and one backend process serves
  EVERY session, so a single `projectCwd()` is both redundant and wrong for
  multi-session cases.
- **The embedded Martty TUI is RETIRED; the desktop app replaced it**: bare
  `zcode-acp` launches the ZCode ACP desktop workbench (`src/desktop-app.ts`,
  probing platform install paths; `ZCODE_ACP_APP_PATH` overrides), falling
  back to the stdio server without a TTY. `tui`/`repl` subcommands, the
  `martty` dependency, hub terminal incubation scripts, quota dock refresher
  and tab-title logic are gone. Do not reintroduce TUI-specific gates.
- **User remote prefs live in `~/.config/zcode-acp/config.json`, NOT env**:
  the hub is a detached daemon that idle-exits (~10 min) and is re-spawned by
  whichever bridge needs it next, so its birth env rotates between
  GUI-launched editors (no shell vars) and interactive shells — env-carried
  preferences drifted with every hub rebirth. Precedence per field: config
  file (`remote.*`, XDG aware) → env var → default; env stays a full fallback
  so existing setups keep working. Token/ports apply when the hub is next
  (re)born. Per-process plumbing (`ZCODE_ACP_REMOTE_ORIGIN`, `_PIN_CWD`) is
  deliberately env-only — per-role state, never file-configurable.
- **`session/stop` is honored on 4.x — keep the dual stop anyway** (source
  4.2.0: `sendPrompt` registers `record.activeAbortController` synchronously
  at accept, `server-operations.ts:2336`, and `stopSession` aborts it,
  `server-operations.ts:3054-3071`). The v4/command stop
  (`payload.expectedForegroundExecutionId` optional — capture it from
  `turn.started` to make ESC precise against a follow-up turn) remains
  strictly stronger: it reaches the runtime-owned foreground execution,
  holds the queue, and pauses the active goal
  (`session-flow.ts:305-368`). stopBackendTurn sends both. Cancel is
  otherwise bridge-side: the turn loop returns `stopReason: "cancelled"` on
  the flag. The send loop's busy-retry is the single readiness authority:
  the 4.x busy window spans the WHOLE turn, so a mid-turn send fails fast
  with -32010 "A prompt is already running for this session"
  (`server-operations.ts:2305-2313`; -32010 is shared by e.g. "Subagent
  sessions are read-only") and is retried — with a one-shot queued note and
  a post-accept differ re-baseline (`sendAttempt > 1` means the abandoned
  turn unwound during our retries and committed residue after our pre-send
  baseline). `turn.steerQueued` can still fire from OTHER clients attaching
  to the same backend via v4 delivery.
- **Prompt lock ≠ turn liveness** — the conclusion holds, the old framing
  does not (source 2026-09-21: the "1308 lock" does NOT exist in 0.16.9 —
  1308 there is a GLM quota business code; the busy error is -32010 and its
  window is the WHOLE turn, `server-operations.ts:1929-1936`; a mid-turn
  `session/send` now fails fast instead of being queued as steer — steer is
  a v4-only delivery mode). Lock-free probes still prove nothing: quiet
  sub-agent streams advance the `session/read` projection watermark
  (contextUsed/totalTokenCount/turnCount/currentTurnId) for minutes with
  zero stream events — killing a silently running turn on a lock probe
  murdered live sub-agent turns once (PR #85). `runEventTurn` therefore
  defers the terminal decision while the watermark moves and only ends a
  turn after the watermark has been frozen for STALE_FREEZE_MS (10 min) —
  reply-fetch first, bounded stop as the last resort.
- **The backend rejects JSON-RPC frames carrying a `jsonrpc` field** (strict
  zod: "Unrecognized key: jsonrpc", code -32600). The bridge's backend
  client never sends one — keep it that way when hand-probing
  `zcode app-server --stdio` (frames are bare `{id, method, params}`).
- **`--disallowed-tools` on the app-server argv is a NO-OP — tool policy
  travels as the per-session `toolDenylist` on create AND resume** (#340,
  source 2026-10-26: `cli/src/run.ts` extracts the flag for every command
  but hands `toolDisallowlist` only to `runPrompt`/`runTuiCommand`;
  `runZCodeProtocolCommand` takes none, so the flag the bridge passed since
  #190 never reached a session and every "disallowed" tool — the #192 Cron*
  default included — still reached the model). `toolDenylistParam`
  (handlers/session.ts) rides `createParams` and the shared `resumeParams`
  builder; the backend projects it onto `runtimeConfig.toolDisallowlist`
  (registry-level removal, `server-operations.ts` createRecord — shared by
  create and resume, which is why resume MUST carry it: a cold-recovered
  runtime is rebuilt from the resume params alone). Three rules: (1) do NOT
  add it to `session/send` — the per-turn list is a provider-visibility hint
  only, and a turn list holding every Cron mutation tool is upstream's
  "automation turn" signal (`isAutomationMutationRestrictedTurn`), which
  ordinary prompts must not spoof; (2) keep every new create/resume site on
  `resumeParams`/`toolDenylistParam` so the key rides every create and resume
  alike; (3) `session/fork` has no tool-face field and its `inherit` copies
  memory/toolSearch/shell but not the lists — a fork runs without the policy
  until its next resume (upstream gap; don't "fix" it with a close+resume
  cycle on the fork response). 0.17.1 added `CronPauseSelf` (automation
  run self-pause) to the always-registered set; the bridge's
  `AUTOMATION_TOOL_DEFAULTS` covers it too (source 2026-11-02: upstream
  hides it from ordinary turns and keeps it OUT of
  `AUTOMATION_MUTATION_TOOL_NAMES` — adding it to a TURN list would corrupt
  nothing, but the session-level default keeps it out of the ToolSearch
  directory; upstream itself denylists it on remote workspaces).
- **`turnId` lives on the event ENVELOPE, never the payload** (source
  2026-09-21: `zcodeEventEnvelopeSchema` carries `turnId?`,
  `packages/shared/src/zcode-protocol/index.ts:1029-1041`, while
  `turn.started` / `turn.completed` / `turn.failed` payloads are `.strict()`
  and have NO turnId — index.ts:1166+, 1229+; the mapper only ever writes
  the envelope, `bootstrap/src/zcode-protocol/session-mapper.ts:320-336`).
  A `session/event` frame's params ARE the envelope, so the field arrives
  on every push — but `ZcodeEvent` typed only `{sessionId, seq, type,
payload}` for years and the translator read `payload["turnId"]`, which on
  0.16.9 is always undefined: `activeTurnId` stayed null and the whole
  foreign-turn attribution (`skippingForeignTurn` + the terminal-event
  mismatch guard in event-translator.ts) was DEAD CODE. The failure it
  cannot see: a control-only turn (`session/goal` set — appends its events
  directly, bypassing the send-path serialization, so it can land mid-user-
  turn) flipping `turnDone` and ending the user's turn with a half reply
  while the backend keeps generating (the "ghost completed" the code already
  claimed to fix). Same-family bug in `BackgroundTaskListener`
  (background-tasks.ts): the notification turn's `activeNotifyTurnId` never
  armed, so its text deltas were never forwarded and the
  `notifyTurnActiveSince` busy window never opened. Reads are now
  envelope-only; the unit tests build the envelope form. Any NEW per-event
  attribution must read the envelope.
- **SBPL (Seatbelt) resolves overlapping rules by LAST match, not by
  deny-priority** — an `allow` emitted after a `deny` re-permits the write
  (verified via scripts/verify-sandbox.sh; the deny-island test failed until
  the denies were moved to the end). `buildSandboxProfile` therefore emits
  base deny-all → all allows → the deny tail LAST (strictGit `.git`, global
  config dir, each root's `.zcode/acp` island, profile self-deny, project
  denies — order inside the tail is immaterial, no deny ever re-permits).
  Also:
  subpath filters match REAL paths — every path (roots, allows, $TMPDIR)
  must go through `resolveReal`, or a symlinked prefix (/tmp →
  /private/tmp, $TMPDIR under /var/folders) silently fails to match. The
  sandbox design lives in ADR-0011 (`.zcode/docs/adr/`; see its 2026-11-17
  and 2026-11-27 amendments): writes-only model, TWO live config layers
  unioned into the profile at every arm — the machine-global
  `~/.config/zcode-acp/sandbox.json` (XDG aware; auto-created on first
  backend spawn with a pre-granted toolchain template — `~/go`,
  `~/.gradle`, `~/.m2`, `~/.cargo`, `~/.rustup`, `~/.cocoapods`,
  `~/.pub-cache`, `~/.nuget`, `~/.pnpm-store`, `~/.bun`, `~/.android`,
  `~/Library/Android/sdk`; deleting the file = empty grants, NOT
  re-created) and each live workspace's own `.zcode/acp/sandbox.json`
  (`readProjectSandboxConfig`, live-read per arm; same `{allow, deny,
strictGit}` shape, a legacy `enabled` key IGNORED; allow joins the allow
  section, deny joins the deny tail LAST, strictGit is OR-ed; absent or
  malformed = no project grants). History: 2026-11-17 REPLACED the
  per-project file with the global one; its one-shot migration
  (`ensureGlobalSandboxConfig`, still run at every ensureBackend — even
  unarmed, once per process, `wx`-create so a sibling bridge's file wins
  the race; a legacy `enabled:true` carries onto the GLOBAL switch, an
  explicit `sandbox.enabled:false` wins) only ever
  ran where no global file existed yet — machines that already had one
  silently lost every per-project grant (observed 2026-11-27: a sibling
  repo's whole-root allow never reached the global file, and every session
  re-asked per directory). The 2026-11-27 restore makes legacy files live
  config again instead of patching that hole; the committed-`sandbox.json`
  pre-grant boundary is back with it (treat a committed config like
  committed code). The agent can edit NEITHER layer: the global config DIR
  and every workspace's `<root>/.zcode/acp/` deny island are denied after
  every allow (`projectSandboxIslandPaths`, real paths — a symlinked
  `.zcode`/`acp` must land on its target), which also guards the
  config.json/hub credentials beside the global file and holds even when a
  workspace root covers the dir (workspace rooted at $HOME). Popup
  persistence goes through `persistSandboxConfigFile` (sync temp+rename
  merge-at-write; REFUSES to overwrite unparseable bytes — the caller
  downgrades to a once-allow). Ask target (2026-11-27): a denial INSIDE a
  live workspace root asks once for the WORKSPACE ROOT — one ask per repo,
  not one per parent directory — and persists there ("always allow" writes
  the root to the project file; "always reject" writes the ORIGINALLY
  denied path, never the root — and goes to the GLOBAL deny list when that
  path IS the root, because a project deny is a real SBPL deny and a
  root-wide entry would lock the repo); outside every root the parent-dir
  target and the global file stay. Protected paths (the global config dir, each
  root's deny island, `.git` under strictGit — a PROJECT `strictGit` counts)
  and deny-listed paths are vetted on the RAW path BEFORE the retarget and
  get a structural hint, never a popup.
  Dynamic allow = ask → persist → BATCHED backend
  restart (3s window: grants collect, then one cancel-wave + continuation
  - close — a per-approval restart killed sibling popups still pending on
    other denied paths; the flush sets a continuation ONLY for sessions with
    a turn still in flight, orphans would hijack a later cancelled prompt).
    Ask debounce marks are timestamps: a user decision (or a structural
    hint) pins forever; a FAILED ask (timeout / killed by another grant's
    restart / instantly-rejecting client) cools down 60s and may re-ask —
    the old permanent mute left the model on a bare EPERM with no way out.
    **The allow loop OWNS turn pacing while its ask is open (ADR-0032,
    2026-10-13)** — three layers, all born from one live report (remote
    phone: popup "expired" unanswered, model free-ran on, the WeCom notice
    pointed at a dead ask). (1) FREEZE: a real ask first sends the stop pair
    — the EPERM result already reached the model and it works past the
    denial otherwise; structural early-returns (config-dir/over-broad/
    deny-listed/generic/debounce) never freeze. Every settled outcome then
    ends the round `cancelled` + continuation: allow → the batched restart
    as before; rejection/timeout/an ask that died UNDELIVERED (all attempts
    failed while clients were around — the turn is already frozen, and
    nothing will re-trigger the EPERM, so a bare warn would strand the round
    on the stop's half reply) → same backend, continuation pointing the
    model at already-granted dirs (it only ever saw a bare EPERM; the
    undelivered case keeps the 60s cooldown mark — not a user decision). Goal
    rounds take the sandboxRestart mark instead (driver re-dispatches). The
    turn loop HOLDS the round while the batch window still has the session's
    grant (`waitForSandboxBatchFlush` after the ask returns) — the freeze's
    stop leaves a terminal event in the backlog, and processing it before
    the flush would end the round end_turn, drop it from pendingTurns, and
    orphan the grant's continuation. (2) HOLD: an ask whose every attempt
    failed holds as long as the registry is EMPTY at failure time — zero
    clients at fire OR every connection dying mid-wait (the phone-sleep
    case: ordinary connection error, NOT the typed NoClientsError the old
    §6 branch keyed on); the push config only decides notification, never
    ask lifetime. (3) UNATTENDED TIMEOUT: goal-loop rounds and sessions
    with an in-flight workflow run (the parent must receive results and
    steer) ask with `sandbox.unattendedAskTimeoutMs` (user config, default
    60s, 0 = wait forever); on timeout the ask ends NO-DECISION — nothing
    persisted, path pinned in memory for the REST of the context only
    (lazily re-checked: loop stop / run settle un-pins, so a returning user
    regains grant control). A timeout is NOT a rejection: rejection is a
    user decision with persistence semantics (reject_always writes the deny
    list); the timeout's continuation says "denied for the rest of this
    automated run — write inside granted directories", never "forever".
    Well-known system temp trees (/tmp → /private/tmp,
    /var/tmp, /private/var/folders) are DEFAULT-ALLOWED — tools hardcode /tmp
    and $TMPDIR names only the per-user /var/folders leaf; don't "tighten"
    them back into popup storms (verify-sandbox.sh fixtures moved to HOME for
    the same reason). Arming is the GLOBAL switch only
    (`ZCODE_ACP_SANDBOX=1` or `sandbox.enabled` in the user config;
    `sandboxActive()` takes no roots — a project file's `enabled` key is
    ignored). `server.backendSandboxed` is the process
    fact the EPERM flow gates on — not `sandboxActive()`, which is the config
    wish re-checked per call (a mid-run flip to `true` is applied by
    `applySandboxFlip()` at prompt entry; flipping back only drops the wrap on
    the next respawn). Hardening invariants from adversarial review — do not
    regress: profiles go through `armSandboxArgv()` (fresh mkdtemp dir under
    the managed root `~/.zcode-acp/sandbox/`, pid-encoded `p-<pid>-*`, + O_EXCL
  * the profile denies its own dir AND the whole root last; the root must
    stay off every write-allow list — every agent-writable path is writable by
    prior sandboxed generations too, so a $TMPDIR profile is raceable across
    generations; each arm sweeps dead-pid dirs and legacy `~/.zcode-acp-sbx-*`
    HOME siblings, which the per-bridge chain-cleanup used to leak one per
    restart). `/dev/null` must stay write-allowed
    or every `git commit` breaks. `openpty` (`/dev/ptmx` + the granted
    `/dev/ttysNNN`, both `O_RDWR`) needs its two explicit write allows or
    `script`/`expect`/TUI binaries die with a bare `openpty: Operation not
permitted` (#127); the slave allow is extension-gated (`require-all` +
    `com.apple.sandbox.pty`, Apple `application.sb` form) so only this
    sandbox's own pty slaves become writable — never widen it to a bare ttys
    regex. The `pseudo-tty`/read/ioctl operations are already covered by
    `(allow default)`. When diagnosing ANY bare `Operation not permitted`
    inside an armed sandbox, suspect the sandbox FIRST — syscall-level denials
    have no ask popup and tools misreport them as their own bug; the bridge
    warns once per process on the first failed tool output containing the
    phrase (`hintSandboxEperm` in dispatch.ts).
- **A hub born inside the Seatbelt wrap silently breaks session-create**:
  macOS TCC attributes the hub's `open -a Terminal` to the requester identity
  "Sandbox" and Terminal refuses the document — while `open` itself exits 0,
  so `spawnTerminalTui` reads success, the incubation burns its 20s budget,
  and every remote create 502s. Seatbelt cannot be escaped from within, so
  the fix is launchd (it lives outside): every sandboxed backend spawn is
  birth-marked `ZCODE_ACP_SANDBOX_ACTIVE` (server.ts ensureBackend — NOT the
  same signal as `ZCODE_ACP_SANDBOX`, which a user may legitimately set
  globally), and the hub boot-checks the marker and relaunches itself via
  `launchctl bootstrap gui/$UID` + kickstart before binding
  (src/remote/hub-sandbox.ts; plist in a temp mkdtemp, launchd reads the path
  itself). Don't reconnect this through `open` retries or TCC prompts — the
  attribution is the problem, not a missing permission. The launchd escape
  itself FAILS when the hub was spawned from an agent session's own Seatbelt
  (launchctl is sandboxed there too — observed 2026-09: a nohup'd hub degraded
  and its serve bridges 502'd every /api/projects/sessions); the only working
  restart channel from inside such a session is an `open` one (e.g. Warp's
  `warp://action/new_tab?path=<restart.command>`), which hands execution to a
  clean user shell.
- **Plan mode is INVISIBLE to every v3 read — the bridge tracks it from events
  (2026-09-30, source-verified)**: EnterPlanMode/ExitPlanMode flip the runtime
  execution state's `planEnabled` WITHOUT touching `runtime.config.mode`
  (`session-mode-port.ts` passes `{planEnabled}` only; `execution-state.ts:62`
  writes config.mode from the UNCHANGED resolved mode), so `session/read`'s
  `settings.mode.current` (= `app.getMode()`, `mapSessionSettings`) and every
  `state.updated` settings patch keep reporting the UNDERLYING mode (yolo/build)
  forever — the App/editor mode indicator could never follow an auto plan entry
  ("mode 不跟随", reported twice). Upstream's own display fold is
  `planEnabled ?? mode === "plan"` (product-projection.ts:3785-3797); the bridge
  mirrors it: `server.sessionPlanState` (tri-state since #425 — `planStateOf`
  answers the runtime-confirmed switch, or undefined = unknown) is fed from
  SessionModeChanged events — which ride the v3 wire as a GENERIC
  `session.updated` with the RAW `{mode, planEnabled, source, toolCallId}`
  payload (the mapper has no dedicated type; payload passthrough) — in the
  translator (turn path → ConfigChanged with the folded effective mode +
  broadcast) and BackgroundTaskListener (out-of-turn, set only);
  `buildModes`/`buildConfigOptions`/`dispatchConfigChanged` fold the flag into
  every advertised mode; `setMode`//`/mode` mirror the runtime's own
  execution-state fold (`"plan"` enables the flag, anything else disables it —
  resolveExecutionState) so their emissions aren't racing the event. Every
  performed resume flight retires the record (`invalidatePlanState`; the
  backend restores planEnabled from its store but replays no event) and no
  v3 result carries it back — until 2026-12-08 that hole advertised a
  reloaded Plan session at its base mode in the load answer and, on an
  eviction reload, BROADCAST the base mode to every client (observed live:
  a session entered Plan, the hub restarted, the reconnect's reload took a
  flight, and the desktop's mode chip showed the base mode until the session
  left Plan). The V2 face now reads the record back from the v4 conversation
  snapshot (`seedPlanAfterFlight`, handlers/session.ts): upstream seeds
  `config.planEnabled` / `config.mode` from the runtime (v4-bridge
  `getSessionConfigSeed`, source 4.2.0), so after the flight the bridge
  replaces its subscription (`refreshV4Conversation` — a subscribe without a
  base always answers a fresh snapshot) and awaits that frame, bounded (2s);
  the record is written WITHOUT a mode-sequence bump so the flight's own
  settings snapshot stays current. Two deliberate gates: a V1 load keeps the
  v3-only path and a V1-only session is not re-announced (a subscription
  pins the session resident upstream — `hasSubscribers` blocks
  deactivation), and a backend without the v4 face, or a silent one, leaves
  the switch unknown (base advertised, as before;
  `tests/plan-resume-flight.test.ts`). do NOT "fix" the fold away, and do
  not read the mode from settings expecting "plan".
  **An UNKNOWN Plan switch must stay DISPLAYABLE as the base mode**
  (2026-11-27, the 0.95.0 regression): the settings schema's `mode` is
  `strict()` with `current` ALONE (`zcodeSessionSettingsStateSchema`,
  zcode-protocol/index.ts:1356-1360) — no create/resume/read result ever
  carries `planEnabled` — so unknown is the NORMAL state after every restart,
  and #425's withhold-on-unknown (plus tests that assumed a `mode.planEnabled`
  the wire never emits) removed the mode from every loaded session until the
  user switched by hand. Only an unconfirmable BASE withholds
  (`effectiveModeFor`); when reviewing a wire-shape assumption in a test,
  check it against the upstream schema, not against the mock.
- **Start Plan providers use only the official host credential path — never an
  unofficial provider client**: on 0.17.x backends (the request-security
  edition disables per-request verification outright — `requiresRequestVerification()`
  stubbed `false`, interactive branch unreachable, remote captcha config never
  read), the desktop host serves `zcodejwttoken` from `~/.zcode/v2/credentials.json`
  over `interaction/requestProviderRuntimeHeaders` (`startPlanRequestAuthFor`)
  with `ZCODE_APP_VERSION` injected from the desktop bundle
  (`builtinProviderEnv`). When no Start Plan credential exists (or if a future
  edition re-enables per-request verification), the bridge answers
  `headersApplied:false` + an actionable error (PR #128). Impersonating the
  desktop client, bypassing captcha/signing anti-abuse measures, or copying
  from unlicensed third-party proxies remain legal no-gos (ADR-0019).
- **Desktop 3.18.0 migrated the credential store to `enc:v2:os` OS-keyring
  encryption — the bridge MUST read it via @napi-rs/keyring, and ciphertext
  must never pass through as plaintext** (observed live 2026-11-12: the
  desktop update rewrote EVERY `~/.zcode/v2/credentials.json` value to
  `enc:v2:os:<fp24>:<iv>.<tag>.<data>`; the pre-v2 reader returned
  unparseable values unchanged, `answerProviderRuntimeHeaders` then handed
  ciphertext to the gateway and EVERY bridge turn failed with
  `model_request_failed` — desktop-owned sessions kept working, masking the
  scope). Source of truth: `packages/shared/src/credential-security/
systemCredentialCipher.ts` in the open-source tree. Wire facts that bite:
  the key is a random 32-byte base64url secret in the platform vault under
  service `"ZCode Credential Encryption"`, account = hex(sha256(RESOLVED
  credentials.json path)) — resolve the path the same way or you read a
  different entry; on Linux the Entry MUST pin `{linux:{store:
"secret-service"}}` (upstream's AsyncEntry does — the default store differs
  and reads a vault the desktop never wrote); `<fp24>` =
  hex(sha256(key)).slice(0,24) is a KEY CHECKSUM, not a free-form source tag.
  The backend also DELEGATES its own cipher ops to its host over
  `interaction/requestCredentialCipher` (bootstrap's
  `createProtocolCredentialCipher` — "只委托已连接 Host") — the reply is the
  RPC RESULT validated by strict zod `credentialCipherReplySchema`:
  `{requestId, result:{ok:true,value} | {ok:false,error:{code,message}}}` —
  anything else is an invalid payload and every op fails as "host
  unavailable". Declines ride the SAME `ok:false` result shape (never a bare
  RPC error): upstream's OAuth recovery deletes stored logins only on
  `ZCODE_CREDENTIAL_DECRYPT_FAILED`, so an uncorrelated error would
  needlessly destroy working logins — map everything the bridge cannot serve
  to `CREDENTIAL_SECURE_STORAGE_UNAVAILABLE`. Fixed in 0.84.0 (#374, with
  parity tests against upstream's seal/open). **3.18.2 amendment (audited
  2026-11-14)**: the `enc:v2:os` path is byte-identical in
  `systemCredentialCipher.ts` (the fingerprint/service/account-keying were only
  extracted into helpers). Upstream added two HOST-only features:
  `shareKeyWithCopiedCredentials` (desktop data-root copy repair) and
  `enablePrivateFileKeyFallback` — Linux Desktop Main only, default off; when
  Secret Service is unavailable AND the directory is unbound, the host publishes
  a 0600 `credential-secret` sibling file and future values carry source `env`
  (`enc:v2:env:…`, key = digest of that file per `resolveManagedSecret`,
  systemCredentialCipher.ts:141-150). The bridge's reader deliberately declines
  `enc:v2:env` and does not read the sibling file — on that population
  (Linux desktop without a keyring) Start-Plan credential reads degrade
  gracefully; pre-3.18.2 those machines could not save logins at all, so this
  is a new population, not a regression. Mirroring the sibling-file read is an
  optional follow-up, not owed today. **4.0.0 amendment (audited
  2026-11-24)**: the `enc:v2:os` seal/open path is unchanged in
  `systemCredentialCipher.ts` (+230/−78 is all AROUND it — failure
  diagnostics, a generation-scoped key cache, a Desktop auto-reset), and
  `credentialCipherReplySchema` + `credential-security/bridge.ts` (the
  host-delegation reply the bridge answers) are untouched. What moved: (a) the
  private-file fallback is now Desktop Main on ALL platforms, not Linux only
  (`enablePrivateFileKeyFallback` — "Desktop Main 专用（全平台）"), so
  `enc:v2:env` values can appear on a macOS/Windows desktop whose system
  keyring was unavailable at first credential access; the bridge's reader still
  declines them and does not read the sibling `credential-secret` (graceful
  Start-Plan degradation on that population — the 3.18.2 stance, wider). (b)
  NEW Desktop auto-reset (`boundStoreReset.ts`): when the system key is
  unrecoverable (stages read/missing/invalid/managed), the desktop backs the
  store up to `credentials.json.key-unavailable-<uuid>.bak`, writes an empty
  store, deletes `credential-source` and bumps
  `<credentials.json>.recovery-generation` — after such a reset the bridge sees
  an EMPTY store until the user signs in again; do not chase "Start Plan
  credential vanished" past that `.bak`. (c)
  `CREDENTIAL_SECURE_STORAGE_UNAVAILABLE` errors now carry a controlled
  `diagnostic {stage, errorCode?, osCode?}` (never key material or paths). (d)
  `ZCODE_CREDENTIALS_FILE` (`credentialFile.ts`) selects a Source-Server-owned
  credential file — only the Source Server Core sets it ("Desktop Main 启动时
  删除继承的该变量"); the bridge plays the desktop host and neither sets nor
  reads it. New `enc:v2:os` writes now require `credential-source` = os
  (`writeCredentialRecordLocked`).
- **4.0 asks the host `session/readReplyLanguage` before every input-attachment
  collection — answer it at frame ARRIVAL** (source 2026-11-24, 4.0.0
  `a4b44451`): the CLI reads the Agent reply-language setting from its host
  each time it gathers a main turn's input attachments and never caches it
  (`core/src/runtime/methods/context-refresh.ts:140-165` — "每次收集都向 Host
  读当前设置"; a failed read only logs at debug and skips that ONE language
  announcement, the turn is untouched; 2s cap at the CLI end,
  `zcode-protocol/index.ts:2175-2183` — params `{sessionId}`, strict result
  `{language: string | null}`). The desktop host answers from memory, fed by
  `replyLanguage` in `~/.zcode/v2/setting.json` (Settings write at
  `desktop/src/main/index.ts:1323`, boot read `:2368`; clearing the field
  removes the key). The bridge has no host process, so `readReplyLanguage`
  (src/config/reply-language.ts) re-reads that file LIVE on every ask and
  `ZcodeBackend.handleServerRequest` replies at arrival — same placement as the
  runtime-headers answer, because the ask lands while no turn loop drains the
  queue; unanswered it fell into the unsupported-request branch's one `warn`
  per ask. NO validation on purpose: a non-empty string is passed through
  verbatim, anything else (missing key, non-string, empty, absent/unreadable/
  malformed file) answers `null` = "not set". The backend's own schema
  (`replyLanguageSchema`) is the only validator — a hand-edited out-of-range
  value costs exactly one skipped announcement. Pre-4.0 backends never ask (no
  such method), so nothing here is version-gated.
- **4.0 defaults Agent calls to the BACKGROUND (`agentAlwaysBackgroundEnabled`)
  — the bridge follows the default on >= 4.0.0 bundles and covers the
  follow-up turns with a HELD PROMPT TURN** (source 2026-11-24, 4.0.0
  `a4b44451`; held-prompt chain + config shipped same day, ADR-0034): the
  runtime-preferences RESULT schema gained
  `agentAlwaysBackgroundEnabled: z.boolean().default(true)` with "旧 Host 缺席
  即按产品缺省开启" (`zcode-protocol/index.ts:2206-2226`; the app-server's
  host-less default is the same value, `server-operations.ts:3713`), fixed at
  runtime creation or cold recovery — a hot runtime keeps its value, forks and
  side sessions inherit the parent record (`07-subagent.md:638`). With it ON
  the model-visible Agent input has no `run_in_background`, every call returns
  `async_launched` at once, the parent turn ENDS, and the result comes back
  through a backend-owned follow-up turn ("结果经完成通知在之后的回合送回",
  `07-subagent.md:639` — reason: "父回合不被子代理阻塞，用户可以在子代理运行时
  继续交代别的工作"). The bridge's `session/prompt` now STAYS OPEN while
  subagent-kind background tasks are outstanding (`PendingTurn.holding`):
  `runEventTurn` keeps reading events, adopts each follow-up turn into the
  same prompt (translator `beginChainedTurn` re-arm — full path: text, tool
  cards, diffs, asks, precise cancel via the adopted turn's
  `foregroundExecutionId`), and settles once for the whole chain when the
  work drains (2s grace; usage summed across turns). Invariants: only
  SUBAGENT tasks hold (bash/workflow never — a service process would never
  end); the BackgroundTaskListener suppresses its text forwarding while a
  held prompt is registered (the busy window `notifyTurnActiveSince` still
  opens and closes on every follow-up turn — send budget, load/resume wait,
  steering liveness read it); the original prompt is NEVER re-sent after the
  first backend turn (`PendingTurn.primaryDone` — a failed adopted turn ends
  with one notice + `end_turn`, goal rounds keep throwing); control-only,
  manual-`/compact`-internal, and forwarding-owned turns (`isForwardingTurn`)
  are skipped, never adopted; cancel ends the PROMPT, not the subagents (their later follow-up
  falls back to the no-prompt text forwarding); a dropped task-terminal is
  backstopped by the heartbeat's `session/subagents` roster read (two empty
  rosters while tracked state says outstanding → tasks flipped terminal,
  one warn). Companions: `compact()` holds `running:false` while a bridge
  turn is registered; the serve bridge's idle exit counts outstanding
  subagent work as busy. `ensureBackend` always sends the key (value:
  `subagents.alwaysBackground` from the user config, default true — the
  upstream default; the 4.x schema `.strict()` has the key). Related, same release: a background
  subagent's own tool calls are mirrored onto the parent session's event
  stream with `source:"subagent"`, envelope `turnId` = the launching turn and
  `toolCallId = tool_subagent_<agentId>_<childToolCallId>`
  (`core/src/subagent/tool-event-mirror.ts:38-83`) — the bridge drops them
  while a prompt is HOLDING between turns (the outstanding `bg_*` cards are
  the visible surface); whenever a turn loop is actively translating they
  still render as ordinary tool cards. Folding them into one card is a
  later, live-testing-first decision. Also 4.0-scoped: the CLI core now
  STATICALLY imports `node:sea` (`core/src/environment.ts:1` — every other
  node:sea use upstream is the guarded `process.getBuiltinModule` form), so
  the interpreter ladder's module probe requires BOTH `node:sqlite` AND
  `node:sea` (`nodeSupportsBackendRuntime`, resolve.ts): bun's node shim
  (first on PATH under mise) implements sqlite but not sea and dies at module
  load ("No such built-in module", exit 1 — verified bun 1.4.3 AND 1.4.5,
  2026-11-24); without the probe the ladder burned one dead bun spawn per
  boot on 4.0.
- **`session/messages` serves history through the legacy-protocol mapper
  (`info.messageId`, no `info.id`) — the bridge normalizes in `fetchMessages`,
  and the completion replay additionally content-suppresses already-delivered
  text** (observed live 2026-11-12, the "整条 assistant 消息重复"
  duplicate-message bug): `readMessages` serves history through upstream
  `message-mapper.ts` (message info `messageId`/`sessionId`, parts
  `callId`/`messageId`/`partId`), while `model.streaming` still carries
  `assistantMessageId`. The bridge consumes `info.id` everywhere
  (`ZcodeMessage.info.messageId` is the wire spelling in backend/types.ts), so
  without the mapping every id-based consumer silently degrades to its
  id-less fallback — the turn-completion diff replays EVERY live-streamed
  turn's full text under `chunkMsgId` (clients render "two ids, same content"
  as two bubbles; re-attach showed one copy because the journal holds one
  row), and `dedupeMessages`/`historyAnchor`/replay cursors are equally dead.
  `normalizeWireMessages` (src/handlers/replay.ts, applied inside
  `fetchMessages` — the single history seam) maps `info.messageId` →
  `info.id`. Belt under the id bridge:
  `ProjectionDiffer.noteLiveTextDelta` accumulates live-delivered
  text/reasoning per turn window (fed by the turn loop's dispatch,
  `fetchLastReply` via `registerFetchedReply`, and background-notification
  `forwardText`, which also registers its backend ids into
  `liveTextMessageIds` so a notification landing mid-user-turn is never
  replayed over its forwarded copy); the completion loop suppresses a
  replayed TextDelta/ReasoningDelta whose id was live-delivered through
  another path or whose content is covered by the live stream
  (`isContentLiveDelivered` — containment plus trimmed equality; an empty
  accumulator never suppresses, so "replay a turn that ran while no listener
  was attached" stays intact). The suppression emits a `⚠ completion replay
suppressed` warn — treat that line as "the id bridge failed again". Do not
  "simplify" either layer away: the normalization is the fix, the content
  belt is what keeps the NEXT silent id drift from double-rendering every
  reply. Reproduction/discrimination tooling: `.zcode/scratch/probe-duplicate/`
  (a stdio-ACP probe that records every agent_message_chunk's messageId).
- **A turn that skipped its completion diff leaves its messages after the
  differ's anchor — a backend-owned turn must baseline them before its own
  (2026-12-11, "回合最后的消息还是重复展示")**: `runEventTurn`'s early
  exits — a user stop, a failed turn, a stall recovery — return before the
  completion diff, so nothing marks that turn's messages seen and the anchor
  stays where the previous completion left it. The prompt pipeline
  re-baselines the history on every entry (`differ.markSeen(await
fetchMessagesSinceAnchor(…))` in `runOneTurn`), which is why the next
  PROMPT was always clean; `runOrphanTurn` (src/v2/orphan.ts) entered the
  same loop at the backend's `turn.started` with no baseline, so the adopted
  turn's own completion diff — scoped to `afterMessageId:
differ.historyAnchor` — read the stopped turn's messages too and replayed
  its reply under its own (the fresh translator knew neither id, and
  `resetTurn()` had emptied the content belt's ledger). Observed twice live:
  the next prompt queued behind a RUNNING turn (the v4 `sendText` path — no
  pipeline), ESC ended that one, and the queued turn began as a
  backend-owned one 177 ms later. NOT #527's case, which streamed one delta
  twice DURING a turn (the forwarder and the loop). Fix: `ProjectionDiffer.
residue` — raised at every `runEventTurn` entry, lowered only when a
  completion diff read the store — and `baselineResidue` in `runOrphanTurn`,
  which reads the window ONCE and only while the flag stands (a cold
  `session/messages` is 10 ms–2 s; every adopted turn used to pay none). It
  marks seen everything before the adopted turn's OWN first message
  (`info.id === turn.started.messageId`, or an assistant row whose
  `parentMessageId` is that id), so the completion diff still reads the
  turn's own messages for text that never streamed. A start that names no
  message id (a rewind replacement) is baselined not at all — it cannot be
  told from the residue; a failed read leaves the flag for the next entry.
  Two rules: a new entry into the loop that is not the prompt pipeline
  baselines the residue first, and a baseline taken after a turn started
  stops before that turn's own messages. Tests: `tests/v2-prompt.test.ts`
  ("v2 backend-owned turns").
- **Desktop 4.0.0 / CLI 0.18 gates coding-plan model requests behind CLIENT
  REQUEST SIGNING — the bridge serves the signing credential, and a key the
  signer cannot parse kills the turn in-process (#450, 2026-11-30)**:
  `requiresClientRequestSigning` (bundle fn `qpa`) answers true for
  `zhipu-coding-plan-api-key` access and for `zhipu-account` individual/team
  coding plans — start-plan/off-peak/highspeed are EXEMPT, as are the chatglm
  gateway domains which are instead FORCED on. The signer
  (`ClientRequestSigningV4Manager`) handshakes
  `POST {baseURL origin}/api/paas/c1f3a7e2/v2/client` (`get_sign_key`,
  HS256-signed, ed25519 privkey returned as `privateCipher`, HKDF +
  8-bit proof-of-work) and stamps signed requests with X-Client-Ts/Version/
  Sig/Nonce/App-Id/Pow plus the request's own X-Session-Id (the attribution
  headers always carry it on real turns, so a missing session id is not the
  realistic failure). Handshake/network/HTTP failures FAIL OPEN — the request
  goes out unsigned (`unsigned_sent`, reason recorded). Credential-parse
  failures FAIL CLOSED: `invalid-config` → log warn "Client signing failed
  closed" → `model_request_failed` in ~17ms, BEFORE any network IO, retried
  by the bridge's gateway-blip ladder → a deterministic dead loop. The
  signing apiKey IS the bridge's served `requestAuth.apiKey`
  (`applyModelRequestAuth` merges it into the provider config the signing
  fetch reads). Parser parity (`cBr`): THREE dot-separated parts that decode
  as base64url JSON with header `{alg:"HS256", typ:"JWT",
sign_type:"SIGN"}` and payload `{token_use:"project_access", api_key}`
  (the project-access token; handshake field `accessToken`), OR exactly one
  dot splitting a non-empty `id.secret` console key (handshake field
  `apiKey`); a malformed 3-part string does NOT fall through to the
  id.secret path — it parses as nothing. `codingPlanRequestAuthFor` therefore
  validates EVERY rung (bridge account, provider_config manual, config.json,
  store) through `signingCredentialShapeOk` (unconditional on 4.x),
  skips a non-conforming rung with a once-per-process warn, and falls through
  to the next rung and finally the OAuth project-token exchange (whose PATs
  parse by construction). A coding plan
  with NO servable key after the skips now declines with
  `CODING_PLAN_CREDENTIAL_UNUSABLE` instead of the Start Plan captcha text.
  Diagnosis: "Client signing failed closed" in `~/.zcode/cli/log/` means the
  served key is doomed — it is a credential problem, never a gateway outage.
  Reporter's variant (issue #450): their setup-pasted bridge-account key had
  no signing shape, AND their desktop OAuth store uses the `zai_cn` family
  spelling, which `hasOAuthLogin("bigmodel")` cannot see — the OAuth rung
  found nothing to fall back to. A CN-desktop-only zai_cn login cannot mint
  bigmodel PATs headlessly; the way out is `zcode-acp setup` with a console
  key. Do not "fix" this by widening the family match — a zai_cn token would
  not authenticate against open.bigmodel.cn anyway.
- **ACP wire method names are snake_case** (`session/request_permission`,
  not `session/requestPermission`) — the camelCase spelling is silently
  method-not-found (-32601) on real clients, and an `as never` param cast
  hides it from tsc. Always mirror the SDK's method map or an already-working
  call site (see `handlers/server-requests.ts`) when sending server→client
  requests; the SDK types also require the `toolCall` field on permission
  requests (Zed renders the popup against it).
- **Dynamic workflow availability = LOCAL override > remote verdict** (ADR-0029,
  revised 2026-09-29 and 2026-11-24): the REMOTE half mirrors the desktop host
  by anonymously fetching `/api/v1/client/configs` (`dynamicWorkflow.mode`)
  once per backend spawn (`server.backendWorkflowGate`,
  `src/config/workflow-gate.ts`). On top sits a LOCAL override read LIVE per
  consumption — config-file `workflow.mode`
  (~/.config/zcode-acp/config.json, written by the App settings toggle via
  `PUT /settings/workflow-gate {mode: auto|disabled|onDemand|alwaysOn}`,
  per-instance mount only) over the upstream env
  `ZCODE_DYNAMIC_WORKFLOW_MODE`; a hit folds to `source:"override"` and
  short-circuits before any network/backend spawn, and a flip to enabled
  re-fires the per-generation policy push (`ensureWorkflowPolicyPushed`).
  This is NOT a drift from upstream: the shared contract's headless-host tier
  (`dynamic-workflow-feature.ts`) explicitly reads the env directly — only
  the packaged desktop production tier strips it. Do NOT "fix away" the
  switch (the pre-2026-09-29 "no bridge-side switch" stance is superseded);
  equally do NOT make the override the default — unset means the remote
  verdict stays the whole story. Observability split: 200 without the key =
  `{mode:"disabled", source:"default"}` (upstream: pulling the key IS off); a
  fetch that never produced a verdict (HTTP error, throw, 6s timeout, invalid
  envelope) = `{mode:"onDemand", enabled:true, source:"default"}` — upstream's
  own fold, mirrored since the 4.0.0 audit (2026-11-24,
  `zcodeAgentService.ts:4466-4492`: a failed read "说明不了服务端意图", so the
  host serves on-demand and latches it for the process; `alwaysOn` is rejected
  there because it registers ten workflow tools in every new session's first
  turn). Until then the bridge read that failure `unknown`/disabled and every
  offline boot closed the workflow entry points. `mode:"unknown"` survives only
  as the no-verdict face (no backend yet, or the fetch still pending) — do not
  reinstate fail-closed on fetch failure, and do not "simplify" the latch into
  a per-create retry (upstream: "避免离线时每条 create 都赔上一次请求超时").
  The 403 body carries `gate mode=… source=…` in its message. Enabling still
  goes through the dual channel (policy push + `dynamicWorkflowEnabled` on
  every create/resume — the `session/requestRuntimePreferences` schema still
  cannot carry the flag). Wire facts that bite: v3 STRIPS
  `dynamic_workflow_run_progress` (`session-mapper.ts:366-373`) — per-actor
  progress only exists via `v4/conversation/workflowRunEvents` (the poller,
  `src/workflow/poller.ts`, armed by `taskKind:"workflow"` background tasks;
  `taskId ≡ runId`); the v4 start/resume commands are gated ONLY on the
  journal port, NOT on the policy — every settings route re-checks the gate
  (403 `workflow_disabled`) and launch consent IS the API call (upstream
  skips the permission popup for hub clicks); `/workflow` is a pure prompt
  expansion the backend applies on `session/send` (bridge passes it through
  when enabled); `computer-use/operation-event` is the CUA channel, never a
  workflow channel. Launch creates a REAL registered session
  (`{acpSessionId, runId, toolCallId}`) and closes it only when the bridge
  itself created it and the ack was not accepted.
- **Project/session delete is a tasks-index TOMBSTONE — there is no physical
  delete path, and none may be added** (ADR-0031, 2026-09-29; revised for
  3.18.0 — see below): upstream's own
  `deleteTask` sets the App tasks-index row `deleted=1` and keeps the CLI
  store intact ("标记为列表不可见；CLI session 内容继续保留"), and the v3
  protocol has no delete RPC at all (`session/close` only releases the
  runtime). **3.18.0 revision (audited 2026-11-11, #371)**: upstream added a
  REAL two-phase physical-deletion face — but V4-ONLY
  (`storage/sessionData/*` preview→execute,
  `session-data/permanent-deletion.ts`; no v3 delete RPC exists), so the
  "none may be added" invariant narrows to "the bridge never mints deletes;
  physical delete goes through the upstream v4 face only" — every rule below
  still binds unchanged. The tombstone-vs-physical-delete follow-up is
  DELIVERED (2026-11-13, #376; ADR-0031's 2026-11-13 amendment): (a)
  **RETIREMENT** — a tombstone whose session the backend can no longer resume
  (physically deleted via the v4 face, or upstream-soft-deleted:
  `time_deleted`, which upstream `resumeFromStore` refuses with the same
  "Session not found") gets `archived=1` on top of `deleted=1`
  (`retireTasks`) and is never revived again; triggered proactively by the
  revival pre-pass (`reviveTombstonesOnActivity`'s `probeGone` callback, fed
  by `probeGoneBackendSessions` — `session/list {sessionIds}` batch oracle,
  64/request schema cap, per-generation verdict `server.sessionIdsQueryRejected`,
  per-id `session/lifecycle/getState` fallback,
  EXISTING backend only — never spawns; ANY probe failure = empty set = blind
  revival, the pre-#376 behavior) and lazily by the eviction paths
  (`ensureBackendResident` gone branches + `translateResumeFailure`
  fire-and-forget `retireTasks`). The task-scope revival flip now excludes
  `archived=1` — flipping it would leave a deleted=0+archived=1 row that
  masquerades as a user archive in the App's Archives view. Bridge-tombstoned
  sessions (no `time_deleted`) keep the self-heal contract unchanged.
  (b) **OPT-IN PURGE** — both delete endpoints accept `{"purge": true}` AND a
  machine arming switch (`delete.purge` config / `ZCODE_ACP_DELETE_PURGE=1`,
  live-read; 403 when unarmed, before any tombstone) to destroy bytes through
  the upstream v4 face (`v4/storage/sessionData/deletionPreview|Execute`,
  params `{sessionId, workspace:{workspacePath}, revision, operationId}` —
  the workspace must match the store's record or the preview answers
  identity-mismatch; tombstone FIRST so failures degrade to the soft delete;
  running/in-use/changed → 409; not-found → retire; deleted → the tasks row
  is REMOVED, `deleteTaskRows`). Project purge (hub) loops task ids through a
  serve bridge (≤4 concurrent, ≤200 ids; no serve bridge → tombstones stand +
  per-id `skipped` + `warning`). The bridge mirrors
  exactly that: `POST /api/projects/delete` and
  `POST /api/instances/{id}/sessions/{sid}/delete` write tombstones
  (`src/tasks-index.ts` softDelete* — a session with no tasks row gets a
  born-tombstoned INSERT), `listSessions` filters `deleted=1 OR archived=1`
  BEFORE sorting/pagination (desktop-archived sessions hide from the remote
  lists too; pages stay dense), title writes guard `deleted=0`, and the hub
  refuses to resume a tombstoned id (404; bogus ids keep their honest window
  — unknown ≠ deleted). Do NOT "clean up" CLI db.sqlite rows or files behind
  a tombstone — the backend process owns that store, and upstream keeps the
  bytes by design (undelete is AUTOMATIC since 2026-09-30:
  `reviveTombstonesOnActivity`, wired at THREE "the project is open" moments
  — `session/new` (CLI boot / editor attach, fire-and-forget),
  `session/list` with a cwd (AWAITED before the tombstone filter is read, so
  a project-deleted workspace's /resume picker is NEVER empty — the reported
  "恢复会话为空"), and `markSessionActive` (load with history / resume /
  prompt — the used session revives under its backend id). A FULLY invisible
  workspace — exactly the state a project delete leaves — revives ALL its
  deleted rows at any of these, so reopening a project from the CLI brings it
  back whole. Archived rows are never revived (the desktop's own marker),
  individually deleted sessions of a still-visible workspace stay deleted,
  and the hub's tombstoned-resume 404 is unchanged — only real bridge-side
  opens/usage revive). Live conversations are
  refused (409); a session live on ANOTHER bridge just disappears when it
  next closes and re-lists. `listKnownWorkspaces` (the /api/projects source)
  likewise filters `deleted=0 AND archived=0` (2026-09-30): a workspace whose
  every row is archived rendered as an EMPTY project entry ("没有会话的项目"
  in the remote history list) because the session listing hides archived rows
  while the workspace list kept the group — the sessions count now counts
  only visible rows too.
- **Session titles auto-name exactly ONCE, and a manual rename must fan out
  through `renameSessionCore` — never a partial write** (2026-10-30): the
  bridge seeds the title from the first prompt, the backend's FIRST
  `generated` push may replace the seed (`server.autoTitleFinalized` freezes
  the phase; every later `generated` — a deferred sidecar result, the resume
  re-emission after the stored event rotated out of the retention window — is
  ignored), and after that only manual renames (`/rename`, the remote rename
  endpoint, a `custom` push from the desktop App) may change it. A rename that
  skips the v4 `renameSession` command leaves the backend store stale and
  every backend-derived read resurrects the old title ("改名被重置":
  `adoptStoredTitle` read the stale `session/list` title after a restart, and
  the resume title re-emission re-pushed it). The command sets
  `titleSource=custom` (sticky — the backend's own generation is skipped
  forever), and the v4 gateway COLD-RESUMES non-resident sessions for it, so
  idle sessions are renamable too. Invariants: the rename covers the FULL
  `sessionAliases` group (one spelling is not enough — another alias's load
  adopted the stale title and reset it); `adoptStoredTitle` is pin-first
  (sibling alias title → durable `title_overridden` title via `readTaskTitle`
  → backend `session/list`); a placeholder renamed before first use replays
  the rename at materialization (`ensureRealSession`). `/resume` into an
  editor thread broadcasts the adopted title as a `session_info_update` right
  after the adoption flight: Zed derives a PROVISIONAL thread title from the
  first prompt's first line (conversation_view/thread_view.rs) and only a
  pushed title replaces it — for an adopting thread that line is the
  `/resume` command itself, so without the push the conversation stayed
  titled "/resume" (observed 2026-11-10). The push rides BEFORE the replay
  batch takes the session's send guard. `adoptStoredTitle`'s backend tier
  asks `session/list {sessionIds:[id]}` first — the BARE listing is the 50
  most recent sessions across ALL workspaces (upstream default limit), so an
  old conversation was never found; a backend rejecting the key (strict zod)
  falls back to the bare listing.
- **Releases: the process lives in `.zcode/docs/releasing-runbook.md` alone.**
  Read it before any release work and follow its steps in order; do not
  restate them here (a restatement at this spot was cut off from what an agent
  session receives, and the local sync was skipped at v0.83.0, v0.116.4 and
  v0.116.5).
- **A Relay Bridge serves BOTH faces; its V1 face is a contract change on the
  same relay (ADR-0040, 2026-12-05)**: `relayRouter` (src/relay/run.ts) hands
  the connection to the SDK's protocol router exactly as the ZCode bridge
  does — `protocolVersion >= 2` is the V2 app, anything else the V1 app
  (`buildV1App`), both over ONE `AcpRelayServer` state. Invariants:
  - **V1 `session/prompt` is answered at TURN END**, with the upstream's own
    response and only after every update of the turn is on the wire
    (`PromptJob.completion` → `flushSends`); V2 still answers at insertion.
    Every exit of `runPrompt` must settle its job — a job never settled is a
    V1 request that never answers — which is why `execute()` carries a
    fallback outcome and `drop(pending)` settles cancelled ones.
  - **Per-connection projection (`shapedFor`)**: V1 never receives
    `state_update` or `replay_complete` (the SDK's V1 `SessionUpdate` union
    has no such kinds), a native V2 `user_message` goes out as
    `user_message_chunk`, and a `notice` reaches only a `session.notices`
    advertiser — everyone else gets its text as an `agent_message_chunk`.
    A replay goes to the requesting connection alone, and no
    `replay_complete` is synthesized for V1.
  - **Advertised capabilities are the upstream's declaration with every
    relay-served key rewritten** to what its routes really do: a route is
    registered exactly when it can be called, `session.close` always,
    `authenticate` only when the upstream offers `authMethods`. `has()` in
    engines/capabilities.ts (anything but undefined/null/false) gates the
    route AND the advertisement — never split the two.
  - **A hosted relay is not its own guest**: the connection whose
    `clientInfo.name` is `HOST_CLIENT_NAME` (src/relay/hosted-relay.ts) does
    not count in `hasGuestClients()`, and the relay exits by itself 10 min
    after the last guest is gone and nothing runs (`watchHostedIdle`,
    one-shot — a per-tick callback relaunched the exit on every tick).
- **A Relay Bridge declares what IT serves and derives the rest from the
  engine's declaration — never leave a bridge-owned surface undeclared**
  (2026-12-09): the relay's V2 `initialize` (`v2AgentCapabilities`,
  src/relay/server.ts) is what a product client gates its features on, and the
  Capability Contract (src/engines/capabilities.ts) is the single gate for
  everything the engine owns. Two surfaces are the relay's OWN and are declared
  for every engine: `session.archive` (the archive bit is bridge state) and
  `_meta.zcode.fs` — the loopback `/fs/list` + `/fs/file` endpoint is mounted
  by the shared `startBridgeEndpoint` for a relay too, scoped by the relay's
  own `sessionCwds` (written in `track()` on new / resume / fork), and the
  hub's `/api/instances/{id}/fs/*` proxy is a byte proxy. The relay declared
  no `fs`, so file browsing was hidden on pi, antigravity and dsh while the
  endpoint answered all along (reported as "文件浏览不可用"). And the
  capability table carried `mcp.{http,sse,acp}` but no `stdio`, so an engine
  declaring `mcpCapabilities.stdio` (the pi adapter does) was never
  re-advertised as `session.mcp.stdio` although the relay forwards its servers
  — a table field must exist for every transport an engine may declare.
- **A relay turn publishes ADR-0037's clocks, measured from the relay's own
  frames** (2026-12-09, `src/relay/turn-clock.ts`): `turnMs` = answer − send,
  `llmMs = turnMs − union(tool windows, open asks, first-output waits)`,
  published on the idle `state_update` as `_meta.zcode.{turnMs,llmMs}` beside
  the usage (the relay's V2 snapshots alone: the V1 prompt answer carries no
  private `_meta.zcode.usage`) — only for a turn that reported usage. An
  upstream that sends its OWN idle `state_update` keeps the turn's end to
  itself: no second idle is synthesized for the clocks'
  sake (a contradicting `stopReason` is the older risk), so such an engine's
  clocks reach the prompt's sender alone — the pi adapter sends no
  `state_update` and does not hit this. Before this, relay engines showed no
  tps at all. Two differences
  from the ZCode face, each deliberate: a tool window opens at `in_progress`,
  not at the first `tool.updated` (the pi adapter emits `pending` while the
  model still streams the call's arguments — the model's time), and an
  upstream ask (a permission prompt, a question) is a window of its own,
  because the pi adapter's approval runs in the `tool_call` hook BEFORE any
  `in_progress` — without it every tool-approval wait on pi read as
  generation time. BOTH faces also drop each model request's wait for its
  FIRST output (ADR-0037 amendment, 2026-12-10 — `EventTranslator` and
  `TurnClock` alike): the window runs from the request's start (the turn's,
  or the moment the last tool window closed) to the first non-empty output
  delta, and it is booked ONLY by a SECOND frame of that request — a lone
  frame carries output made during the wait (a one-chunk answer read
  327 tok/s without that rule), and a request that streamed nothing keeps
  its wall time. GLM's first frame lands 2–4 s into every request, so a
  one-tool turn read 14 tok/s against a real 108. An engine that BILLS
  thought tokens would read HIGH under that rule (the thought is made before
  the visible answer, inside the leading waits, and `outputTokens` may count
  it), so the relay keeps the OLD clock for such a turn
  (`TurnClock.finish(usage)`: `thoughtTokens` above zero keeps every wait).
  Do not try to exempt engines that stream their thought by counting the
  thought characters shown: Antigravity's whole thought landed as ONE
  245-character chunk for 227 billed tokens. A 27-token turn there is 25
  thought tokens and "OK" — `thoughtTokens` is a subset of `outputTokens`,
  never add them. The ZCode face has no such signal (the backend reports no
  reasoning count for GLM, whose reasoning streams), so a provider with
  hidden reasoning reads high there.
- **The bridge computes the turn rate and the clients only display it
  (ADR-0037 amendment, 2026-12-11)**: `tps` — `outputTokens` per second of
  `llmMs`, one decimal, of `turnMs` where the LLM clock is not positive
  (`turnRate`, src/turn-rate.ts) — rides where the clocks ride: the idle V2
  snapshot's `_meta.zcode.tps` (both faces' V2 snapshots; the V1 face has no
  turn-state notification and no `_meta.zcode.usage`). A turn that reported no
  output tokens publishes none. A client no longer divides for itself: an old
  client ignores the field, a new client on an old bridge falls back to its own
  division off the clocks, which are still there.
  **A live rate is the ZCode face's alone**: while a turn runs, the loop
  republishes the turn's rate so far on the RUNNING V2 snapshot every 5 s
  (`TURN_RATE_INTERVAL_MS`; no timer of its own — `runEventTurn`'s 500 ms
  poll is the clock, `noteV2LiveTurnRate` → `emitV2StateSafe`). It is the
  same quantity as the final figure, so the readings converge on it: the
  chain's finished turns by their reported counts and clocks, the turn under
  way by its stream — text, reasoning and tool-argument deltas estimated at
  0.85 tokens per CJK character and 0.25 per other UTF-16 unit
  (`estimateOutputTokens`, fitted on 365 completed requests in the session
  store; "four characters per token" reads about four times low on
  Chinese). A running tool changes nothing: numerator and clock both stand
  still. No reading until the CHAIN's clock has run 1 s
  (`TURN_RATE_MIN_CLOCK_MS` — a chain turn opens on its predecessor's final
  figure, not on nothing), none while an ask is open (this face's clock
  keeps a question's wait, and a rate falling while the user thinks reads as
  the model slowing), none from a held prompt, none after a cancel. The END
  transition drops the live figure (`dropLiveTps`, holders or not), so no
  later busy window — a foreign turn, a compaction, the next prompt — opens
  on the previous turn's. V1 gets no live notifications; a relay engine gets
  the final figure alone (an engine may hand its thought over once, as a
  summary, so its tokens cannot be estimated from the stream). A cancelled
  or degraded turn publishes no rate: its usage is cleared with its clocks.
  Tests: `tests/turn-rate.test.ts` (the figure and where it rides),
  `tests/event-translator.test.ts` ("live turn rate"),
  `tests/v2-prompt.test.ts` ("v2 live turn rate").
- **The relay's replay contract is the CLIENTS' one: `_zcode_tail`, not `start`
  (2026-12-11)**. The product clients attach with
  `replayFrom: {type:"_zcode_tail", limit:30}`; their reconcile re-entry OMITS
  `replayFrom` altogether (zcode-acp-app `acp_client.rs:739-741`, React
  `appStore.ts` `load(0)` — never `_zcode_tail` with `limit: 0`, which the
  ZCode face refuses). The relay used to accept `start` alone and answer
  -32602 to everything else. Every agy conversation was therefore
  un-restorable from the app — the attach failed, nothing replayed ("恢复后是
  空的"), and because `track()` runs only after a successful open the id never
  entered `known`, so the next prompt answered `-32002 session not found`
  ("会话ID错误"). Both halves reproduced live on the frontend workspace before
  the fix. Invariants:
  - **A tail is SLICED from the engine's store, never cut out of an upstream
    replay**: `session/load` replays the whole history and a v1 agent marks no
    boundary, so `src/relay/history-slice.ts` folds the store's frames the way
    a CLIENT does (zcode-acp-app `replay.rs` `apply_one`, React `applyOne` —
    the same fold; identical to both on all 33 stored conversations) and
    slices on turn starts. Consecutive same-role text chunks are ONE message;
    a tool row joins the trailing assistant message only when that message's
    last part is itself a tool — after text it opens its own. A turn starts
    at the FIRST user frame of a run only: consecutive user frames (`/compact`
    sent right before the next prompt, two prompts with no reply between — in
    2 of the 33 stored conversations) are ONE bubble to a client, and a slice
    that opened at the second cut it in two (90 of the 1034 boundaries the
    slicer can produce on the stored conversations; 0 since).
    `totalMessages` is that fold's count — the number the clients' reconcile
    compares between two attaches. Frames carry no message ids, so
    `lastMessageId` is null.
  - **`_zcode/session/load_earlier` is part of the same contract** — a sliced
    attach has nowhere else to page from. It reads the same store, marks every
    frame `_meta.zcode.earlierPage` (the clients' live-vs-page routing), and
    answers `cursor expired` (-32602) when the store shrank under the cursor.
    It is registered on EVERY engine and answers -32601 itself when the engine
    has no store: a method that silently vanishes leaves a client's
    `Method not found` with no way to tell "not supported" from "bridge too old".
    A page is OLDER than the view and is never observed into the transcript
    cache: `RelayTranscript` is newest-last and appends, so the first version
    of `loadEarlier` put paged turns after the newest ones in every Session
    Handoff of a relay conversation.
  - **A store slice is not a replay window**: it is read from disk, not
    streamed by the agent, so it needs only `session/resume` upstream and
    cannot capture a live turn's frames — the "no load over a streaming
    prompt" rule does not apply to it. The store is read on two attaches
    alone: one that asks for history, and the reconcile attach (`replayFrom`
    omitted) on an engine that can serve a slice. The latter replays nothing
    — not even a `replay_complete` — and answers the SAME `replayMeta` the
    tail attach would (the empty slice a limit of 0 builds, plus
    `turnActive`), so the clients' "unchanged" shortcut fires on a relay as
    on the ZCode face. 0.116.2 answered none there: every re-entry read
    "history moved" and cleared the painted view to replay the tail
    wholesale. `turnActive` is the half that keeps a mid-turn re-entry honest
    — the store holds nothing of the running turn, so the count alone reads
    "unchanged". A store that cannot be read fails nothing: the attach opens
    the session and answers no `replayMeta`, and the client falls through to
    a tail attach. The decode is 7–26 ms cold on the largest stored
    conversation (69.8 MB) and 1–3 ms warm.
  - An engine with `loadSession` but no `session/resume` cannot serve a slice
    (its only open replays everything), so its own replay stays the source.
    Tests: `tests/relay-server.test.ts` ("session/resume replay contract").
  - **The engines with a store are antigravity
    (`src/engines/antigravity/history.ts`) and pi (`src/engines/pi/history.ts`,
    2026-12-13 — the pi Gotcha)**: `relayHistory` (src/relay/run.ts) hands
    `runRelay` the one for its engine and none to any other, which keeps the
    notice.
- **Auto-compaction on a relay is HOST-TRIGGERED: the bridge decides when, the
  engine how** (2026-12-09): `autoCompact.threshold` /
  `ZCODE_ACP_AUTO_COMPACT_THRESHOLD` now apply to any relay engine whose agent
  lists `compact` (with or without the slash — the pi adapter lists
  `compact`; a fake upstream that only spells it `/compact` hides this) and
  reports a context gauge (`usage_update.used`). At a user turn's `end_turn`
  with `used >= threshold`, no prompt waiting, and outside the re-arm band
  (`used < postUsed + threshold/2` since the last compaction — a failure or a
  floor above the threshold must not repeat at every turn end), the relay
  submits `/compact` through the Bridge Queue as a **system job**
  (`PromptJob.system`): not echoed as a user row, not in the transcript, not
  in the queue view, and its idle snapshot carries no usage or clocks (the
  last user turn's readouts stand). Invariants:
  - `session/cancel` during the compaction is NOT forwarded — only a forced
    close cancels it — the ZCode face's rule ("ESC must not kill a
    compaction"); a client prompt queued behind it is still dropped.
  - A failed compaction, or one the agent ended as anything but `end_turn`, is
    a notice (`messages().autoCompactFailed`) over a pure idle snapshot —
    never a "turn failed" state over a turn that succeeded — and it enters
    the band. A compaction interrupted by a close reports nothing.
  - `commandNames()` reads `available_commands_update`; a list that stops
    naming the command withdraws it.
  - No gauge, no automatic compaction: a model whose context window pi does
    not report gets no `usage_update` (the Context gauge is never
    synthesized), and pi itself compacts nothing without a window — manual
    `/compact` still works. pi's own mid-turn compaction (its `compaction.*`
    settings) is untouched and still wins where it triggers first.
- **A relay's ONE declaration to its upstream stands for every connection it
  will ever hold — what the upstream sends on that word is served PER
  CONNECTION, never broadcast** (2026-12-09, ADR-0040's amendment). The
  relay's `initialize` (src/relay/upstream.ts) declares `elicitation: {form:
{}}` and `session: {compaction: {}, cursors: {}}` beside the `fs` /
  `terminal` refusals, because an engine that honours the declaration gates on
  it: the pi adapter sends a form, a compaction row and a cursor only to a
  client that said it may, so — undeclared — the feature was missing on every
  client however capable. Three rules keep that one declaration safe for every
  engine:
  - A `compaction_update` / `cursor_update` reaches a V1 connection only on
    its own word (`shapedFor`, as a `notice` already did); V2 gets both as
    they came. A compaction a V1 connection cannot take as a row is NOT
    dropped: it reaches it as one line of text (`compactionNotice` — the
    notice itself to a `session.notices` advertiser, an agent message to
    anyone else, no summary). An engine that reports rows sends no notice, so
    dropped, the compaction went by silently on every editor (Zed) where the
    pi adapter's notices had shown it — the first cut's test pinned "the
    editor heard nothing". A cursor has no text to give and is dropped.
  - An upstream's `elicitation/create` is asked of the connections that
    declared `elicitation.form` alone (`RelayInteractions`; a V1 connection's
    word is recorded at its `initialize`). Clients attached and none able: the
    ask FAILS at once (-32601) — the interaction timeout is "forever" unless
    configured, so a hold would never end. Nobody attached: it HOLDS like a
    permission; a client that can take a form is asked when it re-attaches,
    one that cannot is not sent it and ends the wait with the cancel a
    timeout would have given. The old broadcast was harmless only while a
    compliant upstream was told nothing and never asked.
  - A relay mints the id it reports a prompt's row under (`job.messageId`),
    and that id rides the upstream `session/prompt` as
    `_meta.zcode.messageId` for an engine that anchors fork cursors on it —
    the client hangs the cursor on the row it was reported. A system job (the
    host-triggered compaction) reports no row and carries none. `session/fork`
    forwards a V2 `cursorId` to the upstream verbatim.
- **The Universal Entry's engine router wraps the stdio connection ALONE
  (ADR-0041)**: `EngineRouter` (src/relay/engine-router.ts) sits between the
  byte stream and the protocol router at the parsed-message level —
  `engineRouter.wrap(acp.ndJsonStream(...))` in src/index.ts; the WS endpoint
  is untouched, because product clients speak V2 and pick an engine when they
  create a conversation. What bites whoever "simplifies" it:
  - **The hosted child is the RELAY**, `zcode-acp server --backend <kind>`
    through `runtimeSpawnParts(distCliEntry(), …)` (hosted-relay.ts) — never
    the upstream agent directly, and never a plain `node cli.js` hop (that
    hands itself over first, and where a process cannot replace itself —
    Windows, a Node older than 22.15 — leaves that Node parked beside every
    relay). Its env is
    `hostedRelayEnv`: the host's per-role vars (`ZCODE_ACP_REMOTE_ORIGIN`,
    `_REMOTE_PIN_CWD`, `_SPAWN_NONCE`) are stripped or the child acts as its
    host's twin; the handshake declares the EDITOR's own
    `clientCapabilities`, so the relay asks the host for files, terminals and
    notices as it would an editor.
  - **A thread leaves ZCode only while KNOWN empty**: a `session/new` answer
    proves it, so does a load that replayed no HISTORY_KINDS frame. Every
    prompt ends it, and so does any conversation content an engine sends for
    the thread (`noteHistory`) — a load's answer alone is not trusted.
  - **ZCode's `available_commands_update` goes out BEFORE its `session/new`
    answer**, when the thread is not yet known fresh: the injection cannot
    ride that first frame, so `settleNew` re-pushes the list with the
    `/engine:<short>` commands right after the answer (a microtask — the
    response is already queued ahead on the single writer). Without the
    re-push a brand-new thread shows no engine command at all.
  - **`moving`**: from a `/engine:` command's arrival until its outcome, the
    thread's other frames are routed afterwards (the `exclusive` chain). A
    prompt typed while the relay starts (up to 90 s) would otherwise run on
    ZCode and then be stranded behind a binding.
  - **Ids**: `f-<ns>:<n>` a forwarded request, `relay-<ns>:<n>` one of the
    relay's asks, `syn-<ns>:<n>` the router's own request to ZCode (its answer
    is consumed in `fromEngine` and never shown). `$/cancel_request` is mapped
    back for an ask id AND for the editor's own request on a bound thread
    (`forwardedByEditorId`) — forwarded to ZCode instead, it reached nobody and
    the engine's turn ran on; the relay treats that cancel as `session/cancel`
    (`promptV1` reads the handler's `signal`). An ask entry survives the
    cancel so a late answer still reaches the relay, and so does a `syn-`
    entry after its timeout, as a tombstone: ZCode's late answer is swallowed
    there instead of reaching the editor under an id it never sent.
  - **Frames of a relay reach the editor only for a thread bound in THIS
    process** (`outerBoundTo`): a relay registers with the hub and may carry
    other clients' threads, and an answer or cancel from here would win the
    relay's first-answer race.
  - **`bind()`** parks what the relay sends for the new session before the
    binding exists (`cradle`) and replays it after — that is the engine's
    command list — then calls the ZCode engine's close path
    (`retireOnEngine` → `zcodeBridgeTarget(server).closeSession(sid, {force:
true})`). That path answers `unknown` for an untouched lazy placeholder,
    and that is correct: nothing was resident and nothing is advertised — and
    the placeholder STAYS, because it is what `/engine:zcode` resumes (on a
    later process too, through the durable lazy-alias record); dropping it
    would break the switch back instead of cleaning anything up.
  - **A reopened thread carries its MCP servers again** (`mcpsOf`): the
    thread's last-declared list (`threadInfo`, from its `session/new` or a
    later load/resume) rides every `reopen`, because a resume REPLACES the
    engine's list with whatever the request carries — pi registers servers
    only at spawn, so `mcpServers: []` there silently took the thread's tools
    away after the hosted relay's 10-minute idle exit. A failed ZCode
    `session/list` is passed through as the error alone: rows merge into a
    list, never into a refusal.
  - **A thread that never ran a prompt is CREATED again when the engine cannot
    reopen it** (`reopen` → `recreate`): pi writes no session file before a
    session's first message, so after the hosted relay's idle exit its engine
    knows an empty thread's id no more (the resume answers "unknown session"),
    and refusing the thread for good would kill a conversation that has
    nothing in it to lose. The alias record carries `started: true` from the
    thread's first prompt (`markStarted`, durable like the binding — a later
    process must know too): only a record without it may be re-created, under
    a new engine id behind the editor's own. A thread with a history is
    refused, never replaced.
  - **`switchBack` asks ZCode FIRST** (a synthetic `session/resume`, whose
    config and modes are pushed to the editor), then drops the alias and only
    then closes the conversation on the relay — unbound BEFORE the close, so
    what ZCode sends meanwhile is the thread's (a close waits on the
    upstream). Reversed, a thread ZCode cannot reopen ends up on neither
    engine. ZCode's frames for a still-bound thread are dropped, EXCEPT an
    `available_commands_update`, which is kept in `zcodeCommands` and re-pushed
    by the unbind: ZCode announces its list at 50/300/1000 ms (io.ts), and a
    resume slower than all three would else leave the thread without ZCode's
    commands on a process that never saw them. A composite id
    (`e:<base64url(kind)>:<base64url(id)>`) never goes back — no ZCode thread
    stands behind it.
  - The list merge widens the FIRST page only (3 s budget per engine, a 10
    min start cooldown a list respects and a command bypasses); a failed start
    also takes that engine out of every fresh thread's menu. Commands are
    offered on V1 connections only (tests/engine-router.test.ts: a fake ZCode
    engine over `duplex()` and fake relay processes through `spawnRelay`).
- **A supported engine is BUILT IN — `custom:<id>` is the owner's own
  extension point, never the way an engine ships (owner, 2026-12-06)**: dsh
  (DeepSeek Harness) rides the relay as the built-in `dsh` kind (`DSH_KIND`,
  src/engines/registry.ts — launch line `dsh --profile acp`, overridable
  through `backends.dsh` like `backends.antigravity`), exactly like
  `antigravity` and `pi`; pointing the owner at a `custom` entry for it was
  the 2026-12-05 miss. Nothing else is written per engine: the probe, the
  hub's incubation, `/engine:dsh` and the `agents` table all follow the
  registry. Facts NOT from a live run (dsh was not installed here; read from
  the published packages, `@deepseek-ai/dsh-acp` 0.2.2-rc.5 and 0.2.3-alpha.4):
  it needs Node >= 24.9 — on an older `node` the launch line must name a
  launcher that has it; its ACP is automation-only BY DESIGN — `initialize`
  declares `sessionCapabilities: {close, list, resume}` and no `loadSession`
  (the package readme: "No transcript replay", `session/load` stays "outside
  this automation surface") — so the relay attaches through `session/resume`,
  a reopened conversation opens EMPTY though the model keeps its own context,
  and a history view for dsh would have to read dsh's own session store (the
  ADR-0030 route; antigravity answers `session/load`, pi replays from its
  session files); no streaming, commands, modes, fork, rename or delete. The
  `dsh` in `src/backend/adapter.ts` is the never-built native
  adapter's dormant PR1 scaffolding (ADR-0023 / ADR-0030), not this engine.
- **The pi Engine Adapter is held to a stricter turn contract than pi itself
  (ADR-0042; src/engines/pi/)**: one ACP session is ONE pi child
  (`pi --mode rpc --no-themes -e <bridge-extension> [--session <file>]`) and
  two children must never share a session file — two appenders corrupt the
  branch, so `setupSession` closes a previous child registered under the same
  id. **A turn ends only at `agent_settled`** (between `agent_end` and it pi
  may auto-retry or compact-and-retry), exactly one pi `prompt` is in flight
  per session through an adapter-side queue (never `steer` / `follow_up`), and
  every notification is flushed down `emitChain` BEFORE the response resolves.
  A failed run is a visible error notice plus a rejected prompt — never a clean
  `end_turn`; credential-shaped errors answer `-32000`, which the engine probe
  reads as `warning`. `PiRpcProcess` splits records on LF over BYTES (`Buffer`),
  never through `readline` (it also splits on U+2028/U+2029, valid inside JSON
  strings). Tool approval is the bundled extension's `tool_call` gate
  (`bash` / `powershell` / `edit` / `write` in the default `build` mode;
  `ctx.ui.confirm` → `extension_ui_request` → ACP `session/request_permission`),
  handled in the SAME serialized chain as the events because
  `tool_execution_start` must precede it for the tool name to resolve. What
  the pi 1.8.0 source (read, not probed — `.zcode/scratch/pi-pkg-1.8.0/`) says
  that the adapter leans on:
  - **The client's MCP servers must be known BEFORE the spawn** — pi has no
    RPC to register one later, so they ride `ZCODE_ACP_PI_MCPS` and the
    extension registers them. So the warm probe child (registered none) serves
    a first `session/new` only when it declares NO server, and a held session
    keeps whatever it was spawned with.
  - **No `ZCODE_ACP_*` of the bridge reaches pi** (`withoutBridgePlumbing`,
    utils.ts; the relay's `launchUpstream` applies the same strip for every
    engine): a hub-incubated bridge's remote token would else sit in the env
    of pi's `bash` and of every MCP server it spawns. `ZCODE_ACP_DEBUG` stays
    (it only opens a log).
  - **`session/cancel` ends the prompt `cancelled`, whatever pi reports for
    the aborted work** (`/compact` included — pi fails that RPC with
    "Compaction cancelled") and closes an open permission ask as a denial:
    `askPermission` takes the session's abort signal with
    `stopWaitingOnCancel`. Without it the ask sat on `eventChain` forever and
    every later pi event queued behind it. A rejected prompt is one a client
    may re-send; an unasked-for compaction must not run that way.
  - **An extension command's `disposition: "handled"` describes the submitted
    prompt only** (docs/rpc-commands.md): the handler may have started a run
    (`ctx.sendUserMessage`) or still be waiting on a dialog. `settleHandled`
    closes its prompt when pi is idle (`agent_start` counter, then
    `get_state.isStreaming`), and an accept window that passes on an OPEN
    dialog is waited out (`session.dialogs`), not failed.
  - **Sign-in is `pi auth login` in a terminal and nothing else**:
    `authenticate` answers the in-person error, `authMethods` is the same one
    entry everywhere, and a pi with no model never answers the probe — it
    prints its guidance to stderr and exits 1 (main.js). `withProbeChild`
    reads that tail and maps it to the `-32000` verdict instead of a broken
    install's `-32603`.
  - **Session files follow pi 1.8.0 exactly** (sessions.ts): the default
    root nests one `--<encoded cwd>--` directory per cwd, a CUSTOM session
    dir (`PI_CODING_AGENT_SESSION_DIR`, or `sessionDir` in settings — a
    project's `.pi/settings.json` ahead of the agent dir's, a relative path
    from the working directory) is FLAT. `sessionLocations` lists a project's
    dir together with the rung under it: pi reads project settings only for a
    project it trusts, and the trust store is not guessed at. pi encodes its
    own `process.cwd()` (symlinks followed), so `encodedCwdDir` resolves the
    same way. Nothing is written before a session's first user/assistant
    message (then the whole file at once, `wx`) — so an empty session is
    invisible to `session/list` right after `session/new`, a load or resume
    consults the LIVE child first (`heldSession`), and the adapter must never
    create that file itself.
  - **`session/load` replays the active branch of `get_entries`**
    (`branchEntries`, to the requesting connection only): `get_messages` is
    pi's working context, truncated at the last compaction. **`session/fork`
    is pi's `clone`, or pi's `fork` at a cursor** (below): `fork` cuts BEFORE
    a user entry — the wire RPC takes an `entryId` alone and no `position`
    (only `clone` forks "at", at the leaf) — so a cursor-less fork refused
    every finished conversation and dropped a pending one.
    `set_thinking_level` is clamped by pi — the reported level is read
    back (`refreshSelection`), never the one asked for.
  - **The relay reads the same session files for the history it never asks
    pi to replay** (`src/engines/pi/history.ts`, wired by `relayHistory` in
    src/relay/run.ts; 2026-12-13, pi 1.9.0 read): a tail attach runs no
    upstream `session/load` over a prompt that is streaming (the relay's
    replay Gotcha), and pi had no store for the slice — so the phone App
    re-entering a running conversation got the "History not replayed" notice
    over an empty view, and its history only once the turn had ended.
    `PiHistory` reads the session's `.jsonl` synchronously in the relay
    process and builds the frames with the adapter's own `branchEntries` /
    `replayMessages`: equal to what `replayTo` sends, cursors included. Every
    product client's attach on pi is therefore a store slice with the
    reconcile metadata, and `_zcode/session/load_earlier` pages for it, as on
    antigravity; a V1 editor's `session/load` still gets the adapter's own
    replay. Verified against the real pi (the frames equal a fresh child's
    own replay, idle and mid-turn) and read-only over 18 real sessions (all
    version 3, a read ≤ 14 ms). What the reader leans on:
    - The active branch is the path from the file's LAST entry — where pi's
      own index leaves the leaf on a load, since nothing in the bridge
      navigates pi's tree and a fork runs in a child of its own.
    - Mid-turn the file holds every message that ENDED, the running turn's
      prompt too (filed as the turn begins), and none of the reply still
      streaming — so nothing arrives twice. pi announces a message before it
      appends it, in one synchronous step: an attach that reads between the
      two misses or repeats that single frame, and the next one reads whole.
    - A file that moved under the read (size + mtime) is read again, once; a
      line pi is still writing is left out, as pi's own loader leaves it. The
      frames of the last read stand while the file is unchanged: every attach
      and every older page reads the store.
    - A version-1 file is NOT read (`unreadable`, said once per reason): pi
      assigns the entry ids when it loads one, so until then the conversation
      is the upstream's to replay. No file yet is `missing`, and the notice
      stands as before.
  - **What the CLIENT declared gates three kinds — and behind a relay the
    declarer is the RELAY, not the product client** (2026-12-09;
    `holdersDeclare`, agent.ts; the relay declares all three, see the relay
    Gotcha above). A connection that declared nothing loses nothing it had:
    - _Fork cursors (`session.cursors`)_: every user row is reported under an
      id — on a replay the pi entry id, live the `_meta.zcode.messageId` the
      prompt carried (the relay's own row id; no id, no cursor) — and a
      `cursor_update {cursorId: "after:<pi entry id>"}` follows it. The entry
      id is read by `get_entries` AT the user `message_end`: pi persists the
      entry in the same synchronous segment that emits the event, so the
      branch is complete at the answer. `after:<id>` is pi
      `fork {entryId: <the NEXT user entry>}` — the conversation through that
      row's answer, since the wire `fork` has that one position — the last
      row is `clone`, and an id naming no user entry of the active branch
      answers -32602. Do not fork at the row's own entry: that drops the row
      the user pointed at.
    - _Dialog forms (`elicitation.form`)_: `select` is one `oneOf` field;
      `input` / `editor` are the ZCode engine's skip-sentinel field plus its
      `q_0_other` free text — the only shape the product clients render (a
      plain string field is declined unseen). pi's `timeout` (ms) and
      `session/cancel` abort the ask. **A form every holder REFUSED
      (`FormRefused`) is NOT a cancel**: the relay declares the form for its
      V2 holders, and with only editors attached it answers -32601 — the
      dialog then takes the undeclared path (`select` as a permission ask,
      `input` / `editor` cancelled with a notice). An `editor`'s `prefill` is
      read-only in the field's description; no client has a field a form can
      prefill.
    - _Compaction rows (`session.compaction`)_: one id per compaction —
      `in_progress` at `compaction_start`, then `completed` with pi's
      summary, `failed` with pi's message, or `cancelled` — and the
      `usage_update` with the smaller context after it; pi's own mid-turn
      compaction the same way. In rows the "tokens A → ~B" notice is not
      sent: the row has no field for it. A connection that cannot take the
      row gets a line of text instead — the adapter's notice when it is
      attached directly, the relay's wording (`compactionNotice`, no counts)
      behind one.
  - **The command list travels as `available_commands_update`, timed AFTER
    the response** (50/300/1000 ms, `scheduleCommands`): pi sends no
    commands-changed event on its RPC stream (1.8.0 docs), the list is read
    once per session at `setupSession` (`get_commands`), and the relay
    answers `session/new` with an EMPTY `availableCommands` of its own
    (relay/server.ts) — a result field alone leaves every editor's and the
    App's `/` menu empty. Every entry carries a string `description`: SDK
    2.12.0's client SKIPS an entry that fails its schema (`vecSkipError`), so
    a description-less pi command would silently vanish. Inline is wrong
    twice: a client still adopting the session drops an early frame, and
    inside a load's replay window the frame would be the replayer's alone.
  - **The pi mode is the adapter's own, and one FILE per child is the
    whole hand-off** (options.ts `PI_MODES`, bridge-extension.ts,
    mode-file.ts): pi has no permission mode, so `plan` / `build` / `guarded` /
    `yolo` carry the ZCode engine's ids and display names (`modeState`, so one
    client control serves every engine; `edit` has no pi counterpart and is
    not offered). `build` — the default, so nothing changes for an existing
    session — asks for every mutating tool call; `guarded` asks for a
    recursive `rm` (any spelling), `sudo` or a chmod/chown to 777 alone (pi's
    `permission-gate` example, `DANGEROUS_PATTERNS`); `plan` is pi's
    `plan-mode` example: the write tools leave the model's list in
    `before_agent_start` (`pi.setActiveTools`, the ONE hook where pi applies
    it to the run — put back on leaving, and whatever else changed the list
    meanwhile stands), bash is a read-only allowlist (`isSafeCommand`),
    anything else is blocked WITH a reason and only an unknown tool asks; a
    system prompt section (`PLAN_SECTION`, pi diffs sections by name —
    omitted means removed) tells the model. `yolo` gates nothing. **The plan
    allowlist is pi's plus a closure, not pi's verbatim**: pi's two lists
    match WORDS in a command that must START with a safe program, which let
    `curl … | sh`, `curl -o ~/.zshrc …`, `find . -delete`, `sort -o`,
    `echo hi; sed -i …`, `env sh`, `awk 'system(…)'` and the like through
    unasked — so each part of a pipeline is checked on its own, a chain /
    substitution / second line is blocked (`CHAIN_PATTERNS`), and so are the
    safe programs' own write and execute flags (`WRITE_PATTERNS`,
    `curlWrites`); every row is pinned in `tests/pi-adapter-extension.test.ts`
    and a new corner is a new row there. It is still an allowlist and not a
    sandbox: `git diff --ext-diff` (a driver configured in the USER's git
    config) and `date -s` (root) pass it. Why a file: pi's RPC has no
    host→extension channel, and `prompt` rides a slash command that queues
    BEHIND the running turn — so the extension reads `ZCODE_ACP_PI_MODE_FILE`
    at every `tool_call` and `before_agent_start`, and a switch lands
    mid-turn. Missing or invalid reads `build`. The file is born in
    `defaultSpec` and goes in `noteChildExit` (the warm probe child's too); a
    mode lives as long as the child — a reloaded session starts in `build`.
    `session/set_mode` switches THIS (it used to take a thinking level, which
    is the `thinking` option's own); `config_option_update` and
    `current_mode_update` both come from the one value (the V2 face drops the
    latter, as for every engine).
  - **The context gauge is pi's number, per response, and never synthetic**
    (turn.ts `contextTokensOf`, agent.ts): a `usage_update {used, size}`
    follows each assistant `message_end` that carries a valid usage — pi's own
    `getAssistantUsage` rule: an error, an aborted or an all-zero response
    says nothing about the context — with `used` = pi's
    `calculateContextTokens`. After a compaction it is pi's
    `estimatedTokensAfter`, and a model switch re-shows it against the new
    window (`usageUpdate()` re-reads both). The window is
    `get_state.model.contextWindow`, else the model list's entry; with none
    there is no gauge. A session with a past shows pi's own estimate
    (`get_session_stats.contextUsage`) 100 ms after its open ANSWERED, like
    the command list: `tokens` is null right after a compaction until a
    response reports one — then nothing is shown; a fresh session sends none
    (the ZCode engine's rule). A turn's `usage` on the prompt response sums
    its own responses (`beginTurn`; retries included), a cancelled turn
    carries none, and a turn that reported nothing has no `usage` key.
  - **A session's title is two-step, and the listing agrees with both**
    (agent.ts `titleFirstPrompt`, bridge-extension.ts `generateTitle`,
    sessions.ts `readTitle`): the first non-command prompt names the session
    provisionally (the ZCode engine's `first_input` title — first non-empty
    line, 80 characters) and announces `session_info_update`; inside the
    child the extension then generates one by upstream's rules (the first
    USER prompt alone, ≥ 10 characters of input, upstream's prompt, 60 s,
    `cleanGeneratedTitle`; a name pi already has wins) through
    `ctx.modelRegistry.streamSimple` and `pi.setSessionName` →
    `session_info_changed`, which the mapper forwards. A command names
    nothing and leaves the session fresh for the prompt that is.
    `session/list` has no live child: `readTitle` reads a 64 KiB head and a
    64 KiB tail window and takes the LATEST `session_info` name — newest
    first is `[...head, ...tail].reverse()`, the chronological order reversed
    (the tail is the LATER part of the file: a tail-first concatenation
    searches the OLDER name, and a rename or a clear at the file's end never
    shows) — and an EMPTY name clears it (pi's rule) to the first user
    message. A rename in the middle of a file larger than both windows is not
    seen.
  - **The adapter runs against the real pi 1.8.0, hermetically** (2026-12-08;
    `.zcode/scratch/pi-live/` — a temp agent dir whose one custom provider
    points at a fake OpenAI-compatible server in the test process: no
    credential, no quota, nothing under the real `~/.pi`. Run with
    `PI_LIVE=1 npx vitest run --config .zcode/scratch/pi-live/vitest.config.ts`
    after compiling the extension into its `ext/` — the test's header has
    both commands.) Everything above was exercised there end to end — the
    four modes, the title's two steps, the gauge, `/compact`, a resume and a
    cold load in new processes — and the committed tests stay on the fake,
    which mirrors these facts on purpose (ONE `agent_settled` per run: a
    second one ended the next prompt the moment it was registered). What only
    the real binary showed: the default tool list is `read, bash, edit, write`
    on macOS (no `grep` / `find` / `ls` — plan mode explores through `read`
    and the bash allowlist); a call the gate BLOCKS ends as a failed tool
    call whose content is the reason, and the model receives it; `/compact`
    on a session with less text than `keepRecentTokens` (20 000) fails with
    "Nothing to compact (session too small)" — a rejected prompt with its
    notice, like any failed pi command; a compaction's estimate can be LARGER
    than the usage-based gauge before it (it counts the kept text by
    characters) and is still pi's own footer number; the file name is
    `<timestamp>_<id>.jsonl`, the timestamp's `:` and `.` replaced by `-`, and
    a name is `{"type":"session_info","id","parentId","timestamp","name"}`.

## Docs to read before sensitive changes

- `docs/ARCHITECTURE.md` — full architecture writeup
- `docs/PROTOCOL.md` — ACP + ZCode protocol mapping
- `docs/DEVELOPMENT.md` — dev setup and debugging guide
- `docs/TROUBLESHOOTING.md` — common issues and diagnostics
- `.zcode/AGENTS.md` — OPTIONAL machine-local agent notes, gitignored and
  absent on fresh clones (irrelevant to repo visitors); if present, read it
  for environment-specific rules (e.g. gh CLI auth) and the gitignored
  runbooks under `.zcode/docs/`

## Agent skills

### Issue tracker

GitHub Issues (`gh` CLI). See `docs/agents/issue-tracker.md`.

### Triage labels

Five canonical roles: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context (`CONTEXT.md` + `docs/adr/`). See `docs/agents/domain.md`.
