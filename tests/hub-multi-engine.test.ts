/**
 * Hub routing by backend kind (ADR-0040): a workspace's ZCode bridge and its
 * Antigravity relay are two instances of one hub, and no request for one
 * engine's work may be handed the other's bridge. A request that names no
 * engine means the ZCode one — what every client written before engines
 * existed sends, and what such a client reads back is unchanged.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { homedir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The project whitelist and the resume tombstone guard read tasks-index; mock
// the module so no real sqlite/App store is touched.
const { listKnownWorkspacesMock, isTaskDeletedMock } = vi.hoisted(() => ({
  listKnownWorkspacesMock: vi.fn(),
  isTaskDeletedMock: vi.fn(async () => false),
}));
vi.mock("../src/tasks-index.js", () => ({
  listKnownWorkspaces: listKnownWorkspacesMock,
  isTaskDeleted: isTaskDeletedMock,
}));

import { isClosedSessionId } from "../src/closed-sessions.js";
import { startHub, type HubHandle } from "../src/remote/hub-server.js";
import { zcodeHomeDir } from "../src/utils.js";

const TOKEN = "test-hub-token";
const PROJECT = "/Users/dev/Develop/demo";
const AGY = "antigravity";
/** A valid port nothing listens on: no request reaches a stub-spawned bridge. */
const UNREACHABLE_PORT = 18450;

const auth = { Authorization: `Bearer ${TOKEN}` };
const json = { ...auth, "Content-Type": "application/json" };
/** A ZCode bridge's answer to the workflow list, as its settings API gives it. */
const WORKFLOW_LIST = { ok: true, workflows: [], invalid: [], dir: "/d" };

type SpawnCall = {
  cwd: string;
  env: NodeJS.ProcessEnv;
  kind: "tui" | "serve";
  backendKind?: string;
};

const cleanups: Array<() => Promise<void> | void> = [];

function track<T>(value: T, stop: (v: T) => Promise<void> | void): T {
  cleanups.push(() => stop(value));
  return value;
}

afterEach(async () => {
  while (cleanups.length) {
    const stop = cleanups.pop()!;
    await stop();
  }
});

async function startTestHub(
  opts: Partial<Parameters<typeof startHub>[0]> = {},
): Promise<HubHandle> {
  const hub = await startHub({ port: 0, host: "127.0.0.1", token: TOKEN, ...opts });
  cleanups.push(() => hub.close());
  return hub;
}

/** Minimal ChildProcess stand-in: the hub reads pid/exitCode/signalCode. */
function fakeChild(): ChildProcess {
  const child = new EventEmitter() as unknown as ChildProcess & {
    pid: number;
    exitCode: number | null;
    signalCode: string | null;
  };
  child.pid = 4242;
  child.exitCode = null; // null = still running (the hub's startup death check)
  child.signalCode = null;
  return child;
}

type InstanceRow = {
  id: string;
  backendKind: string;
  sessions: Array<{ sessionId: string }>;
};

async function instanceRows(hub: HubHandle): Promise<InstanceRow[]> {
  const res = await fetch(`http://127.0.0.1:${hub.port}/api/instances`, { headers: auth });
  expect(res.status).toBe(200);
  return (await res.json()) as InstanceRow[];
}

async function register(hub: HubHandle, overrides: Record<string, unknown> = {}): Promise<void> {
  const res = await fetch(`http://127.0.0.1:${hub.port}/api/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      token: TOKEN,
      workspace: PROJECT,
      port: UNREACHABLE_PORT,
      pid: 4242,
      sessions: [],
      ...overrides,
    }),
  });
  expect(res.ok).toBe(true);
}

const post = (hub: HubHandle, body: Record<string, unknown>): Promise<Response> =>
  fetch(`http://127.0.0.1:${hub.port}/api/instances`, {
    method: "POST",
    headers: json,
    body: JSON.stringify(body),
  });

