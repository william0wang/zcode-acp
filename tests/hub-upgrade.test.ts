/**
 * Hub self-upgrade integration tests — version voting from registering
 * bridges, fingerprint votes (never restart-worthy by design), the
 * /api/upgrade self-decided restart onto newer on-disk code, and the registry
 * a restarting hub hands to its successor.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DESKTOP_CLIENT_NAME, startHub, type HubHandle } from "../src/remote/hub-server.js";
import { AGENT_INFO } from "../src/utils.js";

// The create/resume route reads the known-project whitelist from tasks-index;
// mock the module so no real sqlite/App store is touched (as hub-proxy.test.ts
// does).
const mocks = vi.hoisted(() => ({
  listKnownWorkspacesMock: vi.fn(),
  isTaskDeletedMock: vi.fn(async () => false),
  softDeleteWorkspaceTasksMock: vi.fn(),
  workspaceTaskIdsMock: vi.fn(),
}));
vi.mock("../src/tasks-index.js", () => ({
  listKnownWorkspaces: mocks.listKnownWorkspacesMock,
  isTaskDeleted: mocks.isTaskDeletedMock,
  softDeleteWorkspaceTasks: mocks.softDeleteWorkspaceTasksMock,
  workspaceTaskIds: mocks.workspaceTaskIdsMock,
}));

// These tests drive real HTTP hubs whose restart/exit paths wait on timers and
// socket teardown. Under full-suite parallel load that can outrun vitest's 5s
// default, and an inner withTimeout that equals the outer budget can never win
// against it — the failure then blames the inner step instead of the load.
vi.setConfig({ testTimeout: 15_000 });

/** Inner wait budget: same 15s as the file timeout, so it can fire first. */
const STEP_MS = 15_000;

const TOKEN = "test-hub-token";
const BASE_PORT = 18400; // bridge ports start here; ephemeral hub uses port 0

const cleanups: Array<() => Promise<void> | void> = [];

async function startTestHub(
  opts: Partial<Parameters<typeof startHub>[0]> = {},
): Promise<HubHandle> {
  const hub = await startHub({ port: 0, host: "127.0.0.1", token: TOKEN, ...opts });
  cleanups.push(() => hub.close());
  return hub;
}

afterEach(async () => {
  while (cleanups.length) {
    const stop = cleanups.pop()!;
    await stop();
  }
});

function registerBody(overrides: Record<string, unknown> = {}) {
  return {
    token: TOKEN,
    id: "inst-1",
    port: BASE_PORT,
    pid: 123,
    workspace: "/tmp/proj",
    sessions: [{ sessionId: "s1", title: "hello", updatedAt: 1 }],
    ...overrides,
  };
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`${label} timed out`)), ms)),
  ]);
}

