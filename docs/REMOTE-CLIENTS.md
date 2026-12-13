# Remote Clients — Integration Guide

How to attach any out-of-editor client — browser SPA, mobile app, CLI, desktop
tool — to bridge sessions over the network. This document IS the contract:
everything here is implemented by the hub daemon (`zcode-acp hub`) and the bridge's remote
endpoint; anything not written here is not part of the contract.

ACP method semantics are defined by the [ACP spec](https://agentclientprotocol.com);
this guide covers only the transport, discovery, and the multi-client behaviors
on top of it. For how ACP methods map to the ZCode backend, see
[PROTOCOL.md](PROTOCOL.md).

## Topology

```text
remote client ──WS── tunnel ── hub (single entry, one mapped port)
                                  │ byte-level proxy, no ACP semantics
                                  ▼
                    bridge ACP endpoint (loopback, never exposed)
                                  │ same AgentApp as stdio
ACP editor ────── stdio ──────────┘
```

- The hub is the **only** public entry. It does token auth, instance discovery,
  and byte-level WebSocket proxying — no session state, no ACP semantics
  (ADR-0002). The bridge endpoint is loopback-only; nothing dials it but the
  hub.
- One WS connection is bound to **one bridge instance** for its whole lifetime.
  Switching instances means opening a new connection.
- The bridge process lives and dies with the editor that spawned it (ADR-0001):
  close the editor and every remote attachment drops. There is no standalone
  server that outlives the editor.

## Security model

- One shared bearer token (`ZCODE_ACP_REMOTE_TOKEN`) guards both the discovery
  API and the ACP WebSocket. Possession of the token equals **full control of
  every agent session** — prompting, answering permissions, tool-driven file
  writes. Treat it like a password: long, random, never committed.
- The hub speaks plain HTTP/WS. TLS is expected from the tunnel in front
  (Cloudflare Tunnel terminates it; with frp, terminate TLS in front or keep
  the network trusted). The token on cleartext HTTP over an untrusted network
  is a credential leak.
- `/api/*` responses carry `Access-Control-Allow-Origin: *` — the token is the
  security boundary; there is no origin restriction.

## Discovery API

| Endpoint                                               | Auth     | Purpose                                                                                                                                                           |
| ------------------------------------------------------ | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/health`                                      | none     | Liveness probe; `200` body `ok`.                                                                                                                                  |
| `GET /api/instances`                                   | required | Registered bridge instances. Add `?probe=1` to verify first.                                                                                                      |
| `GET /api/instances/{id}/status`                       | required | Real-time per-session running status of one bridge.                                                                                                               |
| `POST /api/instances/{id}/sessions/{sessionId}/close`  | required | Retire a session from remote discovery — see [Closing a session](#closing-a-session).                                                                             |
| `POST /api/instances/{id}/sessions/{sessionId}/rename` | required | Rename a session — see [Renaming a session](#renaming-a-session).                                                                                                 |
| `POST /api/instances/{id}/sessions/{sessionId}/delete` | required | Soft-delete (hide) a session from every listing — see [Deleting a project or session](#deleting-a-project-or-session).                                            |
| `GET /api/quota`                                       | required | Account-level usage stats — same payload as `account/usage_stats`, no ACP connection needed.                                                                      |
| `POST /api/upgrade`                                    | required | Trigger the hub's own staleness check — see [Hub self-upgrade](#hub-self-upgrade).                                                                                |
| `GET /api/projects`                                    | required | Known-project list (remote session-create whitelist) — see below.                                                                                                 |
| `GET /api/fs/list?path=`                               | required | One directory level for the browse-and-create flow — see [Starting a session in a new directory](#starting-a-session-in-a-new-directory).                         |
| `GET /api/projects/sessions?workspacePath=`            | required | A project's full session store incl. closed ones — see [Resuming a closed session](#resuming-a-closed-session).                                                   |
| `POST /api/projects/delete {workspacePath}`            | required | Soft-delete a project and all its sessions (hidden from every listing) — see [Deleting a project or session](#deleting-a-project-or-session).                     |
| `GET /api/projects/purge-status`                       | required | Read durable project purge status, optionally scoped by `requestId` or `workspacePath`.                                                                           |
| `POST /api/maintenance/orphan-archives`                | required | Drop task-index rows whose session data the backend no longer has — see [Cleaning up orphaned index rows](#cleaning-up-orphaned-index-rows).                      |
| `POST /api/instances {workspacePath[, sessionId]}`     | required | Create a bridge for one known project — a visible terminal TUI window (session-create) or one that boots into a closed session (resume, `sessionId`) — see below. |

HTTP auth: `Authorization: Bearer <token>` or `?token=<token>`.

`/api/instances` returns a JSON array (sorted by start time):

```json
[
  {
    "id": "72341",
    "port": 8378,
    "pid": 72341,
    "startedAt": 1723800000000,
    "workspace": "/Users/me/proj",
    "origin": "editor",
    "sessions": [
      {
        "sessionId": "5f0c…",
        "title": "Fix login bug",
        "status": "running",
        "updatedAt": 1723800012000
      }
    ]
  }
]
```

- `id` is the bridge process id — stable for that editor window's lifetime,
  unique per window.
- `origin` is `"editor"` (a bridge an editor spawned over stdio) or
  `"serve"` (a headless bridge created via remote session-create — see
  below; older bridges send no field, treat as `"editor"`).
- **On refresh, call `/api/instances?probe=1`**: the hub TCP-probes each
  registered bridge's loopback port before answering. One failed probe only
  marks the instance unhealthy; it is pruned after staying unreachable ~8s
  (verified by a later probe). This keeps a busy-but-alive bridge (momentary
  event-loop stall) listed instead of evicting it and kicking attached
  clients, while a hard-killed bridge still disappears in ~2 refreshes instead
  of waiting out the 30s heartbeat TTL.
- `sessions[].sessionId` is the **ACP session id the editor uses** for that
  conversation (placeholder ids are stable across bridges — Zed stores them
  and the durable alias store records them). Attaching under it via
  `session/load` puts the remote client on the same notification stream as
  the editor tab: turns driven from either side stream live to both. A
  conversation with no editor placeholder is advertised under its backend
  id (`sess_…`), still loadable via `session/load` pass-through resume. The
  title is set exactly once by the bridge — from the first line of the first
  prompt (capped at 80 chars), the moment that prompt is sent — and never
  changes automatically afterwards; a manual rename is the only later
  modifier. Sessions born in a previous bridge lifetime get their title from
  the session store on load/resume.
- `sessions[].status` is a coarse `"running" | "idle"` indicator riding the
  heartbeat (up to ~10s stale; absent on older bridges — treat as unknown).
  For the live value poll [`/api/instances/{id}/status`](#session-running-status).
- **Duplicated sessions and the sort order**: two bridges can advertise the
  same conversation (an editor bridge and a serve bridge for one workspace,
  or two editor windows that loaded the same thread). The hub de-duplicates
  per `sessionId` before answering: the winner is the instance whose session
  `updatedAt` is newer, and on an exact tie the bridge whose `startedAt` is
  newer. `startedAt` is the bridge's own boot instant (captured at process
  start, carried identically on every heartbeat), NOT the moment the hub
  first saw the registration — a slow cold start must not make an older
  bridge rank as newer. The array itself sorts oldest-bridge-first, so
  clients that pick "the first match" keep getting the longest-lived
  instance, which is the one most likely to hold resident sessions.
- **Prompt echo**: when any client sends `session/prompt`, the bridge
  broadcasts the user's text to every OTHER attached client as a
  `user_message_chunk` (messageId prefixed `uprompt_`). Your own prompts are
  never echoed back to you — render them locally as you send them. Without
  this rule a turn driven from the other side arrives without the user
  message that started it.
- `sessions` is gated on two rules: the conversation must be **currently
  running** (a live registration in the advertising bridge — an open editor
  tab, or a remote attachment that ran a turn; a brand-new conversation
  counts from the moment its FIRST turn starts, not after it completes) and
  **accessible** (every listed id resolves and resumes through that bridge).
  Retired conversations of the project are NOT listed even though the
  backend store still has them — the store only enriches live entries with
  the stored title and a cross-bridge `updatedAt`. The auto-title is set once
  at the first prompt (first non-empty line, capped at 80 chars) and is never
  revised by later turns.
- Entries are **deduped across instances**: several bridges of the same
  project (e.g. a leaked old process plus the current one) can all hold the
  same live conversation under the same id; the hub keeps one copy per
  session — the instance whose copy has the freshest `updatedAt` (i.e. the
  bridge actually driving it). Attach to whichever instance the entry
  appears under.
- Poll every 3–5s. There is no push notification for registry changes yet.
- Fields are **additive-only** across releases — ignore fields you don't know.

Lifecycle timings: a bridge re-registers every 10s (the registration doubles as
heartbeat); an instance disappears ~30s after its heartbeats stop; the hub
exits after ~10 idle minutes with no instances and no proxies, and the next
bridge re-spawns it on demand.

## Remote session-create

A remote client can start a NEW agent session in any of the machine's known
projects — no editor required (bridge 0.17.0, ADR-0014):

```text
GET  {hub}/api/projects
   → 200 [{"workspacePath":"/Users/me/proj","sessions":294,"lastActive":1723800000000}, …]

POST {hub}/api/instances  body {"workspacePath":"/Users/me/proj"}
   → 200 {"id":"47073","reused":false}
   → 403 "unknown project"          (path not on the known-project list)
   → 502 (spawn failed / bridge died during startup / never registered;
          ~10s headless, ~20s when a terminal window is opened)
```

- `GET /api/projects` aggregates the App's tasks index: every workspace that
  ever ran a session, filtered (system temp trees, `~/.zcode` itself,
  vanished directories) and sorted by last activity. The POST validates
  against this exact list — no arbitrary paths. Note this is a convenience
  bound, not a security boundary: a token holder can already run any
  editor-bridge session in an arbitrary cwd; the trust boundary is the
  token itself.
- **`remote.projectRoots` widening** (bridge ≥0.65, browse-and-create): the
  machine's user config may list absolute directory roots
  (`"remote": {"projectRoots": ["~/Develop"]}`, `~` expanded, read live;
  env fallback `ZCODE_ACP_PROJECT_ROOTS`, a `:`-separated path-list). The
  POST then also accepts any existing subdirectory under a configured
  root, not just known projects. Unconfigured, the known list alone stays
  the whitelist. The history listing (`GET /api/projects/sessions`) answers
  for the same directories (bridge ≥0.104): the known-project list is fed by
  the ZCode session store, so a directory that only ever ran another
  engine's sessions never enters it. See [Starting a session in a new
  directory](#starting-a-session-in-a-new-directory).
- On create the hub incubates a VISIBLE interactive TUI (Martty) in the machine's
  terminal (ADR-0016, macOS): the project's owner gets a real local CLI
  window, and its bridge registers with the hub like any serve instance (it
  appears in `/api/instances` with `origin:"serve"` — allow up to ~20s for
  the GUI round-trip). Headless machines, SSH sessions, or
  `ZCODE_ACP_HUB_TERMINAL=0` fall back to the detached `zcode-acp serve`
  bridge of the original design. Connect with the normal
  `WS /acp?instance=<id>` and drive it like any instance; the new
  conversation's cwd is the project directory regardless of what
  `session/new` sends (session roots are pinned in both surfaces).
- **Which terminal opens** (nothing is auto-detected — the hub is a
  background process and macOS has no default-terminal setting):
  `ZCODE_ACP_HUB_TERMINAL_COMMAND` (a shell command; `{script}` is replaced
  by the quoted script path) wins over `ZCODE_ACP_HUB_TERMINAL_APP`, which
  is matched against built-in launch recipes: Terminal and iTerm run the
  script via `open -a` (both execute `.command`); WezTerm, kitty, and
  Alacritty are driven by their own CLI (`open -na <app> --args … -e …`);
  Ghostty opens an AppleScript tab in the project directory that types the
  script into the default shell (auto-closes when the CLI exits); Warp opens its
  `warp://action/new_tab?path=…` URI. Any other name passes through to
  `open -a` as-is. Default: Terminal.app.
- Create NEVER reuses a live serve-origin instance (ADR-0016 amendment):
  the App flow lists project history first, which incubates a headless serve
  bridge, and reuse meant the promised terminal window could never open once
  a project was browsed. Every create incubates its own window and answers
  with the NEW instance; concurrent identical creates join the same in-flight
  spawn instead of racing a duplicate. A client that wants a HEADLESS attach
  should not POST at all — attach to the instance id the history listing
  already returns.
- **Desktop Presence** (ADR-0016 amendment; app ADR-0010): while the ZCode
  ACP desktop app is present, no window opens for anyone — create AND resume,
  from the app, the phone, or the web alike — because the desktop app is the
  presenting surface. The hub sees presence three ways: a proxied ACP
  connection whose `initialize` carries `clientInfo.name:
"zcode-acp-remote-desktop"`; an HTTP call stamped `x-zcode-client:
zcode-acp-remote-desktop` (every desktop hub call is); or such a stamped
  call within the last 45s — the app polls `GET /api/instances` every 15s
  for its whole lifetime, so an idle app with no open tab (and therefore no
  proxied connection) still counts. Under presence the reuse rule flips
  back: a create or resume answers with the workspace's live serve-origin
  instance (`reused: true`, nothing spawned) — a resume with the instance
  already holding that session live, whatever its origin — and only a
  workspace without one spawns, headless. Attach and `session/new` /
  `session/load` exactly as after a headless fallback.
- **A reuse target must run the CURRENT code** (bridge ≥0.83.3): every bridge
  reports a `codeFingerprint` (with its `version`) on each registration. When
  that fingerprint differs from the dist on disk — i.e. a rebuild or release
  landed after the bridge started — the hub treats it as stale for NEW work:
  a create, a resume of an idle conversation, and the history listing all
  incubate a fresh bridge instead, and `incubateServe`'s registration poll
  refuses a stale registration so the spawn cannot be answered by the bridge
  it was meant to replace. Node loads its modules once per process, so a
  reused pre-build bridge otherwise served its OLD handlers and model list
  forever (reported 2026-11-10: a released entitlement fix appeared absent
  from every "new" session). Two invariants: a resume whose session is LIVE
  on some bridge always lands there, staleness notwithstanding (two bridges
  must never load one conversation), and a stale bridge is never killed — it
  keeps its attached clients and running turns and exits on its own idle
  window.
- Lifetime depends on the surface: a terminal-TUI instance lives while its
  window lives (the owner closing it retires the bridge — re-create on
  demand); the headless fallback exists for remote interest only and exits
  ~10 minutes after the last client detaches AND the last running turn
  finishes. Treat any vanished instance like a dead bridge.
- **A hub self-upgrade restart keeps discovery intact** (bridge ≥0.104): the
  restarting hub (`/api/upgrade`, a newer bridge's vote) hands its registry
  to its successor, which restores it — live bridges and their advertised
  sessions — before it answers the first request. An instance that survived
  the restart is listed again at once, so a reconnecting client finds it
  instead of concluding the bridge died and re-incubating. A hub that died
  WITHOUT a handoff (crash, kill) still starts empty until the bridges'
  next heartbeat (≤10s).

## Starting a session in a new directory

The known-project list only ever holds directories that already ran a
session. To start one somewhere new, browse the machine's directory tree
(bridge ≥0.65) and create in the picked directory — it must sit under a
configured `remote.projectRoots` root (see above):

```text
GET {hub}/api/fs/list?path=/Users/me          (path optional — default: home)
  → 200 {"path":"/Users/me","parent":"/Users",
         "creatable":false,
         "entries":[{"name":"Develop"},{"name":"Documents"}, …],
         "truncated":false}
  → 400 "absolute path required"   (relative path)
  → 404 "directory not found"      (missing path, or a file)

POST {hub}/api/instances  body {"workspacePath":"/Users/me/Develop/newproj"}
  → 200 {"id":"47073","reused":false}   (exactly the known-project create flow)
```

- One directory level per call; walk down via `entries[].name`, up via
  `parent` (null at `/`). `path` in the answer is the RESOLVED (realpath)
  spelling — navigate by it, not by what you sent (symlinks).
- Only subdirectories are listed (cap 2000; `truncated` flags the cut);
  hidden (`.`-prefixed) entries ARE included — filter client-side if the
  UI wants them gone.
- `creatable` tells whether a NEW session may start in the LISTED
  directory itself: a known project, or under a configured project root.
  With no roots configured everything still browses, but `creatable` is
  true only on known projects. A create that ignores it gets the normal
  403 "unknown project".
- The create itself is the ordinary session-create flow above (visible
  terminal TUI on the machine, ~20s budget). After the first ZCode session
  runs, the directory enters the tasks index and appears in
  `GET /api/projects` like any known project. A directory that only ran
  another engine's sessions stays off that list but keeps answering the
  history listing through the project-root widening.

## Resuming a closed session

Discovery lists only currently-running conversations. To find and reopen a
PREVIOUS one — including conversations no bridge currently holds — use the
per-project history listing (ADR-0015):

```text
GET {hub}/api/projects/sessions?workspacePath=/Users/me/proj
  → 200 {"workspacePath":"/Users/me/proj",
         "instance":{"id":"47073","origin":"serve"},
         "sessions":[
           {"sessionId":"sess_9f2…","title":"Fix login bug",
            "cwd":"/Users/me/proj","updatedAt":"2026-09-01T10:00:00.000Z",
            "live":false,"running":false}, …],
         "nextCursor":{"before":1723800000000,"beforeId":"sess_9f2…"}}
  → 400 "workspacePath required" / "invalid limit/before …"
  → 403 "unknown project"          (neither a known project nor an existing
                                     directory under a configured project root)
  → 502 (spawn failed / bridge unreachable / broken list)

POST {hub}/api/instances  body {"workspacePath":"/Users/me/proj",
                                "sessionId":"sess_9f2…"}
  → 200 {"id":"47080","reused":false}   (a NEW instance: the terminal window's bridge)
  → 400 "invalid sessionId — session id expected"
  → 502 (spawn failed / never registered; ~20s — a terminal window opens)
```

- The listing is the project's backend session store — closed conversations
  included, and conversations currently executing on this project's bridge
  (live, or with a turn in flight) EXCLUDED: those belong to discovery, and
  resuming one would load it onto a second bridge. The `live`/`running`
  fields stay in the row shape for compatibility but are always `false`.
  Titles are the store's authoritative ones. A conversation held by a
  DIFFERENT bridge (e.g. an open editor window) cannot be detected here —
  the two id spaces are unreconciled by design; check discovery first if in
  doubt.
- **Pagination** (projects can hold dozens of sessions): rows come
  newest-first (`updatedAt` descending). `?limit=<n>` sets the page size
  (default 20, max 200); the previous response's `nextCursor` splits into
  `?before=<ms-epoch>&beforeId=<sessionId>` for the next older page — the
  composite cursor names the exact last row, so timestamps tied across a
  page boundary are never skipped or repeated. `nextCursor: null` means
  there are no older sessions. Order is total (id tiebreak), so
  paging never repeats or skips rows.
- The first listing of a cold project incubates its serve bridge (the same
  machinery as remote session-create; budget ~12s) — later listings and the
  follow-up load reuse it.
- **Resume in the App (no local surface)**: attach DIRECTLY to the instance
  the listing already returned (`WS /acp?instance=<listing instance id>` —
  no POST; a bare POST would now pop a desktop window, see the amendment
  above), then `session/load {"sessionId":"<the listed id>"}` — history
  replays and the conversation continues with `session/prompt`, entirely in
  the client. A cold project (no listing yet) lists first — the listing IS
  the headless incubator.
- **Resume on the desktop (ADR-0017, amended by ADR-0020)**: `POST
/api/instances` with the `sessionId` too — the hub incubates a VISIBLE
  terminal TUI window that boots straight into that conversation (the same
  terminal/`ZCODE_ACP_HUB_TERMINAL` selection and headless fallback as
  session-create). The window lands on the right session AND shows the previous
  transcript: the bridge serves the boot `session/new` as a load of the target
  id, replays a chunk-formatted history tail after the response (Martty folds
  those), and incubates the window with a `DSH_TUI_AUTOPROMPT` trigger that
  Martty auto-submits at boot — dropping its welcome banner, which would
  otherwise cover the transcript until the user's first message — and the
  bridge answers with a one-line ack instead of a model turn. This happens EVEN when a serve bridge is already live
  (the listing incubated one) — the answer is always the NEW instance, the
  bridge the window runs on; attach to it and `session/load` the same id to
  follow along in the client (both surfaces then share one bridge, one
  backend process). A bogus id still opens the window: the bridge logs the
  load failure and starts a fresh session instead. The terminal tab is named
  after the conversation: the hub reads the title from the serve bridge's
  session history (best-effort, 2s budget — a miss falls back to the project
  name) and the launch script emits it as an OSC 0 title before starting the
  CLI (Martty never sets a terminal title itself, so the name sticks).
  Resuming the same session
  twice pops two windows; only identical concurrent requests share one
  incubation. Desktop Presence changes both rules — no window opens, and the
  live bridge that already holds (or can host) the session answers instead
  (see the Desktop Presence bullet under session-create).
- **`intent` (optional body field)**: `"auto"` marks the POST as a client's
  own reconnect ladder (a tab re-incubating itself after its bridge left
  discovery); `"user"` — the default when omitted, so older clients need no
  change — marks a human picking the session. An auto resume of a session the
  hub tombstoned via [Closing a session](#closing-a-session) is refused with
  `409 session closed`; a user resume always passes and clears the tombstone.
  Reconnect ladders should send `"auto"` and treat `409` as "closed
  remotely — retire the tab, do not retry".
- `sessionId` here is the backend store id (`sess_…`), which `session/load`
  accepts as-is (pass-through resume). The same conversation may also appear
  in discovery under a different (ACP) id — treat discovery as the
  live-attention surface and this listing as the browse/resume surface.

## Connecting

```text
ws(s)://<hub-host>/acp?instance=<id>&token=<token>
```

- Native clients may send `Authorization: Bearer <token>` instead of the query
  parameter; browsers cannot set WS headers, which is why `?token=` exists.
  Prefer the header when you can — it keeps the token out of URLs and logs.
- Handshake failures (bad token, unknown instance id) destroy the socket
  before open. Treat any non-open outcome as "re-discover, then retry".
- Framing: one JSON-RPC message per **text** frame. Binary frames are ignored.
- The hub sends WebSocket pings every 30s on both legs (tunnels drop idle
  links). Browser and native WS stacks answer pongs automatically — nothing to
  implement, but don't disable pongs.

## ACP session flow

1. `initialize` — `protocolVersion` MUST be the **number** `1` (a string is
   rejected). Nothing else may be sent before it.
2. Attach or create:
   - `session/load { sessionId, cwd, mcpServers }` with an id from discovery —
     replays the conversation history (text + tool summaries) as
     `session/update`s, so a freshly attached client can render the full
     story. `cwd` is required — the params parser rejects the request
     without it — and `mcpServers` (even `[]`) is sent as the ACP schemas
     expect; both of its spellings are taken (`env` / `headers` as string
     maps or as `[{name, value}]`).
   - `session/new { cwd? }` — a new session on that bridge.
   - `session/list` enumerates the bridge's known sessions.
3. Drive: `session/prompt`, `session/cancel`, `session/set_config_option`
   (model / mode / thought level), slash commands in the prompt text —
   see [PROTOCOL.md](PROTOCOL.md).

## Account quota

Two equivalent channels; prefer plain HTTP — it needs no ACP connection:

```text
GET {hub}/api/quota → 200, the JSON body documented below (Cache-Control: no-store)
```

The hub queries the usage APIs directly — quota belongs to the machine's
configured credentials, not to any bridge instance (ADR-0005) — and caches the
result ~30s server-side, so polling is cheap. A `502` means the upstream query
failed; retry later.

The ACP method is `account/usage_stats` (Proposal 0002), useful when a
conversation is already attached. Plan quota is **account-level**, so it is a
pull-only request — callable any time after `initialize`, no session required.
Fetch once after attach and on demand; quota changes are slow, there is no
push.

Both channels return the same payload, mirroring the `zcode-acp quota` CLI card's
data model — one GLM section, one Opencode Go section, one Ollama Cloud
section, and (bridge ≥0.105) one Antigravity section — so clients can
reproduce the CLI layout exactly:

```json
→ { "id": 7, "method": "account/usage_stats", "params": {} }
← { "id": 7, "result": {
      "glm": {
        "kind": "success",
        "level": "pro",
        "items": [
          { "key": "token_5h", "label": "5h", "usedPercent": 35,
            "nextResetTime": 1723812000000 },
          { "key": "mcp", "label": "MCP", "usedPercent": 10, "usedCount": 3,
            "totalCount": 30, "nextResetTime": 1723812000000,
            "detail": [{ "modelCode": "search-prime", "usage": 2 }] }
        ]
      },
      "opencode": {
        "kind": "success",
        "windows": [
          { "key": "rolling", "label": "5h", "usagePercent": 5,
            "resetsAt": 1723812000000 },
          { "key": "weekly", "label": "Week", "usagePercent": 25,
            "resetsAt": 1724071200000 }
        ]
      },
      "ollama": {
        "kind": "success",
        "windows": [
          { "key": "monthly", "label": "Month", "usagePercent": 2.6,
            "resetsAt": 1729071480308 }
        ],
        "usage": {
          "plan": "pro", "usageUsd": 1.5747, "creditUsd": 60,
          "requestCount": 246, "inputTokens": 14294081,
          "cachedInputTokens": 12922504, "outputTokens": 940919,
          "window": "30d"
        }
      },
      "antigravity": {
        "kind": "success",
        "groups": [
          {
            "name": "Gemini Models",
            "description": "Models within this group: Gemini 4 Hydrogen",
            "buckets": [
              { "id": "gemini-weekly", "window": "weekly", "label": "Week",
                "usagePercent": 13.8, "resetsAt": 1760534400000 }
            ]
          }
        ]
      }
    } }
```

- `glm` (`kind`: `success` | `auth_error` | `rate_limited` | `unavailable`):
  on success, `level` is the plan level and `items` carries one entry per
  window (`5h` / `Week` / `MCP`) with `usedPercent` (0–100) always present;
  `usedCount`/`totalCount`/`nextResetTime` (epoch ms) and the per-model
  `detail` breakdown only when the API reports them.
- `opencode` (`kind`: `success` | `not_configured` | `auth_error` |
  `unavailable`): on success, `windows` carries the rolling (`5h`) / weekly
  (`Week`) / monthly (`Month`, when exposed) windows; the dashboard's relative
  countdown is resolved to an absolute `resetsAt` (epoch ms). `not_configured`
  means the user never set OpenCode Go credentials — omit the section, like
  the CLI does.
- `ollama` (`kind`: `success` | `not_configured` | `auth_error` |
  `unavailable`): since the 2026-10 upstream API rewrite the endpoint reports
  spend only, so on success `windows` carries the derived `monthly` (`Month`)
  entry — 30d `usageUsd` ÷ the plan's monthly credit, absent when the plan's
  credit is unknown — with `resetsAt` (epoch ms, from the `/api/me` billing
  period or subscription-day anniversary) when available. The additive
  `usage` object carries the raw analytics (`plan`, `usageUsd`,
  `creditUsd?`, `requestCount`/token totals, `window: "30d"`) for clients
  that want to render spend directly; older clients ignore it.
  `not_configured` means no
  Ollama API key is set — omit the section, like the CLI does.
- `antigravity` (`kind`: `success` | `not_configured` | `unavailable`, bridge
  ≥0.105): the Antigravity engine's limits. No ACP surface exists for them
  (`agy acp` advertises no account method and no slash command), so the hub
  runs the engine CLI's own `/usage` headless (`agy -p /usage` — a local
  command under the machine's login, no model turn). On success, `groups`
  carries one entry per model group (`name`, and the upstream's
  `description` naming its models), each holding one `buckets` entry per
  limit window: `id`, the upstream's `window` word, a short `label` (`Week`),
  `usagePercent` (0–100, USED — the upstream reports what remains) and
  `resetsAt` (epoch ms) when the upstream names the reset. `not_configured`
  means the CLI is not installed — omit the section. This section keeps a
  cache of its own (30 minutes for an answer; 30 s for `unavailable` and
  `not_configured`), refreshed only on request: inside that window a read
  answers from the cache at once, and the first read after it waits for the
  CLI (about 5 s, at most 8 s) rather than showing the previous answer.
- Provider failures are per-section `kind` strings, not JSON-RPC errors —
  render the same status line the CLI would (e.g. auth expired) and retry
  later. Only transport-level failures reject the request.
- Cached ~10s server-side (same caches as the `/quota` command).

## Settings API

The machine's ZCode configuration, exposed as JSON so a native client can
render the management UI that the desktop app provides (ADR-0025). Plain HTTP,
no ACP connection needed. **User scope only** — `~/.zcode/`; project-level
(`<ws>/.zcode/`) configuration is not part of this contract yet.

Two mounts, identical routes and identical semantics:

- `{hub}/api/settings/*` — token-gated (`Authorization: Bearer …` or
  `?token=…`), the only public entry.
- `http://127.0.0.1:{bridgePort}/settings/*` — the bridge's own loopback
  server, **unauthenticated** like `/status` and `/fs`. Any local process can
  already write these files, so the HTTP route grants no new capability. The
  bind is `127.0.0.1` only.
- Per-instance proxying is available too:
  `{hub}/api/instances/{id}/settings/*` relays to that bridge's loopback
  mount (same body passthrough as session close/rename).

Every write answers with an **effect class** — read it before deciding whether
to prompt the user:

| `effect`        | Meaning                                                                 |
| --------------- | ----------------------------------------------------------------------- |
| `immediate`     | Applied to the running backend within ~1s (provider table poll, skills) |
| `needs-restart` | Read once at agent start — needs a new backend process to take effect   |

`needs-restart` applies to MCP servers, hooks, and subagent markdown. After
such a write, either prompt the user or call
`POST {hub}/api/instances/{id}/backend/restart`, which cancels in-flight turns
and respawns that bridge's backend (see below). `GET /api/settings/pending-restart`
reports whether this process has recorded any `needs-restart` write since it
started.

### Read endpoints

| Endpoint                        | Purpose                                                                          |
| ------------------------------- | -------------------------------------------------------------------------------- |
| `GET /settings/all`             | One-shot snapshot of every section (first screen)                                |
| `GET /settings/models`          | Selectable models, unioned across `config.json` + `provider_config.json`         |
| `GET /settings/skills`          | Discovered skills with their enabled state                                       |
| `GET /settings/mcp`             | Configured MCP servers (user config + enabled plugins)                           |
| `GET /settings/hooks`           | The full hooks tree, 7 event names                                               |
| `GET /settings/agents`          | Subagents with enabled state and model override                                  |
| `GET /settings/usage?range=`    | `7d` \| `30d` \| `all` per-model token usage                                     |
| `GET /settings/quota`           | Same payload as `/api/quota` (account-level, hub only)                           |
| `GET /settings/reset-cards`     | Coding-plan reset card status (`?providerId=` required)                          |
| `GET /settings/backups`         | Config backups available for restore                                             |
| `GET /settings/app-update`      | ZCode desktop app version check (`?channel=stable\|preview`)                     |
| `GET /settings/backends`        | The engine catalog, each engine with its probe verdict — see [Engines](#engines) |
| `GET /settings/backends/custom` | The custom engines as the config file holds them — see [Engines](#engines)       |

`/settings/all` degrades per section: a failure to read the local config files
is a whole-request `500` (the environment is broken), while `usage` and
`resetCards` report their own state — no database and no credentials are normal,
not errors. `resetCards` in the snapshot carries **eligibility only**
(`providers` + whether the credential store decrypts); the cards themselves need
a `providerId` and a network read, so fetch them from
`GET /settings/reset-cards?providerId=…`.

### Write endpoints

| Endpoint                                  | Effect          | Purpose                                                                              |
| ----------------------------------------- | --------------- | ------------------------------------------------------------------------------------ |
| `PUT /settings/providers/{id}`            | `immediate`     | Enable/disable, rename, edit `baseUrl` / `apiType` / `apiKey`                        |
| `POST /settings/models`                   | `immediate`     | Add a model to an existing provider                                                  |
| `POST /settings/models/test`              | —               | `{providerId, modelId}` → one minimal probe request                                  |
| `DELETE /settings/models/{pid}/{mid}`     | `immediate`     | Remove a model                                                                       |
| `POST /settings/skills/enable`            | `immediate`     | `{path, enable}`                                                                     |
| `DELETE /settings/skills/{path}`          | `immediate`     | Delete a skill directory                                                             |
| `POST /settings/skills/copy-to-user`      | `immediate`     | Copy a workspace skill to `~/.zcode/skills`                                          |
| `PUT /settings/mcp/{name}`                | `needs-restart` | Create or update an MCP server                                                       |
| `DELETE /settings/mcp/{name}`             | `needs-restart` | Remove an MCP server                                                                 |
| `POST /settings/mcp/enable`               | `needs-restart` | `{name, enable}`                                                                     |
| `PUT /settings/hooks/{event}/{index}`     | `needs-restart` | Edit one existing hook entry                                                         |
| `POST /settings/hooks/enabled`            | `needs-restart` | `{enabled}` — the whole hooks tree                                                   |
| `PUT /settings/agents/{id}`               | `needs-restart` | Create or update a subagent                                                          |
| `DELETE /settings/agents/{id}`            | `needs-restart` | Delete a subagent                                                                    |
| `POST /settings/agents/{id}/enable`       | `needs-restart` | `{enable}`                                                                           |
| `POST /settings/reset-cards/use`          | —               | Consume a reset card (see below)                                                     |
| `POST /settings/reset-cards/opportunity`  | —               | Request an opportunity (see below)                                                   |
| `POST /settings/reset-cards/history-read` | —               | Mark the reset history read                                                          |
| `POST /settings/backups/restore`          | per file        | Restore a backup                                                                     |
| `POST /settings/app-update/install`       | —               | Download and stage a new app build                                                   |
| `POST /settings/backends/refresh`         | —               | Drop the cached probe verdicts and probe each engine again — see [Engines](#engines) |
| `POST /settings/backends/custom`          | `immediate`     | Add a custom engine — `{id, label?, command, args?, env?}` — see [Engines](#engines) |
| `DELETE /settings/backends/custom/{id}`   | `immediate`     | Remove a custom engine — see [Engines](#engines)                                     |

Notes that clients must honor:

- **Methods include PUT and DELETE**, and the hub's CORS preflight allows all
  four (`GET, POST, PUT, DELETE, OPTIONS`) — a browser-based client can issue
  them without a plugin fetch shim.
- **Providers cannot be created or deleted** through this API — only enabled
  state, display name, the endpoint fields, and the models inside an existing
  provider. Adding a brand-new provider stays a desktop-app (or hand-edit)
  operation. Endpoint edits are presence-driven: send `baseUrl` (absolute
  http(s) URL), `apiType` (`anthropic-messages` | `openai-chat-completions` |
  `openai-responses`) and/or `apiKey`; `null` clears a field, an omitted key is
  left alone. The models payload never echoes a key back — each provider
  carries `hasApiKey` (presence only), because the payload crosses the hub
  WebSocket and the client only needs to know whether the field is filled.
- **`POST /settings/models/test` is a probe, not a prompt**: one request with
  `max_tokens: 1` (`max_output_tokens: 16` for `openai-responses`) spelled for
  the provider's `apiType`, 20s timeout, resolved from the personal provider
  config's own `baseUrl` + `apiKey`. The answer is always `200 {ok, result}`
  — `result.success:false` with the provider's `status` / truncated `message`
  is a normal outcome the UI renders inline, and `result.reason`
  (`no_key` | `no_base_url` | `unknown_provider`) means the probe could not
  run at all. A green probe proves the endpoint accepts the model id with
  that key; it does not prove quota, tool support or context length.
- **MCP writes are type-checked**: `type` / `url` / `command` must be strings,
  `args` an array of strings, `env` / `headers` objects of strings, `enabled` a
  boolean — anything else is a `400`. Unknown keys still pass through, but a
  malformed known field is refused rather than persisted: the agent runtime
  validates each server on its own and silently SKIPS the one that fails, so a
  bad entry would make the server you just added vanish at the next start with
  no error anywhere. `type` may be omitted — the runtime infers `stdio` from a
  `command` and `http` from a `url`, and also accepts a legacy `remote`.
- **Hooks are read-complete but write-limited**: the tree is returned in full,
  and writes may only modify an existing entry's `command` / `timeoutMs` /
  `enabled`. Adding or removing events, matchers, or hook entries is not
  supported. Unknown keys on a hook object are preserved verbatim.
- **Subagents**: `name`, `description`, `color`, `model`, `thoughtLevel`, the
  `systemPrompt` body and the advanced frontmatter the runtime reads (`tools`,
  `disallowedTools`, `skills` as string arrays; `permissionMode` from the
  runtime's enum; `maxTurns` a positive integer; `background` /
  `injectAgentsMd` booleans) are editable on custom agents. Presence decides:
  an omitted key is left alone, `null` clears it (the app's "inherit" choice;
  an empty list clears too). Built-in agents (`general-purpose`, `Explore`)
  cannot be edited or deleted — only their model override can change.
  Send `{"providerId": null, "modelId": null}` on a built-in agent to CLEAR its
  override and return it to the workspace default.
- **Reset cards are irreversible.** `POST /settings/reset-cards/use` requires
  the `nonce` returned by `GET /settings/reset-cards`, is restricted to
  `account:*` providers (`403` otherwise), and carries an idempotency key so a
  retry cannot burn two cards. `credentials_unavailable` means the machine's
  encrypted credential store could not be decrypted.
- Every write is a locked read-modify-write of the real file: unknown keys are
  preserved, a backup is taken first, and a write that fails self-validation
  never lands. Concurrent writers are serialized by ZCode's own cross-process
  lock, so the last write wins and no change is silently dropped.

### Engines

A hub machine can serve more than the ZCode engine (0.104.0): the built-in
`antigravity` (Google Antigravity over `agy acp`), the built-in `dsh` (DeepSeek
Harness over `dsh --profile acp`, 0.107.0), the built-in `pi` (the pi coding
agent, through the Engine Adapter bundled with this package), and any standard
ACP v1 stdio agent registered as a `custom:<id>` engine.
`GET /settings/backends` is the catalog — every engine the hub can route to,
each with its probe verdict (`capabilities` abbreviated here):

```json
{
  "ok": true,
  "engines": [
    {
      "kind": "antigravity",
      "label": "Antigravity",
      "builtin": true,
      "probe": { "status": "ready", "version": "1.5.21", "checkedAt": 1762300000000 },
      "capabilities": { "protocolVersion": 1, "loadSession": true, "session": { "list": true } }
    }
  ],
  "rejected": []
}
```

- **The catalog is the list — a client carries no engine list of its own.**
  Offer every engine whose `probe.status` is `ready` or `warning`, named by
  its `label`. Which engines exist is the hub machine's configuration, and a
  client that hard-codes the engines it knows turns each new engine into a
  client release. An older hub answers `404`: read that as "the ZCode engine
  only" and hide the engine UI.
- `kind` names an engine on a routing request: `backendKind` on
  `POST /api/instances` and on each row of `GET /api/instances` (absent on an
  older hub — the ZCode engine), and `?backendKind=` on
  `GET /api/projects/sessions`. Absent means `zcode`, which is what every
  client written before engines existed asks for; a kind the catalog does not
  hold is refused with `400`.
- `probe.status`: `ready` — the agent answered a throwaway `initialize`;
  `warning` — it asked for something the user must arrange first (a sign-in;
  `message` says what); `error` — not installed or failed to start, with the
  agent's own diagnostic in `message`. The first read starts each engine's
  agent once, and the verdicts stand until `POST /settings/backends/refresh`.
  The ZCode engine has no upstream agent and always reads `ready`.
- `capabilities` is the upstream agent's own declaration, for its bridge to
  translate — gate session actions on the bridge's `initialize` answer
  instead. `rejected` lists the `backends.custom[]` entries the config loader
  refused, each with its reason.
- A custom engine is `{id, label?, command, args?, env?}`: `id` matches
  `^[a-z0-9][a-z0-9_-]{0,31}$` and is neither built-in name, and `command` is
  an executable handed straight to spawn — nothing in it is expanded. The
  registry reads the config live, so a created engine is routable at once; a
  duplicate id is refused, and deleting an unknown one answers `404`.
- `pi` needs no registration, only the agent: its probe answers `error` with
  an install hint when `pi` is not on `PATH`, and `warning` when it has no
  model configured (sign in with `pi auth login` or set a provider API key).
  The bridge signs in nowhere on the engine's behalf and reads no credential
  of its own. What pi does not have is hidden by the Capability Contract:
  no sandbox, subagents, background tasks or quota card, and no MCP server
  added to or removed from a running session.
- `dsh` needs no registration either, only the agent; not installed, its
  probe answers `error` with the install hint. Install it with
  `npm i -g @deepseek-ai/dsh`. The agent requires Node >= 24.9 — on a machine
  whose `node` is older, `backends.dsh` names a launcher that runs it under a
  newer one (the same override `backends.antigravity` takes). What the
  Capability Contract hides on it: dsh declares no `loadSession`, so the
  bridge attaches through `session/resume` and a reopened conversation shows
  only what arrives after the attach (the model keeps its own context); and
  it has no streaming (whole messages), slash commands, modes, fork, rename or
  delete.
- Every engine but the ZCode one is served by a relay bridge that speaks
  both protocol faces: the face is fixed by the connection's `initialize`,
  so the same conversation is reachable from a product client (V2) and from
  an editor (V1).

### Restarting the backend

```text
POST {hub}/api/instances/{id}/backend/restart → 200 { "ok": true, "cancelledTurns": 2 }
```

Cancels that bridge's in-flight turns, kills its `zcode app-server` child, and
lets the next prompt respawn it — the same path the sandbox arm-flip uses.
`cancelledTurns` is how many conversations were interrupted; surface it before
the user commits to the action. The response also carries `closed`: `false`
means the old child refused to die, the pending flag stays armed (the writes
were NOT applied), and the restart is worth retrying.

`GET /api/instances/{id}/settings/pending-restart` reports whether that bridge
process has recorded any `needs-restart` write since it last restarted its
backend, so a client can ask "is a restart needed?" on a fresh screen instead of
tracking it itself. The flag is cleared by a successful backend restart.

Use the **per-instance** spelling, not the hub-local
`GET /api/settings/pending-restart`: the counter lives in the bridge that served
the write, and the hub has no backend of its own to restart, so its copy can
never be cleared. The hub-local route therefore answers `409` with a pointer to
the per-instance spelling rather than a `pendingRestart` boolean — reporting
`true` would strand a client on "restart needed" with no request able to clear
it, and reporting `false` would be a claim it cannot verify.

### Reset cards (coding-plan quota)

Three calls, in this order:

```text
GET  /settings/reset-cards?providerId=account:bigmodel-individual-coding-plan
POST /settings/reset-cards/use            { providerId, resetType, nonce, idempotencyKey }
POST /settings/reset-cards/history-read   { providerId }
```

```json
→ { "ok": true, "resetCards": {
      "availableFiveHour": [{ "expireAt": 1790000000000 }],
      "availableWeek": [],
      "latestFiveHour": { "usedAt": 1789000000000 },
      "latestWeek": null,
      "hasUnreadHistory": true,
      "nonce": "3f6c…" } }
```

- `resetType` is `FIVE_HOUR` or `WEEK`.
- The `nonce` is issued per status read. Sending one that was never issued (or
  that a newer status read replaced) answers `409` — refresh the status and
  retry. This is what stops a screen the user left open an hour ago from
  spending a card they have since seen change.
- The nonce is burned only **after** the spend settles, never before it. A spend
  that reached the server and failed on the way back (timeout, dropped
  response, upstream error) leaves the nonce valid, so the retry is judged by
  the backend and its idempotency key — not rejected out of hand with a `409`
  the user cannot act on.
- A spend already in flight for the same provider is refused with `409` ("a
  reset for this provider is already in progress"). The deferred burn is safe
  for a RETRY of the same gesture — same key, so the backend answers with the
  outcome it already recorded — but a second INDEPENDENT gesture (a double tap,
  another client that read the same status) brings its own key, and nothing
  upstream could stop it burning a second card. Serialize the UI on the busy
  state the client already tracks.
- The `idempotencyKey` is what makes a retry safe: the same key always answers
  the same outcome, so a dropped response cannot burn a second card. Generate
  it once per user gesture and reuse it on retry — a FRESH key per attempt is
  exactly what defeats it.
- Status codes carry the retry advice. A `409` is a nonce problem (refresh). A
  `502`/`504` means the reset API was unreachable or failed — the card may have
  been spent, so retry with the same key rather than assuming the write failed.
  A `400` is a request the server rejected outright.
- A denial is `{ok: true, granted: false, nextTryAt: <ms>}` — a countdown to
  render, not an error.
- `credentials_unavailable` means the machine's encrypted credential store
  could not be decrypted (missing file, wrong `ZCODE_CREDENTIAL_SECRET`, or a
  different machine's store).
- A missing sign-in answers `400` with a message to show as is: "not signed in
  to ZCode on this machine — … sign in again, then reopen this page" when the
  store holds no ZCode login, or the same naming the plan's family when that
  plan's sign-in is absent. A headless bridge cannot sign in; the user does it
  in the ZCode app and the next read works. `/settings/all` keeps `reason` a
  code for these (`coding_plan_zcode_jwt_required`,
  `coding_plan_maas_jwt_required`) and leaves `credentials: true` — the store
  itself is readable.
- Known limit: a **team** plan needs organization/project scope headers whose
  ids are not in the credential store a headless process can read, so team-plan
  resets answer a backend error. Personal plans work.

### Usage payload

```json
{
  "available": true,
  "range": "7d",
  "summary": { "totalTokens": 1587917357, "requestCount": 20630, "models": 7 },
  "models": [
    {
      "modelId": "GLM-5.3",
      "totalTokens": 1587917357,
      "inputTokens": 0,
      "outputTokens": 0,
      "reasoningTokens": 0,
      "cacheReadTokens": 0,
      "requestCount": 11419,
      "share": 0.53
    }
  ],
  "daily": [{ "date": "2026-09-22", "models": [{ "modelId": "GLM-5.3", "totalTokens": 100 }] }]
}
```

`available: false` with zero values means the local agent database does not
exist on this machine (never ran an agent) — render an empty state, not an
error. Tool statistics and the activity heatmap are not in the first version.

### Updating the ZCode desktop app

The bridge checks the official release feed and stages the verified download, so
a client can offer "update available" without the user opening the app.

```text
GET  /settings/app-update?channel=stable
POST /settings/app-update/install  { version, url, channel? }
```

```json
→ { "ok": true, "appUpdate": {
      "updateAvailable": true,
      "currentVersion": "3.14.1",
      "latestVersion": "3.14.3",
      "channel": "preview",
      "platform": "darwin-aarch64",
      "appPath": "/Applications/ZCode.app",
      "releaseName": "Release v3.14.3",
      "releaseNotes": "## 新功能\n…",
      "files": [{ "url": "https://cdn-zcode.z.ai/…/ZCode-3.14.3-mac-arm64.zip", "sha512": "…" }],
      "install": { "stage": "idle", "version": null, "receivedBytes": 0, "totalBytes": null } } }
```

- `channel` is `stable` (default) or `preview`. The preview channel is the app's
  own opt-in setting; do not switch a user into it silently.
- `updateAvailable: false` with `currentVersion: null` means **no ZCode app is
  installed on this machine** — hide the row, do not show an error.
- Pass `version` and `url` from the same `GET` response you just read. The bridge
  then **re-reads the manifest itself** and refuses (`409`) unless that exact URL
  is a current manifest entry with a checksum, and `version` is what the channel
  is actually serving — so a client cannot ask for an old build (a silent
  downgrade) or skip verification. A `sha512` in the request body is ignored for
  the same reason: the manifest's checksum is the one that counts.
- Only `https://cdn-zcode.z.ai/…` URLs are accepted (`400` otherwise).
- The install answers `202 Accepted` immediately and runs in the background;
  poll `GET /settings/app-update` (its `install` field) for progress. A second
  install while one is running answers `409`.

`install.stage` is the outcome, and clients must render each one differently:

| `stage`              | Meaning and what to show                                                      |
| -------------------- | ----------------------------------------------------------------------------- |
| `downloading`        | `receivedBytes` / `totalBytes` progress                                       |
| `installing`         | Verified, swapping the bundle                                                 |
| `done`               | Installed. `restartRequired: true` — ask the user to quit and reopen the app  |
| `needs-user-install` | `artifactPath` holds the verified bundle; the install location needs the user |
| `failed`             | `error` carries the reason                                                    |

**`needs-user-install` is an outcome, not a failure.** The bridge probes whether
the install location is writable and swaps the bundle only when it is. When it
is not, the download and checksum still ran, so the verified bundle is left at
`artifactPath` and the user finishes the job: show the path (or reveal it in
Finder), and they drag `ZCode.app` over the old one — macOS raises a one-shot
confirmation for that replacement. Reporting `done` here would be a lie the user
discovers on relaunch.

An app installed in a writable location is replaced directly and answers `done`.
The old bundle is only deleted after the new one is in place, so a failed install
leaves the previous version intact.

## Session running status

Two layers (ADR-0005), both plain HTTP — no ACP connection needed:

- **Heartbeat**: every `sessions[]` entry in `/api/instances` carries
  `status: "running" | "idle"`. Free with the list you already poll, but up
  to ~10s stale (the bridge re-registers every 10s).
- **Real-time**: `GET {hub}/api/instances/{id}/status` proxies the bridge's
  in-memory view — assembled without any backend RPC, safe to poll
  aggressively (1–2s) for a task board or detail view:

```json
{
  "sessions": [
    {
      "sessionId": "5f0c…",
      "title": "Fix login bug",
      "status": "running",
      "updatedAt": 1723800012000
    }
  ]
}
```

- Membership matches discovery: live, accessible sessions only (`hasActivity`
  and a backend mapping). An empty `sessions` array means the bridge holds no
  live conversation.
- A cancelled turn still counts as `running` until its loop unwinds — the
  conversation is busy; treat `idle` as the only "finished" signal.
- `status` is the real-time field. `title` and `updatedAt` come from the
  bridge's in-memory summary, so the heartbeat's store-enriched values in
  `/api/instances` may be fresher for cross-bridge conversations.
- Errors: `401` bad token, `404` unknown instance, `502` bridge unreachable.
  `HEAD` is supported.

## Closing a session

```text
POST {hub}/api/instances/{id}/sessions/{sessionId}/close   → 200 { "ok": true, "sessionIds": ["…"] }
```

Retires a conversation from remote discovery. This addresses a protocol gap:
ACP has no editor→agent "tab closed" notification, so a conversation retired
on the editor side stays in this bridge's in-memory summary — and therefore
in your list — until the bridge restarts. Closing clears the summary.

**Closing is not deletion.** The backend session store, the editor's own
conversation storage, and the App's tasks-index are untouched; only remote
visibility changes. Two guards shape the semantics (ADR-0006):

- A session with a **running turn is refused** (`409`) — cancel the turn
  first.
- **Self-healing**: if the editor side actually still has the conversation
  open, its next activity there (any prompt, any load with history)
  re-marks it active and it REAPPEARS in discovery within one heartbeat.
  So a wrongly closed conversation recovers on its own, while an
  editor-side-retired one stays gone. A bridge restart auto-resume alone
  does NOT resurrect a closed session — real use does.

Errors: `401` bad token, `404` unknown session (or instance), `409` running,
`502` bridge unreachable. Takes effect immediately in
`/api/instances/{id}/status` — and, on a 200, the hub also drops the sid from
its cached `/api/instances` entry at once, so the listing stops offering it
before the bridge's next heartbeat.

**The hub keeps a close tombstone (24h).** A proxied close that answered 200
records the sid hub-side, and `POST /api/instances` refuses an **auto**
resume of it with `409 session closed` (the `intent` field under
[Creating / resuming a session](#creating--resuming-a-session)) — a client's
reconnect ladder must not resurrect a session the user closed from another
surface. The stone covers EVERY id spelling of the conversation: the close
answer reports the bridge-resolved set (the requested sid plus the backend
`sess_…` id and local aliases), so the `409` holds whichever spelling an
auto ladder quotes. A user-intent resume always passes and clears the whole
group; so does a bridge re-advertising any spelling one heartbeat TTL after
the close (real use again, the same self-heal contract as above).

**`session/load` carries the same intent** (`_meta.zcode.intent`, same
spelling and default): an `"auto"` load — a client reconnect ladder
replaying its own tab after it missed the close — of a conversation the
BRIDGE retired still replays the history asked for, but does NOT re-arm
discovery (no re-advertise, so the hub tombstone above stays armed), and the
result carries `_meta.zcode.sessionClosed: true`: retire the tab locally and
do not retry. Omitted (or `"user"`) keeps the manual-reopen behavior — a
human picking the session on a live bridge re-arms discovery as before.
"Retired" is checked BOTH in the bridge's memory AND in its durable close
record (`~/.zcode/v2/acp-closed-sessions.json`, every id spelling): a
serve-origin bridge exits on its last close, and the hub-incubated successor
process has no memory of the retirement — without the durable lookup the
ladder's auto load resurrected the conversation on the fresh bridge
(observed 2026-10-28). Genuine use (a prompt, a user-intent load) clears the
record, so a deliberate reopen survives later respawns; entries expire after
30 days.

Cross-instance note: if the same conversation is also registered by another
bridge of the project, the hub's dedupe re-attaches it under that instance —
close it there too.

### Serve-origin instances: closing ends the CLI

Everything above describes **editor-origin** bridges (retire-only). For
`origin: "serve"` instances — the ones the hub incubated for remote
session-create/resume — closing the LAST advertised conversation also
TERMINATES the CLI that hosts it:

- A **terminal TUI** bridge is taken down with one group signal to its whole
  process tree (cli → martty → bridge); martty restores the TTY and exits
  cleanly, and each terminal's own close-on-exit preference then takes the
  window (default: closes in Terminal, iTerm2, Ghostty, Warp).
- A **headless serve** bridge exits immediately (its idle timeout pulled
  forward to zero).

The instance disappears from `/api/instances` as soon as the exiting bridge
unregisters (the orderly shutdown path; the heartbeat TTL stays the fallback
for a bridge that died without one). The
conversation itself is still resumable later via
`POST /api/instances` / `GET /api/projects/sessions` — closing ends the
process, not the history. If other advertised conversations (or remote-created
empty sessions) remain on the instance, it stays up.

**`POST /api/instances/{id}/shutdown`** (the older "close the instance"
gesture) retires first too: before the kill, every conversation the instance
advertises goes through the same close semantics with `force` (an in-flight
turn is cancelled, not a refusal), so an auto reconnect ladder meets the same
`409 session closed` on every id spelling and resurrects nothing. A
user-intent resume always reopens the conversations afterwards.

## Renaming a session

```text
POST {hub}/api/instances/{id}/sessions/{sessionId}/rename
     body: { "title": "new name" }                        → 200 { "ok": true, "title": "…" }
```

The session title is set **once**, automatically: the first prompt seeds a
provisional title (first non-empty line, capped at 80 chars) and the backend's
first LLM-generated title may replace it — after that the title is frozen for
every automatic path. Only a manual rename may change it afterwards: this
endpoint, the `/rename <title>` slash command (editors and the CLI TUI), or a
rename made in the ZCode desktop app.

The bridge applies the rename everywhere (via the shared `renameSessionCore`):
its in-memory title pin for the FULL alias group (no later automatic write can
touch it), the backend's own store through the v4 `renameSession` command
(`titleSource=custom`, sticky — the backend never auto-generates over it, and
the desktop app's conversation view follows the same event), the discovery
summary (live within one heartbeat), the ZCode App's tasks-index
(`title_overridden=1`, same marker the App's own rename sets), and a
`session_info_update` broadcast to every attached client — the editor tab
updates live. The title is normalized like the auto-title: flattened to one
line, trimmed, capped at 80 chars; an all-whitespace title is rejected with
`400`.

Errors: `400` missing/empty title or oversized body (>4 KB), `401` bad token,
`404` unknown session (or instance), `502` bridge unreachable. Renaming during
a running turn is allowed — titles are no longer turn-coupled.

## Editing or regenerating a message (rewind)

Edit-and-resend of the latest user message and regenerate of the latest turn
ride two ACP extension methods (NOT hub routes — they go over the client's own
ACP connection, like `session/prompt`):

```json
{ "method": "session/edit_user_message",
  "params": { "sessionId": "…", "messageId": "<_meta.zcode.mid>", "newText": "…" } }
{ "method": "session/retry_turn",
  "params": { "sessionId": "…", "messageId": "<_meta.zcode.mid, optional>" } }
```

Gate on the `initialize` capability `agentCapabilities._meta.zcode.rewind ===
true` (absent on older bridges/backends — hide the actions and degrade to
quote-to-composer). Addressing uses the `_meta.zcode.mid` every replayed
message update carries (see `docs/PROTOCOL.md` §Extension Methods).

Client recipe on the ack (`{ok, rewoundMessageId}`): the rewound tail is
already committed — refetch history (`session/load`); the replacement turn
streams to every attached client as `agent_message_chunk` while the session
reports busy via `$/zcode/turnState`. A second attached client's cached tail
is stale until its next replay (v1: single user; the edit happens on the
viewed client). Only the LATEST user message can be edited and the latest
assistant reply regenerated — anything else answers `-32602` without a
backend round trip.

## Deleting a project or session

```text
POST {hub}/api/projects/delete
     body: { "workspacePath": "/Users/me/proj" }          → 200 { "ok": true, "deletedTasks": 12 }

POST {hub}/api/instances/{id}/sessions/{sessionId}/delete → 200 { "ok": true, "deleted": true }
```

Both are **soft deletes** (tombstones), matching the ZCode App's own delete
semantics: the tasks-index rows get `deleted=1`, every listing hides them, and
the backend's session store keeps the conversation bytes — nothing is purged,
and a delete is reversible by clearing the flag (no undelete API yet).

What hides, from where:

- **Project delete** flips every tasks row of the workspace. The project
  vanishes from `GET /api/projects`, `POST /api/instances` then refuses it
  (`403 unknown project`), and all its sessions disappear from every listing.
- **Session delete** tombstones one row (creating a minimal one for sessions
  that predate tasks-index sync). The session disappears from
  `GET /api/projects/sessions`, from ACP `session/list`, and from the CLI
  `/resume` picker. The desktop App's sidebar reads the same index — deleted
  items hide there too (machine-wide consistency).
- Sessions **archived** in the desktop App (`archived=1`) are hidden from the
  same listings — the remote default list mirrors the App's default list.

Deletes are also **self-healing** — a hide, not a ban: opening the project
anywhere (the CLI/editor `/resume` picker itself, or a new tab in it) revives
a FULLY deleted project's conversations in the same listing, and a tombstoned
session that is used again (loaded with history, resumed, or prompted through
any CLI/editor tab) has its tombstone cancelled. Individually deleted sessions
of a project that still
has visible conversations stay deleted, and desktop-archived rows are never
revived (archive is the App's own marker). Resuming a tombstoned session id
via `POST /api/instances` still answers `404 session deleted` — a stale
client cannot resurrect anything; only real bridge-side usage does. Deleting
does not stop anything else either: live or running conversations are refused
with `409` (stop or close them first).

Errors: `400` missing `workspacePath` or malformed session id, `401` bad
token, `404` unknown instance / deleted-on-resume, `409` session is live on
this bridge, `502` bridge unreachable, `503` tasks index unavailable
(session delete only — never a silent success). Project delete is idempotent:
an unknown or already-deleted project answers `200` with `deletedTasks: 0`.

### Opt-in physical purge (`{"purge": true}`)

Both delete endpoints accept a `{"purge": true}` body to **physically destroy
the conversation bytes** through the upstream 3.18+ v4 deletion face
(`storage/sessionData/deletionPreview` → `deletionExecute`, with its own
busy/in-use guards and revision check). This is destructive and irreversible,
so it needs BOTH the per-request flag and a machine-level arming switch:

```json
// ~/.config/zcode-acp/config.json
{ "delete": { "purge": true } }
```

The config is read live. Set `delete.purge: false` to disarm purge even if
the process started with the environment override enabled. When the setting
is absent, `ZCODE_ACP_DELETE_PURGE=1` or `true` arms purge. An unarmed machine answers
purge requests with `403` before writing a tombstone or calling upstream
deletion. This switch only controls physical purge. The usual authentication
and permissions still apply to other routes.

```text
POST {hub}/api/instances/{id}/sessions/{sid}/delete
     body: { "purge": true }   → 200 { "ok": true, "deleted": true, "purged": true }

POST {hub}/api/projects/delete
     body: { "workspacePath": "...", "purge": true }
                               → 200 { "ok": true, "deletedTasks": 12,
                                        "requestId": "...", "purged": ["sess_a"],
                                        "queued": 1, "queuedIds": ["sess_b"],
                                        "skipped": [{ "id": "sess_b", "reason": "queued for background purge" }] }
```

For a single-session delete, the bridge answers with plain-text `409` if it
already holds the session live. Otherwise, it writes the tombstone before the
upstream call. Before executing, it checks every preview-owned ID, including
children, against the hub's current heartbeat data. This includes live IDs
that do not appear in `/api/instances`. The precheck does not reserve an idle
session. Upstream still checks runtime presence and revision before admitting
the deletion. A live ID or an upstream refusal such as `in-use` returns
`409 { ok: false, deleted: true, purged: false, reason }`. A `not-found` result
retires the tombstone and returns `200 { purged: false, reason: "not-found" }`.
If the hub's live check is unavailable, the tombstone stands and the bridge
returns `200 { purged: false, reason: "hub liveness unavailable" }` without
executing the purge.
Other degraded outcomes can also return `200` with `purged: false` and a reason.

Project purge records a durable request and marks accepted rows `deleted=1,
archived=1`. A current ZCode bridge can finish the work after the hub or bridge
restarts. The `200` response reports a snapshot of the request. Each queued ID
also appears in `skipped` alongside rejected and blocked IDs for older clients.
`purged` reports confirmed byte deletion, including `cleanup_pending` entries.
For those entries the bridge retries index cleanup without another deletion
call. `deletedTasks` counts index changes. `queuedIds` can include IDs whose
outcome the hub could not verify before replying. Poll `requestId` for the
durable outcome. Cleanup matches the captured index row so replacement rows
and their archive flags survive.

- Supply an optional non-empty `ids` array with `purge: true` to select only
  those sessions. IDs must match `/^[\w.:-]+$/` and cannot be `.` or `..`.
  Invalid requests return `400`.
  The hub deduplicates IDs in order and verifies ownership for the first 200
  distinct entries. An ineligible ID takes a slot in that prefix. Indexed
  sessions outside the captured selection block execution if they appear in a
  deletion preview. The first admission can include an unindexed descendant
  whose creation time shows that it already belonged to the tree at enqueue.
  Receipt continuation and replay require the persisted owned-ID set.
  Continuation needs a confirmed receipt, and replay needs the original
  revision. Reissuing the request for an unsettled root keeps its captured
  selection and timestamp cutoff. Additional IDs can get their own intents.
  An empty workspace or a selection with no eligible
  IDs returns `200` with a `requestId` and zero queued or deleted tasks.
- One request queues up to 200 IDs. IDs beyond the cap appear in `overflowIds`
  and `skipped`. A whole-workspace purge sets `deleted=1` on overflow rows if
  their captured index records still match and leaves `archived` as is.
  Explicit overflow IDs receive no
  ownership checks or writes. Overflow rows have no durable intent, so their
  inline soft-delete is their only projection attempt.
- If storage is unavailable before enqueue commits, the request returns
  `503` with `Retry-After: 1` and `{ ok: false, retryable: true, error }`. A
  subsequent workspace-wide request takes a fresh snapshot. If enqueue succeeds
  and applying the index changes fails, the hub returns `200` with the queued
  IDs, the actual `deletedTasks` count and a `warning`. The bridge can finish
  projecting queued IDs during drain. Poll the original `requestId` after a `200`.
- Reopening a workspace leaves queued purges in place. Later sessions stay
  outside the recorded selection. The bridge checks the preview's owned sessions
  against one cutoff per intent. The cutoff is the later of enqueue time and
  the root's captured index update, plus 60 seconds. An owned session with
  a backend or tasks-index update time strictly after that cutoff blocks the
  purge. A backend-reported creation time after enqueue blocks it independently
  of the grace window. The index creation time helps identify the captured row.
  A continuation that finishes within the grace window can still be
  purged once the session is idle. `blocked` leaves the bytes in place and
  does not undo a projected `deleted=1, archived=1` tombstone. It does not
  imply that a missing or replaced index row was hidden. An attribution
  conflict during initial projection is classified as `terminal`.
- Disarming or reaching the enqueue time limit can make a never-admitted
  tombstone revivable again. An execute that upstream refused before
  admission counts as never admitted. The bridge clears only the retirement
  flag it can attribute to that request and only while the index incarnation
  still matches. It leaves `deleted=1` in place for normal workspace activity
  to revive. A row already archived before the request, replaced since, or
  owned by a newer intent is not restored; repeating the same request does not
  change that. This does not undo `blocked` on subsequent session activity.

#### Project purge status

`GET /api/projects/purge-status` requires authentication. All filters are
optional. `workspacePath` scopes entries to one project, and `requestId` always
includes every retained entry mapped to that request, including settled and
archived entries. Both filters apply when supplied together. Without a request
ID, the default includes unarchived active, `blocked` and `gave_up` entries,
and direct-purge recovery records that have not completed or reached
`terminal`. The direct-purge records are stored as archived. Add
`includeSettled=1` to include completed, terminal and other archived entries.

Settled entries without a receipt or barrier can be pruned after 14 days or
when they fall outside the 1,000 most recently settled entries eligible for
pruning. An empty result can also mean an
unknown request or a request with zero eligible IDs. If the status store is
unavailable, retry this GET after its `503` with `Retry-After: 1` and
`{ retryable: true, error }`.

Each entry in `{ entries: [...] }` includes its `intentId`, `requestIds`,
`sessionId`, `workspacePath`, `state`, last disposition and error, cleanup
warning, attempt counts, and timestamps. An unresolved `gave_up` entry shows
`hasActiveBarrier: true`. Do not automatically issue another destructive
attempt. An explicit purge for a locked ID in the same workspace re-arms that
entry, even if the ID belongs to a child rather than the root: it returns to
`reconciling` with a fresh attempt budget and time limit, behind the same
barrier, and recovery then follows the rules below. The request itself sends
nothing. If purge is armed, the Hub can start a bridge for that recovery. The
project route links the request ID to the re-armed intent when its root is
requested and still eligible.
`completed` requires deletion evidence covering every admitted ID and naming
none outside the set. A root's completed preview alone may not cover it.
Completion and absence evidence are not interchangeable. A completed root
and an empty-tree child do not settle either outcome.
If the original RPC can no longer take effect and the backend independently
reports an empty deletion tree for every locked ID, the entry instead becomes
`terminal` with `lastDisposition: "backend_absent"`. This releases the
barrier without reporting the session as purged or cleaning up local index,
archive, or files. Partial evidence keeps the barrier. Once it is released,
a later eligible delete can create a fresh intent. Poll with the original
project `requestId` or `includeSettled=1` to see this result. The default
listing omits the terminal entry, which is not evidence that a purge succeeded.

An HTTP or RPC wait expiring is not proof that upstream stopped. The bridge
keeps listening for a definite reply and does not issue a concurrent execute.
Once the original execution can no longer take effect, recovery can replay an
unconfirmed attempt at most once with the same operation ID, revision and
owned set. Resuming a confirmed incomplete receipt is a separate continuation
with a fresh preview of the same held set. Both require purge to remain armed.
An execute that upstream refuses before admission — a first attempt or the
replay — returns the entry to the queue and releases the barrier. A preview
that is merely `in-use` or `running` waits and charges no recovery round.
Disarming does not cancel an execute already sent, and read-only recovery can
still settle on an existing bridge. Past the intent time
limit, unresolved executions or receipts permit only read-only recovery, and
confirmed deletions with unfinished local cleanup can settle with a warning.
The Hub does not continuously start bridges for exhausted barriers and does
not start purge-only bridges while purge is disarmed. A launcher PID is not
the PID of the deletion handler. Without a confirmed reply or an identified
backend, another execute or empty-tree release needs separate evidence that
the previous execute cannot still run, such as a changed boot identity on
the same machine. Old records did not capture that identity. A wall-clock
comparison or loss of their recorded bridge PID does not establish that the
backend or its watchdog exited. Complete deletion evidence can still settle
the held set without another execute.

An armed direct purge can continue an older incomplete receipt when the
preview and index agree on ownership and no overlapping intent holds the
IDs. For a historical receipt, only the requested root is eligible for
local cleanup. Incomplete-receipt children are still locked and attributed,
but their current index rows and archive flags are not removed. A purge of
an already-held ID can write its tombstone before returning
`409 { purged: false, reason: "owned_set_busy" }`. Poll status for that
entry's outcome instead of repeatedly requesting deletion.
Recovery of an already-admitted direct purge uses that admission's
original index proof, never a new snapshot of replacement rows. A fresh
queued project purge does not adopt someone else's receipt. Duplicate index
spellings for the same workspace or missing timestamps
do not on their own prevent end-to-end deletion. Dirty index rows remain
tombstoned instead of being physically cleaned up without an incarnation
proof. Duplicates across different workspaces still block the direct path.

### Tombstone retirement (sessions whose bytes are gone)

A session physically deleted from the desktop App (3.18+ v4 face), or
soft-deleted upstream (`time_deleted` — upstream resume refuses those with
`Session not found`), can no longer be resumed through any bridge path. Its
tombstone therefore **retires** instead of reviving: the row keeps `deleted=1`
and gains `archived=1`, hidden from every listing forever. Retirement happens
lazily — the first resume attempt that fails as gone — and proactively, before
any project-wide mass revival (`session/list`'s batch id query is the liveness
oracle; on backends without it, per-id `session/lifecycle/getState`). A probe
failure never retires anything: no verdict means the old blind-revival
behavior. Bridge-tombstoned sessions (deleted through THIS API, no upstream
`time_deleted`) keep the full self-heal contract above.

### Cleaning up orphaned index rows

The desktop App's archive management can only permanently delete a session the
CLI store still holds: its preview walks the store's own `session` table and
answers `not-found` when the row is absent, and upstream has no "the bytes are
already gone, drop the index row" path. A store that was rebuilt or migrated
therefore strands task-index rows that can never be removed from the App —
they sit in the archive page reporting "Original session data was not found"
forever.

This route is that missing path:

```text
POST {hub}/api/maintenance/orphan-archives
     body: { "dryRun": true }    → 200 { "ok": true, "dryRun": true,
                                          "checked": 279, "removed": 277,
                                          "kept": [{ "id": "sess_a", "reason": "running" }],
                                          "skipped": [] }
     body: {}                     → same shape, rows actually removed
     body: { "includeLive": true } → also considers visible (unarchived) rows
```

Semantics:

- Candidates default to `archived=1 AND deleted=0` rows — exactly the ones the
  App's archive page offers for deletion and the ones that can get stuck.
  `includeLive` widens the sweep to visible rows as well (opt-in). Rows
  younger than a day are never candidates: a session created but not yet
  prompted has no store row yet (the CLI writes it at the first input) and
  would preview exactly like a lost one.
- One request covers every candidate of the scope. The decision is not made by
  the hub: the candidates are relayed to ONE ZCode serve bridge (the CLI
  session store is machine-wide), which asks the backend's own v4 deletion
  preview. `blockedReason: "not-found"` (no session data) and `completed` (a
  deletion already finished) are **dead**; every other answer — including
  `running`, `in-use` and any preview failure — is **alive** and keeps its
  row. A session the store still lists is alive without a preview.
- Only the INDEX row is removed; no bytes are touched. This is therefore not
  gated on `delete.purge`.
- With no fresh serve bridge the hub incubates one, for the first candidate
  workspace that still exists; with none at all every row is `skipped`
  (`no serve bridge`) — never an invented verdict.
- Every row the bridge did not answer for is `skipped`, so a dropped candidate
  is never silently deleted.

## Hub self-upgrade

```text
POST {hub}/api/upgrade   → 200 { "ok": true, "restarting": false, "reason": "up-to-date",
                                    "runningVersion": "0.11.6", "diskVersion": "0.11.6" }
```

Lets a remote client pick up a hub that was rebuilt on the machine (e.g. code
edited and `pnpm build` run through a remote agent session). A local rebuild
needs no manual call — `pnpm build`'s last step runs `hub-upgrade-notify`,
which builds the executable of the new dist and then POSTs here with the
configured token (the npm `postinstall` does the same for package consumers),
so a rebuilt dist is picked up automatically.
The client only **triggers** the check — the restart decision is entirely the
hub's own. The hub restarts onto the on-disk code only when it judges that
code NEWER than itself, by any of these signals:

- the on-disk dist's content fingerprint differs from the one frozen into the
  running process at start (the primary, release-independent signal), **or**
- the on-disk `package.json` version is newer than the version frozen into
  the running process at start, **or**
- any `.js` under `dist/` has an mtime later than process start (a rebuild,
  even without a version bump).

When `restarting` is `true`, the hub exits ~500ms after replying, re-spawns
itself from the on-disk dist, and bridges re-register on their next heartbeat
(≤10s). Poll `GET /api/health` until it answers again, then refresh
`/api/instances` and reconnect. A respawned hub starts after the newest dist
mtime, so the condition self-negates — no restart loops, and an OLDER on-disk
version never triggers anything.

Errors: `401` bad token. `GET` (or any other method) falls through to `404`.

## Workflow overview (machine-level)

```text
GET {hub}/api/workflow-overview   → 200 { ok: true, groups: [...], activeRuns: [...] }
```

The management page's single read (bridge 0.60.0+, served by the HUB, not
proxied per instance): the hub aggregates every registered bridge into one
GROUP per workspace (editor + serve bridges of one project render once,
freshest-started bridge preferred, siblings as fallback) plus `activeRuns` —
the machine-wide `pending`/`running` journal window, each row annotated with
`ownerInstanceId` (the instance currently listing the row's session, so
stop/detail address correctly from a client attached elsewhere). Per-read
budget 8s, per-group best-effort: one dead bridge degrades only its own
workspace to an `error` group.

**Live correction for falsely-interrupted rows**: the dwf journal is shared
by every backend process, and upstream's orphan reconciliation can write
`stopped(interrupted)` onto a run that is still executing in ANOTHER process
(it never flips back mid-run). For every served row carrying
`stopReason: "interrupted"`, the hub probes the owner workspace's bridges'
session-scoped live read (`/settings/workflow-runs?sessionId=`, joining by
`runId`) and overrides the row with the live verdict — the SAME read
covers stop/resume addressing. Note the parent session reads `idle` while its
workflow flies, so "is the session running" is never a liveness test for a
run; the runId join is. Server-internal module:
`src/remote/workflow-overview.ts`.

Errors: `401` bad token.

## Session files (read-only)

Browse and download files of a session's project — served by the bridge,
byte-proxied by the hub, guarded by the same token as everything else
(ADR-0004). Capability probe: `initialize` returns
`agentCapabilities._meta.zcode.fs === true`.

```text
GET {hub}/api/instances/{id}/fs/list?sessionId=…&path=<rel>    one directory level
GET {hub}/api/instances/{id}/fs/file?sessionId=…&path=<rel>    file bytes
    &offset=…&length=…     byte window → 206 + Content-Range
    &line=…&limit=…        text window (defaults 1 / 200, cap 5000)
    &dl=1                  Content-Disposition: attachment (download, not inline)
```

- `path` resolves against the session's root cwd — the directory the session
  was created or loaded with. Absolute paths work only when they land inside
  it; `..` segments and symlinks pointing outside the root are rejected
  (403).
- `list` returns `{ root, entries: [{name, kind: "file"|"dir"|"symlink",
size, mtime}], truncated }`. Dotfiles are included — filter client-side.
  Entries sort dirs-first in byte order; `truncated: true` marks more than
  2000 entries. Symlinks report placeholder stats (`size: 0`); reading
  through one resolves and scope-checks the target.
- `file` streams with `Content-Length` and a Content-Type inferred from the
  extension (`application/octet-stream` fallback) — `<a download>`,
  `<img src>`, and `fetch` streaming all work directly. `HEAD` is supported.
- Byte and line windows are mutually exclusive (400). A line window returns
  `text/plain` with `X-Zcode-First-Line` set to the first served line;
  memory is O(limit), so it works on arbitrarily large logs.
- Errors: `400` bad params · `403` unknown session / path escapes the root ·
  `404` not found / unknown instance · `416` offset beyond EOF · `502`
  bridge port unreachable. A `404` right after a bridge upgrade is the hub
  self-upgrading to learn the route — retry.
- Read-only by design, and the token remains the security boundary as
  everywhere else; the session root contains accidents (wrong path joins),
  not attackers.

## Slash-command handling

Only the commands the bridge advertises via `available_commands_update` (plus
`skill`/`init` and skills) are treated as commands. Any other `/`-leading
prompt — e.g. a pasted directory path — is delivered to the model as plain
text with an invisible zero-width-space prefix; clients see the text verbatim
in replay and echoes. Clients should not special-case this.

Skill names are PER-CLIENT in the advertised list: editors that group
visually (Zed) receive `$name` (e.g. `$tdd`), while martty and clients that
send no `clientInfo` receive the bare `name` so their `/` completion menu
surfaces skills at all. Both spellings route identically — `/tdd` and `/$tdd`
are the same command.

## Tail replay and history pagination

Replaying a long session's full history is O(history) on every attach and
reconnect. The bridge supports tail replay (non-standard, additive — omit
everything below and you get the full replay):

- **Tail limit**: `session/load` with `_meta.zcode.limit` (NOT top-level —
  the SDK's params schema strips unknown top-level keys; `_meta` is the
  preserved extension channel). It counts **messages**, and the replay is
  aligned back to the start of the turn containing the oldest message — never
  a mid-turn cut. `0` attaches with metadata only. Clamped to `[0, 500]`.
- **`replayMeta`** rides top-level in the result:

  ```json
  {
    "replayMeta": {
      "cursor": "…",
      "hasMore": true,
      "replayedMessages": 47,
      "replayedTurns": 12,
      "totalMessages": 1893,
      "totalTurns": 412,
      "lastMessageId": "msg_b7c1…"
    }
  }
  ```

  `lastMessageId` (additive) is the id of the newest message at or below the
  slice's end anchor — on a `session/load` (tail or metadata-only) that is
  history's newest message, on a `load_earlier` page the last message of the
  page. It is the preferred reconcile key for a cached re-attach: a client
  that watched a turn live has the new tail but a stale `totalMessages` (the
  count only refreshes on replay), so comparing counts alone forces a
  redundant full replay on every re-entry. Null on an empty store or an
  id-less tail.

  A metadata-only attach (`limit 0`) is deliberately FAST over complete: the
  bridge skips the hydration settle for it, so on a freshly-resumed backend
  the meta may describe a mid-hydration PREFIX (smaller `totalMessages`,
  prefix-tail `lastMessageId`). Treat reconcile conservatively — a mismatch
  is "unknown, re-attach with a real limit"; only an exact tail-id match
  means "nothing changed". The follow-up full attach is where the settle
  runs, so it always sees the complete history.

- **`session/load_earlier`** (`{ sessionId, before, limit }`, limit defaults
  to 50) delivers one page of `session/update`s strictly older than `before`,
  oldest → newest — prepend them. Same `replayMeta` shape in the result;
  `hasMore: false` ends pagination. Requires the session to be attached in
  this bridge; it never triggers an implicit backend resume.
- **Cursor expiry**: a cursor is valid only while the history it points into
  is unchanged — turns appended after it was minted (the session moved on)
  keep it valid. After the session compacts or truncates, `load_earlier`
  returns a `"cursor expired"` error — the recovery is a fresh `session/load`.

While a replay batch is in flight, live updates for the same session queue
behind it: batches are atomic and never interleave with the live turn.

UI-side recipes for consuming all of this — state model, prepend handling,
scroll pagination, reconnect recovery — live in
[REPLAY-GUIDE.md](REPLAY-GUIDE.md).

## Multi-client semantics

The stdio editor and every remote client are peers on the same sessions:

- All agent notifications (`session/update`) are broadcast to every client.
- Permission and elicitation requests go to **every** client and the **first
  response wins**. Losers receive `$/cancel_request` for the pending request
  id — close the dialog and drop it. Never leave a request unanswered forever.
- Capabilities are OR-merged across clients: a remote client advertising e.g.
  `elicitation.form` upgrades the shared interaction for the whole bridge.
- Concurrent prompts for one session are serialized by the bridge — two
  clients prompting at once cannot interleave turns.

## Failure & recovery

| Symptom                                  | Cause                                                                                                                                                                                                                                                                    | Client action                                                                                       |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------- |
| WS closes                                | bridge exited (editor closed) or network drop                                                                                                                                                                                                                            | Poll `/api/instances`; if the instance is gone, its sessions are gone too — drop it from the UI.    |
| Instance missing from `/api/instances`   | Heartbeats stopped >30s, or `?probe=1` found the bridge port unreachable for ~8s straight                                                                                                                                                                                | Remove the instance from the UI.                                                                    |
| `/api/instances/{id}/status` answers 502 | The instance is registered but its bridge port is unreachable — it is dying; the heartbeat TTL or your next `?probe=1` refresh will drop it                                                                                                                              | Fall back to the heartbeat `status` field, then re-discover.                                        |
| Connect fails for a while                | Hub process died; a bridge re-spawns it on the next heartbeat (typically ≤10s, worst case ~1min under the spawn throttle). Also expected for a few seconds after a bridge upgrade: the hub notices a newer bridge, restarts, and is re-spawned from the upgraded install | Retry with backoff.                                                                                 |
| Disconnect mid-turn                      | Mobile network flap, background suspension                                                                                                                                                                                                                               | The turn continues server-side. Reconnect and `session/load` — history replay is the recovery path. |

Updates emitted while you are disconnected are not individually re-delivered;
`session/load` replay is the catch-up mechanism.

## Platform notes

- **Browser**: a page served over `https://` can only open `wss://` — take TLS
  from the tunnel. CORS is `*`, so any static host works; the client needs no
  backend of its own.
- **Mobile**: background suspension kills the socket; on resume, reconnect and
  `session/load` the previously open session. Store hub URL + token locally;
  reconnect with exponential backoff. The 30s hub pings keep NAT mappings warm
  while foregrounded.
- **CLI / native tools**: prefer the `Authorization` header; a one-shot
  `session/prompt` + update stream is a perfectly fine first client.