const projectUrl = (hub: HubHandle, query = ""): string =>
  `http://127.0.0.1:${hub.port}/api/projects/sessions?workspacePath=${encodeURIComponent(PROJECT)}${query}`;

/** One poll tick of an incubation (300ms) — the spawn has happened by then. */
const oneTick = () => new Promise<void>((resolve) => setTimeout(resolve, 400));

interface FakeBridge {
  port: number;
  /** Every path the hub asked of this bridge, in order. */
  seen: string[];
}

/**
 * A loopback stand-in for a registered bridge. It answers each route with
 * what `answer` returns, so a test can both serve a shape and prove which
 * routes reached the bridge — and that none did.
 */
function startFakeBridge(answer: (req: IncomingMessage) => unknown): Promise<FakeBridge> {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    seen.push(req.url ?? "");
    req.resume();
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(answer(req)));
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      track(server, (s: Server) => {
        s.closeAllConnections();
        return new Promise<void>((done) => s.close(() => done()));
      });
      resolve({ port: typeof address === "object" && address ? address.port : 0, seen });
    });
  });
}

/** A real killable placeholder process standing in for a bridge's pid. */
async function startDummyBridge(): Promise<number> {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
  });
  await new Promise<void>((resolve) => {
    if (child.pid) resolve();
    else child.once("spawn", () => resolve());
  });
  cleanups.push(() => child.kill("SIGKILL"));
  return child.pid!;
}

let spawnCalls: SpawnCall[];

function spawnSpy() {
  return (opts: SpawnCall) => {
    spawnCalls.push(opts);
    return fakeChild();
  };
}

beforeEach(() => {
  listKnownWorkspacesMock.mockReset();
  listKnownWorkspacesMock.mockResolvedValue([
    { workspacePath: PROJECT, sessions: 3, lastActive: 1234 },
  ]);
  isTaskDeletedMock.mockResolvedValue(false);
  rmSync(path.join(zcodeHomeDir(), "v2", "acp-closed-sessions.json"), { force: true });
  spawnCalls = [];
});

describe("the instance list", () => {
  it("a bridge reports the engine it serves; one that reports none is a ZCode bridge", async () => {
    const hub = await startTestHub();
    await register(hub, { id: "agy-1", backendKind: AGY });
    await register(hub, { id: "zc-1" });

    const byId = Object.fromEntries((await instanceRows(hub)).map((r) => [r.id, r.backendKind]));
    expect(byId).toEqual({ "agy-1": AGY, "zc-1": "zcode" });
  });

  it("one session id on two engines is two conversations — dedupe stays inside an engine", async () => {
    const hub = await startTestHub();
    await register(hub, { id: "zc-1", sessions: [{ sessionId: "s1", title: "z", updatedAt: 5 }] });
    await register(hub, {
      id: "agy-1",
      backendKind: AGY,
      sessions: [{ sessionId: "s1", title: "a", updatedAt: 9 }],
    });
    const sessionsOf = async () =>
      Object.fromEntries(
        (await instanceRows(hub)).map((r) => [r.id, r.sessions.map((s) => s.sessionId)]),
      );

    // Both rows keep the id: a fresher Antigravity row is no "newer owner" of
    // the ZCode conversation.
    expect(await sessionsOf()).toEqual({ "zc-1": ["s1"], "agy-1": ["s1"] });

    // Inside one engine the rule is unchanged: the newer advertiser wins.
    await register(hub, {
      id: "zc-2",
      sessions: [{ sessionId: "s1", title: "z2", updatedAt: 7 }],
    });
    expect(await sessionsOf()).toEqual({ "zc-1": [], "zc-2": ["s1"], "agy-1": ["s1"] });
  });
});

