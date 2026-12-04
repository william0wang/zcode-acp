/**
 * The hub's own spawn line for an incubated bridge (ADR-0040): the ZCode
 * engine's is exactly what it was, and a bridge of any other engine is
 * launched as `serve --backend <kind>`.
 */

import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { spawnMock, listKnownWorkspacesMock, isTaskDeletedMock } = vi.hoisted(() => ({
  spawnMock: vi.fn(),
  listKnownWorkspacesMock: vi.fn(),
  isTaskDeletedMock: vi.fn(async () => false),
}));
// Only `spawn` is replaced: the login-shell probe and the terminal-launch
// resolution keep the real child_process.
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: spawnMock };
});
// The project whitelist and the resume tombstone guard read tasks-index; mock
// the module so no real sqlite/App store is touched.
vi.mock("../src/tasks-index.js", () => ({
  listKnownWorkspaces: listKnownWorkspacesMock,
  isTaskDeleted: isTaskDeletedMock,
}));

import { startHub, type HubHandle } from "../src/remote/hub-server.js";

const TOKEN = "test-hub-token";
const PROJECT = "/Users/dev/Develop/demo";
const auth = { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" };

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

beforeEach(() => {
  spawnMock.mockReset();
  spawnMock.mockImplementation(() => fakeChild());
  listKnownWorkspacesMock.mockReset();
  listKnownWorkspacesMock.mockResolvedValue([
    { workspacePath: PROJECT, sessions: 3, lastActive: 1234 },
  ]);
  isTaskDeletedMock.mockResolvedValue(false);
});

/** The child a serve spawn returns, as far as the hub reads it. */
function fakeChild(): ChildProcess {
  const child = new EventEmitter() as unknown as ChildProcess & {
    pid: number;
    exitCode: number | null;
    signalCode: string | null;
    stderr: PassThrough;
  };
  child.pid = 4242;
  child.exitCode = null;
  child.signalCode = null;
  child.stderr = new PassThrough();
  child.unref = () => undefined;
  return child;
}

async function startTestHub(): Promise<HubHandle> {
  const hub = await startHub({ port: 0, host: "127.0.0.1", token: TOKEN });
  cleanups.push(() => hub.close());
  return hub;
}

type SpawnArgs = [
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv },
];

function spawnArgs(): SpawnArgs {
  expect(spawnMock).toHaveBeenCalledTimes(1);
  return spawnMock.mock.calls[0] as unknown as SpawnArgs;
}

/**
 * The nonce-paired registration of the bridge the hub just spawned. A relay
 * reports its engine on registration — the incubation's poll accepts nothing
 * else — so the engine rides along.
 */
async function registerSpawned(
  hub: HubHandle,
  id: string,
  options: { env: NodeJS.ProcessEnv },
  backendKind?: string,
): Promise<void> {
  const res = await fetch(`http://127.0.0.1:${hub.port}/api/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      token: TOKEN,
      id,
      workspace: PROJECT,
      origin: "serve",
      port: 18450,
      pid: 4242,
      sessions: [],
      ...(backendKind ? { backendKind } : {}),
      nonce: options.env.ZCODE_ACP_SPAWN_NONCE,
    }),
  });
  expect(res.ok).toBe(true);
}

/** One poll tick of an incubation (300ms) — the spawn has happened by then. */
const oneTick = () => new Promise<void>((resolve) => setTimeout(resolve, 400));

describe("the default spawn line", () => {
  it("launches a non-ZCode engine's bridge as serve --backend <kind>", async () => {
    const hub = await startTestHub();

    const create = fetch(`http://127.0.0.1:${hub.port}/api/instances`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ workspacePath: PROJECT, backendKind: "antigravity" }),
    });
    await oneTick();
    const [command, args, options] = spawnArgs();
    expect(command).toBeTruthy();
    // [interpreter?, …, cli.js, "serve", "--backend", <kind>]
    expect(args.slice(-3)).toEqual(["serve", "--backend", "antigravity"]);
    expect(options.cwd).toBe(PROJECT);
    expect(options.env.ZCODE_ACP_REMOTE).toBe("1");

    await registerSpawned(hub, "agy-serve", options, "antigravity");
    expect(await (await create).json()).toEqual({ id: "agy-serve", reused: false });
  });

  it("launches the ZCode engine's bridge exactly as before — no engine on the line", async () => {
    const hub = await startTestHub();

    // A background listing incubates the headless ZCode serve bridge.
    const listed = fetch(
      `http://127.0.0.1:${hub.port}/api/projects/sessions?workspacePath=${encodeURIComponent(PROJECT)}`,
      { headers: auth },
    );
    await oneTick();
    const [, args, options] = spawnArgs();
    expect(args.at(-1)).toBe("serve");
    expect(args).not.toContain("--backend");
    expect(options.env.ZCODE_ACP_BACKEND).toBeUndefined();

    await registerSpawned(hub, "zc-serve", options);
    const res = await listed;
    expect(res.status).toBe(502); // the stub bridge listens nowhere — the list cannot be read
  });
});