describe("hub version self-upgrade", () => {
  it("restarts when a newer bridge registers", async () => {
    let exited = false;
    const hub = await startTestHub({
      staleVoteCooldownMs: 0,
      onIdleExit: () => {
        exited = true;
      },
    });
    const res = await withTimeout(
      fetch(`http://127.0.0.1:${hub.port}/api/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(registerBody({ version: "9999.0.0" })),
      }),
      STEP_MS,
      "register with newer version",
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, restarting: true });

    // The hub exits ~500ms after replying so the response flushes first.
    await withTimeout(
      new Promise<void>((resolve) => {
        const check = setInterval(() => {
          if (exited) {
            clearInterval(check);
            resolve();
          }
        }, 50);
      }),
      STEP_MS,
      "hub self-exit after newer-bridge register",
    );
    expect(exited).toBe(true);
  });
});

describe("hub fingerprint self-upgrade", () => {
  async function register(hub: HubHandle, body: Record<string, unknown>): Promise<Response> {
    return fetch(`http://127.0.0.1:${hub.port}/api/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(registerBody(body)),
    });
  }

  it("NEVER restarts on a differing fingerprint (votes are version-only)", async () => {
    // Regression (live incident 2026-09-08): a coexisting dist's fingerprint
    // voted every respawned hub stale — a non-converging ~5s restart churn
    // that wiped all instances ("sessions flash then disappear"). A hash has
    // no ordering; it can never prove "newer". Fingerprint comparison lives
    // in /api/upgrade only (hub vs DISK, self-negating by construction).
    let restarted = false;
    const hub = await startTestHub({
      hubFingerprint: "7d05",
      staleVoteCooldownMs: 0,
      onRestart: () => {
        restarted = true;
      },
    });
    for (const fp of ["bbbb", "aaaa", "fcf69ae4e10f"]) {
      const res = await register(hub, { codeFingerprint: fp });
      expect(await res.json()).toEqual({ ok: true });
    }
    await new Promise((r) => setTimeout(r, 800));
    expect(restarted).toBe(false);
    expect((await fetch(`http://127.0.0.1:${hub.port}/api/health`)).status).toBe(200);
  });
});

describe("hub /api/upgrade (self-decided restart)", () => {
  const upgradeUrl = (hub: HubHandle) => `http://127.0.0.1:${hub.port}/api/upgrade`;
  const auth = { Authorization: `Bearer ${TOKEN}` };

  /**
   * Pin the build time before hub startup, independent of filesystem precision.
   */
  async function writeCodeFixture(
    version: string,
  ): Promise<{ packageJson: string; distDir: string }> {
    const root = await mkdtemp(path.join(tmpdir(), "hub-upgrade-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const packageJson = path.join(root, "package.json");
    const distDir = path.join(root, "dist");
    await mkdir(path.join(distDir, "remote"), { recursive: true });
    await writeFile(packageJson, JSON.stringify({ version }));
    const js = path.join(distDir, "remote", "hub-server.js");
    await writeFile(js, "// code\n");
    const past = new Date(Date.now() - 60_000);
    await utimes(js, past, past);
    return { packageJson, distDir };
  }

  async function setFutureMtime(distDir: string) {
    const future = new Date(Date.now() + 60_000);
    await utimes(path.join(distDir, "remote", "hub-server.js"), future, future);
  }

  /** Poll a flag until true or fail (the restart fires ~500ms after replying). */
  async function until(flag: () => boolean, label: string): Promise<void> {
    await withTimeout(
      new Promise<void>((resolve) => {
        const check = setInterval(() => {
          if (flag()) {
            clearInterval(check);
            resolve();
          }
        }, 50);
      }),
      5000,
      label,
    );
  }

  it.each([null, "aaaa"])(
    "restarts onto a newer on-disk version (fingerprint %s)",
    async (fingerprint) => {
      const paths = await writeCodeFixture("9999.0.0");
      if (fingerprint) {
        await writeFile(
          path.join(paths.distDir, "code-fingerprint.json"),
          JSON.stringify({ fingerprint }),
        );
      }
      let restarted = false;
      const hub = await startTestHub({
        hubFingerprint: fingerprint,
        codePaths: paths,
        onRestart: () => {
          restarted = true;
        },
      });
      const res = await fetch(upgradeUrl(hub), { method: "POST", headers: auth });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        ok: true,
        restarting: true,
        reason: "version",
        runningVersion: AGENT_INFO.version,
        diskVersion: "9999.0.0",
      });
      await until(() => restarted, "hub restart onto newer version");
    },
  );

  it("restarts onto a different on-disk fingerprint (same version, no mtime change)", async () => {
    const paths = await writeCodeFixture(AGENT_INFO.version);
    await writeFile(
      path.join(paths.distDir, "code-fingerprint.json"),
      JSON.stringify({ fingerprint: "cccc", fileCount: 1 }),
    );
    let restarted = false;
    const hub = await startTestHub({
      hubFingerprint: "aaaa",
      codePaths: paths,
      onRestart: () => {
        restarted = true;
      },
    });
    const res = await fetch(upgradeUrl(hub), { method: "POST", headers: auth });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ restarting: true, reason: "fingerprint" });
    await until(() => restarted, "hub restart onto different fingerprint");
  });

  it("stays put when the on-disk fingerprint matches (mtime skew irrelevant)", async () => {
    const paths = await writeCodeFixture(AGENT_INFO.version);
    await writeFile(
      path.join(paths.distDir, "code-fingerprint.json"),
      JSON.stringify({ fingerprint: "aaaa", fileCount: 1 }),
    );
    let restarted = false;
    const hub = await startTestHub({
      hubFingerprint: "aaaa",
      codePaths: paths,
      onRestart: () => {
        restarted = true;
      },
    });
    await setFutureMtime(paths.distDir);
    const res = await fetch(upgradeUrl(hub), { method: "POST", headers: auth });
    expect(await res.json()).toMatchObject({
      restarting: false,
      reason: "up-to-date",
      diskVersion: AGENT_INFO.version,
    });
    await new Promise((r) => setTimeout(r, 800));
    expect(restarted).toBe(false);
  });

  it.each([
    { scenario: "missing disk fingerprint", running: "aaaa", file: null },
    { scenario: "malformed disk fingerprint", running: "aaaa", file: "{" },
    {
      scenario: "no running fingerprint",
      running: null,
      file: JSON.stringify({ fingerprint: "aaaa" }),
    },
    { scenario: "neither fingerprint", running: null, file: null },
  ])("falls back to mtime with $scenario", async ({ running, file }) => {
    const paths = await writeCodeFixture(AGENT_INFO.version);
    if (file !== null) await writeFile(path.join(paths.distDir, "code-fingerprint.json"), file);
    let restarted = false;
    const hub = await startTestHub({
      hubFingerprint: running,
      codePaths: paths,
      onRestart: () => {
        restarted = true;
      },
    });
    await setFutureMtime(paths.distDir);
    const res = await fetch(upgradeUrl(hub), { method: "POST", headers: auth });
    expect(await res.json()).toMatchObject({ restarting: true, reason: "mtime" });
    await until(() => restarted, "hub restart onto rebuilt dist");
  });
});