describe("an engine the config does not hold", () => {
  it("is refused before anything is incubated — create, resume and listing alike", async () => {
    const hub = await startTestHub({ spawnServe: spawnSpy() });

    // `deepseek`: no engine of that name is registered, built-in or declared.
    for (const [body, kind] of [
      [{ workspacePath: PROJECT, backendKind: "deepseek" }, "deepseek"],
      [{ workspacePath: PROJECT, sessionId: "s1", backendKind: "claude" }, "claude"],
    ] as const) {
      const res = await post(hub, body);
      expect(res.status).toBe(400);
      expect(await res.text()).toBe(`unknown backend "${kind}"`);
    }
    const listed = await fetch(projectUrl(hub, "&backendKind=claude"), { headers: auth });
    expect(listed.status).toBe(400);
    expect(await listed.text()).toBe('unknown backend "claude"');

    expect(spawnCalls).toHaveLength(0);
  });
});

describe("session-create by engine", () => {
  it("an Antigravity create incubates a headless relay, and the next one reuses it", async () => {
    const hub = await startTestHub({ spawnServe: spawnSpy() });

    const create = post(hub, { workspacePath: PROJECT, backendKind: AGY });
    await oneTick();
    expect(spawnCalls).toHaveLength(1);
    const spawn = spawnCalls[0]!;
    // No terminal surface hosts a relay: the detached serve form, launched
    // for the engine.
    expect(spawn.kind).toBe("serve");
    expect(spawn.backendKind).toBe(AGY);
    expect(spawn.cwd).toBe(PROJECT);
    expect(spawn.env.ZCODE_ACP_REMOTE_ORIGIN).toBe("serve");
    // None of the visible-TUI handshake rides a headless spawn.
    for (const name of [
      "ZCODE_ACP_BOOT_CREATE_SESSION",
      "ZCODE_ACP_RESUME_SESSION",
      "ZCODE_ACP_TAB_TITLE",
      "DSH_TUI_AUTOPROMPT",
    ]) {
      expect(spawn.env[name], name).toBeUndefined();
    }

    await register(hub, {
      id: "agy-serve",
      backendKind: AGY,
      origin: "serve",
      nonce: spawn.env.ZCODE_ACP_SPAWN_NONCE,
    });
    expect(await (await create).json()).toEqual({ id: "agy-serve", reused: false });

    // The relay is live now: the next create lands on it — no second bridge.
    const again = await post(hub, { workspacePath: PROJECT, backendKind: AGY });
    expect(await again.json()).toEqual({ id: "agy-serve", reused: true });
    expect(spawnCalls).toHaveLength(1);
  });

  it("a ZCode create while only the workspace's relay is live spawns a ZCode bridge", async () => {
    const hub = await startTestHub({ spawnServe: spawnSpy() });
    await register(hub, { id: "agy-serve", backendKind: AGY, origin: "serve" });

    const create = post(hub, { workspacePath: PROJECT });
    await oneTick();
    expect(spawnCalls).toHaveLength(1);
    // The ZCode engine keeps its own create — the visible terminal TUI, with
    // no engine on the spawn line.
    expect(spawnCalls[0]!.kind).toBe("tui");
    expect(spawnCalls[0]!.backendKind).toBeUndefined();
    await register(hub, {
      id: "zc-window",
      origin: "serve",
      nonce: spawnCalls[0]!.env.ZCODE_ACP_SPAWN_NONCE,
    });
    expect(await (await create).json()).toEqual({ id: "zc-window", reused: false });
  });
});

