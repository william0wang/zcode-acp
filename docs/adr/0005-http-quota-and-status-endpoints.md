# Plain-HTTP quota and session-status endpoints

Remote clients (the mobile app) needed two things that forced a full ACP
WebSocket round-trip — connect, `initialize`, request, disconnect: account
quota and per-session running status. Both are poor fits for the session
protocol: quota is account-level (it belongs to the machine's configured
credentials, not to any session or bridge instance), and running status is a
polling concern, not a stream. We decided to expose both as plain HTTP on the
hub (ADR-0002's auth + discovery surface), leaving ACP for what it is good at
— driving turns and streaming updates.

`GET /api/quota` breaks ADR-0002's "the hub understands no business" rule
deliberately and narrowly: the hub imports `accountUsageStats()` (the same
function behind the `/quota` command and the `account/usage_stats` ACP method)
and queries the usage APIs itself, with a ~30s TTL cache plus a single
in-flight slot so polling clients cannot hammer the upstream. The alternative
— proxying some bridge's `/quota` loopback route — was rejected because quota
is machine-level, not instance-level: it must answer when every editor is
closed (the hub outlives bridges until its idle exit), and making the client
first pick a live instance to ask an account-level question is ceremony.
Version drift is covered by the existing self-upgrade handshake: a hub older
than a registering bridge restarts into the new code, so the direct query
cannot go stale relative to the bridges it serves.

Session status stays bridge-owned, on the pattern ADR-0004 set for `/fs`:
the bridge serves `GET /status` on its loopback server — pure in-memory
assembly (`sessionSummaries` membership + `pendingTurns` derivation, the same
`turnActive` logic `session/load` uses, no backend RPC) — and the hub
byte-proxies it at `GET /api/instances/{id}/status`. A coarse
`sessions[].status` also rides the heartbeat so `/api/instances` renders a
running indicator for free, at up to 10s staleness; the proxied endpoint is
the fresh one. Both layers are additive: an older hub drops the heartbeat
field, an older bridge just omits it.

Deliberately out of scope for now: a `waiting_permission` status (the backend
holds pending permission/AskUserQuestion requests, but not per-session
indexed) and background-task details (the bridge tracks them per session for
card rendering). Either can be added as a field on `/status` without a breaking
change — clients are told to ignore unknown fields.

## 2026-12-04 — An engine's limits join the combined answer

A second engine (ADR-0040, Antigravity) brought a second quota to show, and
the combined answer is where it belongs: quota is account-level and the card
is one card. ACP offers no surface for it — the schema has no account method,
and `agy acp` answers -32601 on both — so the hub asks the engine the one way
that exists outside a session: the CLI's own `/usage` slash command, run
headless (`agy -p /usage --output-format json`; a local command, `num_turns`
0 — the bridge reads no credential; the CLI signs itself in from its own
keyring login). It costs about 4.5 s where the other sections cost one, and
each run is the CLI's whole start (one `cli-*.log` of its own), so the
`antigravity` section keeps a cache of its own instead of riding the sweep's
30 s TTL, and nothing refreshes it on a timer: an answer stands for 30
minutes, any other answer for 30 s, and a request inside that window reads
the cache and starts no CLI. A request that finds it aged — or nothing
cached — waits for a new query, one at a time and bounded (8 s, under the
clients' 10 s deadline; past it the previous answer); the hub warms the
cache at start, where nobody is waiting. Stale-while-revalidate was the
first shape, and it is wrong for this endpoint: `/api/quota` is pull-only
on both clients (the card or page mounting, the refresh tap, a spent reset
card, a hub switch — nothing polls it), so an aged answer served first
stayed on screen until the next open (owner, 2026-12-04: request-driven,
and the cache may be long). The desktop's 60 s quota poll reads the dock
line, a different endpoint composed from GLM / Go / Ollama alone. The
section is additive: both clients ignore a key they do not know, and
`not_configured` (no CLI installed) hides it like any unconfigured
provider. The query is
spawned detached with stdin ignored, which leaves the CLI no controlling
terminal: not logged in, its print mode refuses an interactive login
instead of starting one from a bridge that may run inside a TUI window.
