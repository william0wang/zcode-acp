/**
 * V2 face session operations (ADR-0039 B9): list with the archive filter,
 * archive / unarchive, fork at a cursor, and the fork cursors the bridge
 * announces after every user message.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ZcodeBackend } from "../src/backend/client.js";
import { clearArchivedSessions, isArchivedSession } from "../src/archive-store.js";
import { ZcodeAcpServer } from "../src/server.js";
import { collectSessions } from "../src/remote/endpoint.js";
import { resetV4TrackerForTests } from "../src/v2/queue.js";
import { resetToolsForTests } from "../src/v2/tools.js";
import { connect, connectV2, faces, V2_INITIALIZE, type TestClient } from "./v2-helpers.js";

// session/new awaits the cold catalog probe, which launches the real CLI on a
// machine with a pinned desktop bundle — never inside a test, and it would
// outrun the helper's 1s request wait (same mock as session-lazy.test.ts).
vi.mock("../src/config/initial-model-catalog.js", () => ({
  probeInitialModelCatalog: async () => null,
}));

const SESSION = "sess_v2";
const ZSID = "zs_v2";
const OTHER = "sess_other";

function fakeBackend(opts: { list?: unknown[]; forkError?: boolean } = {}) {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const backend = {
    isDead: false,
    request: async (_id: number, method: string, params: Record<string, unknown> = {}) => {
      calls.push({ method, params });
      if (method === "session/list") return { result: { sessions: opts.list ?? [] } };
      if (method === "session/fork") {
        return opts.forkError
          ? { error: { code: -32004, message: "Session not found" } }
          : { result: { forkedSessionId: "sess_fork" } };
      }
      return { result: {} };
    },
    send: () => undefined,
    pollServerRequests: () => [],
    registerEventListener: () => {},
    unregisterEventListener: () => {},
  } as unknown as ZcodeBackend;
  return { backend, calls };
}

function setup(backend: ZcodeBackend): ZcodeAcpServer {
  const server = new ZcodeAcpServer();
  server.backend = backend;
  server.registerSession(SESSION, ZSID);
  server.registerSession(OTHER, OTHER);
  server.markBackendLoaded(SESSION);
  server.markSessionActive(SESSION);
  return server;
}

async function client(server: ZcodeAcpServer): Promise<TestClient> {
  const c = await connectV2(server);
  server.clients.v2Handles()[0]!.attached.add(SESSION);
  return c;
}

beforeEach(() => vi.stubEnv("ZCODE_ACP_LANG", "en"));
afterEach(async () => {
  vi.unstubAllEnvs();
  resetV4TrackerForTests();
  resetToolsForTests();
  await clearArchivedSessions([ZSID, OTHER, "sess_fork"]);
});

describe("v2 session/list", () => {
  it("filters on the archive flag and marks rows", async () => {
    const { backend } = fakeBackend({
      list: [
        { sessionId: ZSID, title: "one", updatedAt: "2026-11-30T00:00:00Z" },
        { sessionId: OTHER, title: "two", updatedAt: "2026-11-29T00:00:00Z" },
      ],
    });
    const server = setup(backend);
    const c = await client(server);
    const all = await c.request("session/list", { archived: "include" });
    expect(all.result).toMatchObject({
      sessions: [
        { sessionId: ZSID, archived: false },
        { sessionId: OTHER, archived: false },
      ],
    });
    await c.request("session/archive", { sessionId: OTHER });
    const excluded = await c.request("session/list", {});
    expect((excluded.result as { sessions: unknown[] }).sessions).toHaveLength(1);
    const only = await c.request("session/list", { archived: "only" });
    expect(only.result).toMatchObject({ sessions: [{ sessionId: OTHER, archived: true }] });
  });
});

describe("v2 archive", () => {
  it("sets the flag, announces it, keeps the conversation out of discovery, and clears it on unarchive", async () => {
    const { backend } = fakeBackend();
    const server = setup(backend);
    const c = await client(server);
    const archived = await c.request("session/archive", { sessionId: SESSION });
    expect(archived.result).toEqual({});
    expect(isArchivedSession(ZSID)).toBe(true);
    const notes = c
      .sessionUpdates(SESSION)
      .filter((p) => p.update.sessionUpdate === "session_info_update")
      .map((p) => (p.update._meta as { zcode: { archived: boolean } }).zcode.archived);
    expect(notes.at(-1)).toBe(true);
    expect((await collectSessions(server)).some((s) => s.sessionId === SESSION)).toBe(false);

    // Repeating succeeds.
    expect((await c.request("session/archive", { sessionId: SESSION })).error).toBeUndefined();
    const back = await c.request("session/unarchive", { sessionId: SESSION });
    expect(back.result).toEqual({});
    expect(isArchivedSession(ZSID)).toBe(false);
  });

  it("answers an unknown session with -32002", async () => {
    const { backend } = fakeBackend();
    const server = setup(backend);
    const c = await client(server);
    const response = await c.request("session/archive", { sessionId: "sess_nope" });
    expect(response.error).toMatchObject({ code: -32002 });
  });
});

describe("v2 session command snapshots", () => {
  it.each(["session/new", "session/resume", "session/fork"])(
    "advertises commands to the requesting client during %s",
    async (method) => {
      const { backend } = fakeBackend();
      const server = setup(backend);
      const commands = [
        { name: "model", description: "Pick a model", input: { hint: "model name" } },
        { name: "example:review", description: "Plugin command" },
        { name: "$example", description: "Skill" },
      ];
      const routes = faces(server, commands);
      const c = connect(routes);
      const peer = connect(routes);
      for (const connection of [c, peer]) {
        expect((await connection.request("initialize", V2_INITIALIZE)).result).toMatchObject({
          protocolVersion: 2,
        });
      }
      const peerHandle = server.clients.v2Handles()[1]!;
      peerHandle.attached.add(SESSION);

      const params = {
        cwd: process.env.HOME!,
        ...(method !== "session/new" ? { sessionId: SESSION } : {}),
      };
      const response = await c.request(method, params);
      expect(response.error).toBeUndefined();
      const result = response.result as { sessionId?: string; availableCommands: unknown[] };
      const sessionId = method === "session/resume" ? SESSION : result.sessionId;
      expect(sessionId).toEqual(expect.any(String));
      const updates = c.sessionUpdates().filter(
        (p) => p.update.sessionUpdate === "available_commands_update",
      );
      expect(updates).toEqual([
        {
          sessionId,
          update: {
            sessionUpdate: "available_commands_update",
            availableCommands: result.availableCommands,
          },
        },
      ]);
      const updateFrame = c.notifications("session/update").find((m) => m.params === updates[0]);
      expect(c.received.indexOf(updateFrame!)).toBeLessThan(c.received.indexOf(response));
      expect(result.availableCommands).toEqual([
        { ...commands[0], type: "command", input: { type: "text", hint: "model name" } },
        { ...commands[1], type: "command" },
        { ...commands[2], type: "command" },
      ]);
      expect(peer.updateKinds()).not.toContain("available_commands_update");
    },
  );
});

describe("v2 session/fork", () => {
  it("forks the whole session, or at a cursor the bridge announced", async () => {
    const { backend, calls } = fakeBackend();
    const server = setup(backend);
    const c = await client(server);
    const whole = await c.request("session/fork", { sessionId: SESSION, cwd: process.env.HOME! });
    expect(whole.result).toMatchObject({ sessionId: "sess_fork" });
    expect(calls.find((x) => x.method === "session/fork")?.params).toMatchObject({
      sessionId: ZSID,
      target: { kind: "latestCheckpoint" },
    });

    const atCursor = await c.request("session/fork", {
      sessionId: SESSION,
      cwd: process.env.HOME!,
      cursorId: "after:msg_1",
    });
    expect(atCursor.result).toMatchObject({ sessionId: "sess_fork" });
    expect(calls.filter((x) => x.method === "session/fork").at(-1)?.params).toMatchObject({
      target: { kind: "message", messageId: "msg_1" },
    });

    const bad = await c.request("session/fork", {
      sessionId: SESSION,
      cwd: process.env.HOME!,
      cursorId: "before:msg_1",
    });
    expect(bad.error).toMatchObject({ code: -32602 });
  });

  it("surfaces the backend's refusal", async () => {
    const { backend } = fakeBackend({ forkError: true });
    const server = setup(backend);
    const c = await client(server);
    const response = await c.request("session/fork", { sessionId: SESSION, cwd: process.env.HOME! });
    expect(response.error).toMatchObject({ code: -32603 });
  });

  it("populates sessionCwds without an extra session/read", async () => {
    const { backend, calls } = fakeBackend();
    const server = setup(backend);
    server.sessionCwds.set(SESSION, "/tmp/source-ws");
    const c = await client(server);
    try {
      const response = await c.request("session/fork", {
        sessionId: SESSION,
        cwd: "/tmp/elsewhere",
      });
      expect(response.result).toMatchObject({ sessionId: "sess_fork" });
      expect(server.sessionCwds.get("sess_fork")).toBe("/tmp/source-ws");
      expect(calls.filter((x) => x.method === "session/read")).toHaveLength(1);
    } finally {
      c.close();
    }
  });

  it("remembers mcpServers in the backend's wire shape", async () => {
    const { backend } = fakeBackend();
    const server = setup(backend);
    server.sessionMcpServers.set(SESSION, [{ name: "source-mcp", command: "source-cmd" }]);
    const c = await client(server);
    try {
      const response = await c.request("session/fork", {
        sessionId: SESSION,
        cwd: "/tmp/elsewhere",
        mcpServers: [
          {
            type: "stdio",
            name: "v2-fork-mcp",
            command: "/usr/bin/fork-cmd",
            env: [{ name: "K", value: "1" }],
          },
        ],
      });
      expect(response.result).toMatchObject({ sessionId: "sess_fork" });
      expect(server.sessionMcpServers.get("sess_fork")).toEqual([
        {
          name: "v2-fork-mcp",
          command: "/usr/bin/fork-cmd",
          args: [],
          env: [{ name: "K", value: "1" }],
        },
      ]);
    } finally {
      c.close();
    }
  });

  it("rejects a transport the backend has no field for, before forking", async () => {
    const { backend, calls } = fakeBackend();
    const server = setup(backend);
    const c = await client(server);
    try {
      const response = await c.request("session/fork", {
        sessionId: SESSION,
        cwd: "/tmp/elsewhere",
        // The V2 schema passes an unknown transport through; the backend's
        // strict one has no field for it (#457).
        mcpServers: [{ type: "_custom", name: "custom-mcp", endpoint: "custom://local" }],
      });
      expect(response.error).toMatchObject({ code: -32602 });
      expect(response.error?.message).toContain("mcpServers.0");
      expect(calls.filter((x) => x.method === "session/fork")).toEqual([]);
      expect(server.sessionMcpServers.has("sess_fork")).toBe(false);
    } finally {
      c.close();
    }
  });
});