describe("a relay's incubation budget", () => {
  it("covers the upstream handshake — a slow agent is not answered with a second relay", async () => {
    // The ZCode budget is shrunk past what this test waits: a ZCode create
    // would have hit its deadline (and its rescue spawn); the relay's own
    // budget — the handshake bound plus a margin — is what holds the request.
    const hub = await startTestHub({ spawnServe: spawnSpy(), tuiRegisterTimeoutMs: 300 });

    const create = post(hub, { workspacePath: PROJECT, backendKind: AGY });
    await oneTick();
    await oneTick();
    expect(spawnCalls).toHaveLength(1);

    // The agent answered `initialize` late: one relay, registered once.
    await register(hub, {
      id: "agy-slow",
      backendKind: AGY,
      origin: "serve",
      nonce: spawnCalls[0]!.env.ZCODE_ACP_SPAWN_NONCE,
    });
    expect(await (await create).json()).toEqual({ id: "agy-slow", reused: false });
    expect(spawnCalls).toHaveLength(1);
  });

  it("a relay that never registers fails the request without a rescue spawn", async () => {
    const hub = await startTestHub({ spawnServe: spawnSpy(), relayRegisterTimeoutMs: 300 });

    const create = await post(hub, { workspacePath: PROJECT, backendKind: AGY });
    expect(create.status).toBe(502);
    expect(await create.text()).toBe("serve bridge did not register in time");
    // A second relay would only run the same handshake again.
    expect(spawnCalls).toHaveLength(1);
  });
});

describe("project session history by engine", () => {
  it("lists through the engine's own bridge — never the other engine's", async () => {
    const hub = await startTestHub({ spawnServe: spawnSpy() });
    const emptyPage = { sessions: [], nextCursor: null };

    // A live ZCode serve bridge of the workspace…
    const zcode = await startFakeBridge(() => emptyPage);
    await register(hub, { id: "zc-serve", origin: "serve", port: zcode.port });

    // …does not serve an Antigravity listing: that incubates a relay of its
    // own (the relay's own `/sessions` answers the empty page an agent
    // without `session/list` leaves — tested in relay-sessions.test.ts).
    const listed = fetch(projectUrl(hub, `&backendKind=${AGY}`), { headers: auth });
    await oneTick();
    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0]!.kind).toBe("serve");
    expect(spawnCalls[0]!.backendKind).toBe(AGY);

    const relay = await startFakeBridge(() => emptyPage);
    await register(hub, {
      id: "agy-serve",
      backendKind: AGY,
      origin: "serve",
      port: relay.port,
      nonce: spawnCalls[0]!.env.ZCODE_ACP_SPAWN_NONCE,
    });
    expect(await (await listed).json()).toEqual({
      workspacePath: PROJECT,
      instance: { id: "agy-serve", origin: "serve" },
      ...emptyPage,
    });
    expect(relay.seen).toEqual(["/sessions"]);
    expect(zcode.seen).toEqual([]);

    // Without the parameter the listing is the ZCode engine's, read from the
    // ZCode bridge — the request and the answer are what they always were.
    const plain = await fetch(projectUrl(hub), { headers: auth });
    expect(await plain.json()).toEqual({
      workspacePath: PROJECT,
      instance: { id: "zc-serve", origin: "serve" },
      ...emptyPage,
    });
    expect(zcode.seen).toEqual(["/sessions"]);
    expect(spawnCalls).toHaveLength(1);
  });
});