describe("hub restart hands its registry to the successor", () => {
  const auth = { Authorization: `Bearer ${TOKEN}` };
  const savedRoots = process.env.ZCODE_ACP_PROJECT_ROOTS;
  const children: ChildProcess[] = [];
  let roots: string;
  let workspace: string;

  beforeEach(async () => {
    roots = await mkdtemp(path.join(tmpdir(), "hub-handoff-roots-"));
    workspace = path.join(roots, "live-project");
    await mkdir(workspace);
    // The hermetic HOME has no config.json and no known projects: the env var
    // widens the whitelist the way a user's remote.projectRoots does.
    process.env.ZCODE_ACP_PROJECT_ROOTS = roots;
    mocks.listKnownWorkspacesMock.mockReset();
    mocks.listKnownWorkspacesMock.mockResolvedValue([]);
  });

  afterEach(async () => {
    for (const child of children.splice(0)) child.kill("SIGKILL");
    if (savedRoots === undefined) delete process.env.ZCODE_ACP_PROJECT_ROOTS;
    else process.env.ZCODE_ACP_PROJECT_ROOTS = savedRoots;
    await rm(roots, { recursive: true, force: true });
  });

  /** A real process standing in for a bridge: the handoff keeps only live pids. */
  function startDummyBridge(): number {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
    });
    children.push(child);
    return child.pid!;
  }

  const register = (hub: HubHandle, body: Record<string, unknown>): Promise<Response> =>
    fetch(`http://127.0.0.1:${hub.port}/api/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(registerBody(body)),
    });

  /**
   * A hub plus the successor its self-upgrade spawns: same port, same options
   * (what bin/hub.ts's respawnSelf does). Every bridge the pair would
   * incubate is counted, never spawned.
   */
  async function startHubPair(): Promise<{
    first: HubHandle;
    successor: Promise<HubHandle>;
    spawns: () => number;
  }> {
    let spawns = 0;
    const opts = {
      host: "127.0.0.1",
      token: TOKEN,
      staleVoteCooldownMs: 0,
      spawnServe: () => {
        spawns++;
        return null;
      },
    };
    let first: HubHandle;
    let resolveSuccessor!: (hub: HubHandle) => void;
    const successor = new Promise<HubHandle>((resolve) => {
      resolveSuccessor = resolve;
    });
    first = await startTestHub({
      ...opts,
      onRestart: () => {
        void startHub({ ...opts, port: first.port }).then((next) => {
          cleanups.push(() => next.close());
          resolveSuccessor(next);
        });
      },
    });
    return { first, successor, spawns: () => spawns };
  }

  /** One live and one already-dead bridge on the first hub, plus the body of the live one. */
  async function registerLiveAndDead(hub: HubHandle): Promise<Record<string, unknown>> {
    const live = {
      id: "bridge-live",
      port: BASE_PORT,
      pid: startDummyBridge(),
      workspace,
      origin: "serve",
      sessions: [
        { sessionId: "sess_live", title: "Running turn", updatedAt: Date.now(), status: "running" },
      ],
    };
    const dead = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
    await new Promise<void>((resolve) => dead.once("exit", () => resolve()));
    expect((await register(hub, live)).ok).toBe(true);
    expect(
      (
        await register(hub, {
          id: "bridge-dead",
          port: BASE_PORT + 1,
          pid: dead.pid,
          workspace,
          origin: "serve",
          sessions: [],
        })
      ).ok,
    ).toBe(true);
    return live;
  }

  /** Restart the pair the self-upgrade way (a newer bridge registers) and resolve the successor. */
  async function restartPair(
    first: HubHandle,
    successor: Promise<HubHandle>,
    live: Record<string, unknown>,
  ): Promise<HubHandle> {
    const vote = await register(first, { ...live, version: "9999.0.0" });
    expect(await vote.json()).toEqual({ ok: true, restarting: true });
    return withTimeout(successor, STEP_MS, "successor to come up on the same port");
  }

  it("hands the registry over, so a client reconnecting before the first heartbeat still finds its bridge", async () => {
    const { first, successor } = await startHubPair();
    const live = await registerLiveAndDead(first);
    const next = await restartPair(first, successor, live);

    // No bridge has heartbeated yet (10s cadence) and none ever will here:
    // this list is the handoff alone — live bridges in, dead ones out.
    const listed = (await (
      await fetch(`http://127.0.0.1:${next.port}/api/instances`, { headers: auth })
    ).json()) as Array<{ id: string; sessions: Array<{ sessionId: string }> }>;
    expect(listed.map((i) => i.id)).toEqual(["bridge-live"]);
    expect(listed[0]!.sessions.map((s) => s.sessionId)).toEqual(["sess_live"]);
  });

  it("never re-incubates a live conversation: the desktop ladder's auto resume reuses the holder", async () => {
    // Regression (live incident 2026-12-04): the successor started with an
    // empty registry, the desktop app found its instance missing ~3s after the
    // restart, and its reconnect ladder resumed the conversation on a SECOND
    // bridge while the first kept running the turn.
    const { first, successor, spawns } = await startHubPair();
    const live = await registerLiveAndDead(first);
    const next = await restartPair(first, successor, live);

    const resumed = await fetch(`http://127.0.0.1:${next.port}/api/instances`, {
      method: "POST",
      headers: {
        ...auth,
        "Content-Type": "application/json",
        "x-zcode-client": DESKTOP_CLIENT_NAME,
      },
      body: JSON.stringify({ workspacePath: workspace, sessionId: "sess_live", intent: "auto" }),
    });
    expect(resumed.status).toBe(200);
    expect(await resumed.json()).toEqual({ id: "bridge-live", reused: true });
    expect(spawns()).toBe(0);
  });

  it("a hub that closes without restarting hands off nothing", async () => {
    const hub = await startTestHub();
    expect(
      (
        await register(hub, {
          id: "bridge-live",
          port: BASE_PORT,
          pid: startDummyBridge(),
          workspace,
          origin: "serve",
          sessions: [],
        })
      ).ok,
    ).toBe(true);
    await hub.close();
    const next = await startHub({ port: hub.port, host: "127.0.0.1", token: TOKEN });
    cleanups.push(() => next.close());
    expect(
      await (await fetch(`http://127.0.0.1:${next.port}/api/instances`, { headers: auth })).json(),
    ).toEqual([]);
  });
});
