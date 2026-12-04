# Remote access: stateless hub over per-bridge ACP endpoints

Remote clients must reach any active bridge through a single tunneled port
(Cloudflare Tunnel / frp); exposing one port per bridge does not survive that
constraint. We decided each bridge serves its own ACP endpoint on loopback
only (auto-incrementing ports from 8378), and a machine-singleton hub
(`zcode-acp-hub`, fixed port 8377, auto-spawned detached by bridges, idle-exits
after ~10 minutes without registrations) does exactly three things: token
authentication, instance discovery, and byte-level WebSocket proxying
(`WS /acp?instance=<id>` → the chosen bridge).

The hub has no ACP semantics and no business state; session authority stays
in the bridges. A remote connection binds to one instance for its whole
lifetime; switching instances means opening a new connection. We rejected a
globally-routing gateway that aggregates sessions across bridges and speaks
ACP itself — it would re-create session management outside the bridges, which
is the "fat hub" design this project deliberately avoids.

The hub is the only public entry point, so it is the only place that enforces
the token; the tunnel maps exactly this one port. WebSocket ping/pong
heartbeat (~30s) is mandatory on both hub and proxy connections because ACP
streams are silent when idle and proxy layers (notably Cloudflare) drop idle
connections.

## Amendment (2026-12-04): the registry survives a self-upgrade restart

The registry is still in-memory and still rebuilt from heartbeats — but a hub
that restarts for a self-upgrade (`/api/upgrade`, a newer bridge's vote) now
writes it down before it lets go of the port, and the successor reads it back
before it serves a request (`src/remote/hub-handoff.ts`,
`~/.zcode/v2/acp-hub-handoff-<port>.json`, one file per hub port).

Why: the bridges outlive the hub, and their next heartbeat may be 10s out.
Inside that window the successor knew none of them; a client reconnecting
there (the desktop app is back within about a second) found its instance
missing, concluded the bridge died and re-incubated — the conversation was
resumed on a second bridge while the first kept running its turn (observed
live 2026-12-04: two sessions moved, both in-flight turns orphaned, the
session stores double-written).

What stays true to this ADR: session authority is untouched. The file is a
discovery hint the successor validates, not state the hub owns — entries whose
pid is gone are dropped at read time, the rest live under the ordinary
heartbeat TTL, and a hub born without a predecessor (crash, kill, idle exit)
starts empty exactly as before.