describe("resume by engine", () => {
  it("a closed Antigravity conversation refuses an automatic resume; the same id on the ZCode engine is untouched", async () => {
    const hub = await startTestHub({ spawnServe: spawnSpy() });
    const bridge = await startFakeBridge(() => ({ ok: true, sessionIds: ["s1"] }));
    await register(hub, {
      id: "agy-holder",
      backendKind: AGY,
      origin: "serve",
      port: bridge.port,
      sessions: [{ sessionId: "s1", title: "t", updatedAt: 1 }],
    });

    const closed = await fetch(
      `http://127.0.0.1:${hub.port}/api/instances/agy-holder/sessions/s1/close`,
      { method: "POST", headers: auth },
    );
    expect(closed.status).toBe(200);
    expect(bridge.seen).toEqual(["/sessions/s1/close"]);
    // The stone is the engine's own. (The durable record is the bridge's
    // write on that route — relay-sessions.test.ts covers it; the hub's
    // tombstone is what refuses the ladder at once, before any heartbeat.)

    const auto = await post(hub, {
      workspacePath: PROJECT,
      sessionId: "s1",
      backendKind: AGY,
      intent: "auto",
    });
    expect(auto.status).toBe(409);
    expect(await auto.text()).toBe("session closed");
    expect(spawnCalls).toHaveLength(0);

    // Under the ZCode engine that id is an open conversation: its reconnect
    // ladder incubates the visible resume TUI exactly as before.
    const zcodeAuto = post(hub, { workspacePath: PROJECT, sessionId: "s1", intent: "auto" });
    await oneTick();
    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0]!.kind).toBe("tui");
    expect(spawnCalls[0]!.backendKind).toBeUndefined();
    expect(spawnCalls[0]!.env.ZCODE_ACP_RESUME_SESSION).toBe("s1");
    await register(hub, {
      id: "zc-resume",
      origin: "serve",
      nonce: spawnCalls[0]!.env.ZCODE_ACP_SPAWN_NONCE,
    });
    expect((await zcodeAuto).status).toBe(200);

    // A human's resume passes and reopens: the workspace's relay hosts it.
    const user = await post(hub, { workspacePath: PROJECT, sessionId: "s1", backendKind: AGY });
    expect(await user.json()).toEqual({ id: "agy-holder", reused: true });
    expect(spawnCalls).toHaveLength(1);

    // Reopened, so the ladder is honest again for this engine's conversation.
    const afterReopen = post(hub, {
      workspacePath: PROJECT,
      sessionId: "s1",
      backendKind: AGY,
      intent: "auto",
    });
    expect((await afterReopen).status).toBe(200);
  });
});

describe("shutdown", () => {
  it("shutting a relay instance down retires its conversations under its engine's key", async () => {
    const hub = await startTestHub({ spawnServe: spawnSpy() });
    const bridge = await startFakeBridge(() => ({ ok: true, sessionIds: ["agy-a"] }));
    const pid = await startDummyBridge();
    await register(hub, {
      id: "agy-shutdown",
      backendKind: AGY,
      origin: "serve",
      port: bridge.port,
      pid,
      sessions: [{ sessionId: "agy-a", title: "t", updatedAt: 1 }],
    });

    const shutdown = await fetch(
      `http://127.0.0.1:${hub.port}/api/instances/agy-shutdown/shutdown`,
      { method: "POST", headers: auth },
    );
    expect(shutdown.status).toBe(200);
    // The bridge's own close route ran first, with force semantics.
    expect(bridge.seen).toEqual(["/sessions/agy-a/close"]);

    expect(isClosedSessionId("agy-a", AGY)).toBe(true);
    expect(isClosedSessionId("agy-a")).toBe(false);
    const auto = await post(hub, {
      workspacePath: PROJECT,
      sessionId: "agy-a",
      backendKind: AGY,
      intent: "auto",
    });
    expect(auto.status).toBe(409);
    expect(spawnCalls).toHaveLength(0);
  });
});

describe("workflow routes of a relay instance", () => {
  it("are answered by the hub — empty lists, never the bridge's 404", async () => {
    const hub = await startTestHub();
    // A relay mounts no settings routes: asked directly, it would 404.
    const relay = await startFakeBridge(() => ({ error: "not found" }));
    await register(hub, { id: "agy-holder", backendKind: AGY, origin: "serve", port: relay.port });
    const call = (route: string, method = "GET"): Promise<Response> =>
      fetch(`http://127.0.0.1:${hub.port}/api/instances/agy-holder${route}`, {
        method,
        headers: json,
        ...(method === "GET" ? {} : { body: "{}" }),
      });

    // `dir` is a REQUIRED field of the real listing (a client's file watcher
    // reads it), so the empty answer names the directory that would be scanned.
    const list = await call("/settings/workflows");
    expect(list.status).toBe(200);
    expect(await list.json()).toEqual({
      ok: true,
      workflows: [],
      invalid: [],
      dir: path.join(PROJECT, ".zcode", "workflows"),
    });
    expect(await (await call("/settings/workflows?scope=global")).json()).toEqual({
      ok: true,
      workflows: [],
      invalid: [],
      dir: path.join(homedir(), ".zcode", "workflows"),
    });
    expect(await (await call("/settings/workflows/runs?scope=project")).json()).toEqual({
      ok: true,
      runs: [],
    });
    expect(await (await call("/settings/workflow-runs?sessionId=s1")).json()).toEqual({
      ok: true,
      runs: [],
    });

    // One workflow, one run, a write: not found on an engine that has none —
    // including a WRITE to a list's own path (only a read is a list).
    for (const [route, method] of [
      ["/settings/workflows/project/deploy", "GET"],
      ["/settings/workflow-runs/r1/events?sessionId=s1", "GET"],
      ["/settings/workflow-gate", "PUT"],
      ["/settings/workflows", "POST"],
      ["/settings/workflows/runs", "DELETE"],
      ["/settings/workflow-runs", "PUT"],
    ] as const) {
      const res = await call(route, method);
      expect(res.status, `${method} ${route}`).toBe(404);
      expect(await res.json()).toEqual({ ok: false, error: "this engine has no workflows" });
    }
    expect(relay.seen).toEqual([]);
  });

  it("leave every other settings route proxied, and the ZCode engine's instance untouched", async () => {
    const hub = await startTestHub();
    const relay = await startFakeBridge(() => ({ error: "not found" }));
    await register(hub, { id: "agy-holder", backendKind: AGY, origin: "serve", port: relay.port });
    const zcode = await startFakeBridge(() => WORKFLOW_LIST);
    await register(hub, { id: "zc-holder", origin: "serve", port: zcode.port });

    // Outside the workflow family the hub is still a plain proxy.
    const usage = await fetch(
      `http://127.0.0.1:${hub.port}/api/instances/agy-holder/settings/usage`,
      {
        headers: auth,
      },
    );
    expect(await usage.json()).toEqual({ error: "not found" });
    expect(relay.seen).toEqual(["/settings/usage"]);

    const proxied = await fetch(
      `http://127.0.0.1:${hub.port}/api/instances/zc-holder/settings/workflows`,
      { headers: auth },
    );
    expect(await proxied.json()).toEqual(WORKFLOW_LIST);
    expect(zcode.seen).toEqual(["/settings/workflows"]);
  });
});

describe("workflow overview", () => {
  it("asks only the ZCode engine's bridges", async () => {
    const hub = await startTestHub();
    const relay = await startFakeBridge(() => {
      throw new Error("the overview must not ask a relay");
    });
    await register(hub, { id: "agy-holder", backendKind: AGY, origin: "serve", port: relay.port });

    // A workspace held by a relay alone has no group at all — not an error
    // group, which would read as a workspace whose bridge is down.
    const alone = await fetch(`http://127.0.0.1:${hub.port}/api/workflow-overview`, {
      headers: auth,
    });
    expect(await alone.json()).toEqual({ ok: true, groups: [], activeRuns: [], recentRuns: [] });
    expect(relay.seen).toEqual([]);

    const zcode = await startFakeBridge((req) =>
      (req.url ?? "").includes("/runs") ? { runs: [] } : WORKFLOW_LIST,
    );
    await register(hub, { id: "zc-holder", origin: "serve", port: zcode.port });
    const overview = await fetch(`http://127.0.0.1:${hub.port}/api/workflow-overview`, {
      headers: auth,
    });
    const body = (await overview.json()) as { groups: Array<{ instanceId: string }> };
    expect(body.groups.map((g) => g.instanceId)).toEqual(["zc-holder", "zc-holder"]);
    expect(relay.seen).toEqual([]);
    expect(zcode.seen.length).toBeGreaterThan(0);
  });
});
