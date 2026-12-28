/**
 * V1 face session lifecycle: `session/close`, `session/archive`,
 * `session/unarchive`, `session/set_title` and the archive filter of
 * `session/list` — the official ACP 2.16.0 shapes over the shared cores.
 *
 * Harness: the real protocol router over an in-memory transport
 * (tests/v2-helpers.ts) with a V1 connection on top of a fake backend.
 */

import type * as acp from "@agentclientprotocol/sdk/unstable";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { isArchivedSession, setSessionArchived } from "../src/archive-store.js";
import type { ZcodeBackend } from "../src/backend/client.js";
import { faceOf } from "../src/remote/client-handle.js";
import { setForceSettleMsForTests } from "../src/remote/session-close-endpoint.js";
import { ZcodeAcpServer } from "../src/server.js";
import { connect, faces, type TestClient } from "./v2-helpers.js";

const SESSION = "sess_v1";
const ZSID = "zs_v1";
const WORKSPACE = "/test/project";

interface BackendRow {
  sessionId: string;
  workspace: { workspacePath: string };
  title?: string;
  updatedAt?: number;
}

interface FakeBackend {
  backend: ZcodeBackend;
  requests: Array<{ method: string; params: Record<string, unknown> }>;
  sends: Array<{ method: string; params: Record<string, unknown> }>;
}

function fakeBackend(rows: BackendRow[] = []): FakeBackend {
  const requests: FakeBackend["requests"] = [];
  const sends: FakeBackend["sends"] = [];
  const backend = {
    isDead: false,
    request: async (id: number, method: string, params: Record<string, unknown> = {}) => {
      requests.push({ method, params });
      switch (method) {
        case "session/list":
          return { id, result: { sessions: rows } };
        case "v4/command":
          return {
            id,
            result: { commandId: params.commandId, status: "accepted" },
          };
        default:
          return { id, result: {} };
      }
    },
    send: (method: string, params: Record<string, unknown> = {}) => {
      sends.push({ method, params });
    },
    pollServerRequests: () => [],
    registerEventListener: () => {},
    unregisterEventListener: () => {},
  } as unknown as ZcodeBackend;
  return { backend, requests, sends };
}

function setup(fake: FakeBackend): ZcodeAcpServer {
  const server = new ZcodeAcpServer();
  onTestFinished(() => server.dispose());
  server.backend = fake.backend;
  server.registerSession(SESSION, ZSID);
  server.markBackendLoaded(SESSION);
  return server;
}

/** A V1 connection; also returns its registry entry so tests can attach sessions. */
async function connectV1(
  server: ZcodeAcpServer,
): Promise<{ client: TestClient; connection: unknown }> {
  const client = connect(faces(server));
  const response = await client.request("initialize", {
    protocolVersion: 1,
    clientInfo: { name: "test-editor", version: "1.0.0" },
  });
  expect(response.error).toBeUndefined();
  expect(response.result).toMatchObject({ protocolVersion: 1 });
  const connection = server.clients.snapshot().find((cx) => faceOf(cx) === "v1");
  expect(connection).toBeDefined();
  return { client, connection };
}

beforeEach(() => {
  vi.stubEnv("ZCODE_ACP_LANG", "en");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("V1 initialize capabilities", () => {
  it("declares close, archive and title alongside list and resume", async () => {
    const server = setup(fakeBackend());
    const client = connect(faces(server));
    const response = await client.request("initialize", { protocolVersion: 1 });
    expect(response.error).toBeUndefined();
    expect(response.result).toMatchObject({
      protocolVersion: 1,
      agentCapabilities: {
        sessionCapabilities: {
          list: {},
          resume: {},
          fork: {},
          close: {},
          archive: {},
          title: {},
        },
      },
    });
  });
});

describe("V1 session/close", () => {
  it("cancels the session's work and releases it when no other holder remains", async () => {
    const fake = fakeBackend();
    const server = setup(fake);
    const { client, connection } = await connectV1(server);
    server.clients.attach(connection as never, SESSION);
    server.markSessionActive(SESSION);
    const turn = { zcodeSid: ZSID, acpSid: SESSION, cancelled: false, stopSent: false };
    server.pendingTurns.set("turn-1", turn as never);
    setForceSettleMsForTests(20);

    const response = await client.request("session/close", { sessionId: SESSION });
    expect(response.error).toBeUndefined();
    expect(response.result).toEqual({});

    expect(turn.cancelled).toBe(true);
    expect(fake.sends.map((s) => s.method)).toContain("session/stop");
    expect(fake.sends).toContainEqual({ method: "session/close", params: { sessionId: ZSID } });
    expect(server.clients.holdersOf([SESSION])).toHaveLength(0);
  });

  it("keeps a live turn running when a non-owner alias is closed on the same connection", async () => {
    const fake = fakeBackend();
    const server = setup(fake);
    const { client, connection } = await connectV1(server);
    // A history indexer loading the backend spelling registers a second alias.
    server.registerSession(ZSID, ZSID);
    server.clients.attach(connection as never, SESSION);
    server.clients.attach(connection as never, ZSID);
    server.markSessionActive(SESSION);
    const turn = { zcodeSid: ZSID, acpSid: SESSION, cancelled: false, stopSent: false };
    server.pendingTurns.set("turn-1", turn as never);
    setForceSettleMsForTests(20);

    const response = await client.request("session/close", { sessionId: ZSID });
    expect(response.error).toBeUndefined();
    expect(response.result).toEqual({});

    expect(turn.cancelled).toBe(false);
    expect(fake.sends.map((s) => s.method)).not.toContain("session/stop");
    expect(fake.sends.map((s) => s.method)).not.toContain("session/close");
    expect(server.clients.holdersOf([SESSION])).toHaveLength(1);
    expect(server.clients.holdersOf([ZSID])).toHaveLength(0);
  });

  it("keeps the work when another connection still holds the session", async () => {
    const fake = fakeBackend();
    const server = setup(fake);
    await connectV1(server);
    const { client, connection } = await connectV1(server);
    server.clients.attach(connection as never, SESSION);
    // Another connection holds the same conversation.
    const other = server.clients.snapshot().find((cx) => cx !== connection)!;
    server.clients.attach(other, SESSION);
    server.markSessionActive(SESSION);

    const response = await client.request("session/close", { sessionId: SESSION });
    expect(response.result).toEqual({});
    expect(fake.sends.map((s) => s.method)).not.toContain("session/close");
    expect(server.clients.holdersOf([SESSION])).toHaveLength(1);
  });

  it("succeeds for an unknown session", async () => {
    const fake = fakeBackend();
    const server = setup(fake);
    const { client } = await connectV1(server);

    const response = await client.request("session/close", { sessionId: "sess_unknown" });
    expect(response.error).toBeUndefined();
    expect(response.result).toEqual({});
    expect(fake.sends).toEqual([]);
  });
});

describe("V1 session/archive and session/unarchive", () => {
  it("archives an active session: cancels its work, closes it and sets the flag", async () => {
    const fake = fakeBackend();
    const server = setup(fake);
    const { client, connection } = await connectV1(server);
    server.clients.attach(connection as never, SESSION);
    server.markSessionActive(SESSION);
    const turn = { zcodeSid: ZSID, cancelled: false, stopSent: false };
    server.pendingTurns.set("turn-1", turn as never);
    setForceSettleMsForTests(20);

    const response = await client.request("session/archive", { sessionId: SESSION });
    expect(response.error).toBeUndefined();
    expect(response.result).toEqual({});

    expect(turn.cancelled).toBe(true);
    expect(fake.sends).toContainEqual({ method: "session/close", params: { sessionId: ZSID } });
    expect(isArchivedSession(ZSID)).toBe(true);
    expect(server.clients.holdersOf([SESSION])).toHaveLength(0);
  });

  it("repeats either direction successfully and flips the flag", async () => {
    const fake = fakeBackend();
    const server = setup(fake);
    const { client } = await connectV1(server);

    const first = await client.request("session/archive", { sessionId: SESSION });
    expect(first.error).toBeUndefined();
    expect(first.result).toEqual({});
    expect(isArchivedSession(ZSID)).toBe(true);

    // Archiving an already archived session succeeds.
    const again = await client.request("session/archive", { sessionId: SESSION });
    expect(again.error).toBeUndefined();
    expect(again.result).toEqual({});
    expect(isArchivedSession(ZSID)).toBe(true);

    const unarchived = await client.request("session/unarchive", { sessionId: SESSION });
    expect(unarchived.error).toBeUndefined();
    expect(unarchived.result).toEqual({});
    expect(isArchivedSession(ZSID)).toBe(false);

    // Unarchiving a session that is not archived succeeds.
    const unarchivedAgain = await client.request("session/unarchive", { sessionId: SESSION });
    expect(unarchivedAgain.error).toBeUndefined();
    expect(unarchivedAgain.result).toEqual({});
  });

  it("answers -32002 with data.sessionId for an unknown session", async () => {
    const server = setup(fakeBackend());
    const { client } = await connectV1(server);

    const archive = await client.request("session/archive", { sessionId: "sess_missing" });
    expect(archive.error).toMatchObject({ code: -32002, data: { sessionId: "sess_missing" } });

    const unarchive = await client.request("session/unarchive", { sessionId: "sess_missing" });
    expect(unarchive.error).toMatchObject({ code: -32002, data: { sessionId: "sess_missing" } });
    expect(isArchivedSession("sess_missing")).toBe(false);
  });
});

describe("V1 session/set_title", () => {
  it("renames a session this connection does not hold and returns the stored title", async () => {
    const fake = fakeBackend();
    const server = setup(fake);
    const { client } = await connectV1(server);

    const response = await client.request("session/set_title", {
      sessionId: SESSION,
      title: "  New name\n",
    });
    expect(response.error).toBeUndefined();
    expect(response.result).toEqual({ title: "New name" });
    expect(server.sessionTitles.get(SESSION)).toBe("New name");
    expect(fake.requests).toContainEqual({
      method: "v4/command",
      params: expect.objectContaining({
        sessionId: ZSID,
        type: "renameSession",
        payload: { title: "New name" },
      }),
    });
  });

  it("answers -32002 with data.sessionId for an unknown session and -32602 for a blank title", async () => {
    const fake = fakeBackend();
    const server = setup(fake);
    const { client } = await connectV1(server);

    const unknown = await client.request("session/set_title", {
      sessionId: "sess_missing",
      title: "New name",
    });
    expect(unknown.error).toMatchObject({ code: -32002, data: { sessionId: "sess_missing" } });

    const blank = await client.request("session/set_title", { sessionId: SESSION, title: "   " });
    expect(blank.error).toMatchObject({ code: -32602 });
    expect(fake.requests).toEqual([]);
  });
});

describe("V1 session/list archive filter", () => {
  const rows: BackendRow[] = [
    { sessionId: "sid-01", workspace: { workspacePath: WORKSPACE }, updatedAt: 3_000 },
    { sessionId: "sid-02", workspace: { workspacePath: WORKSPACE }, updatedAt: 2_000 },
    { sessionId: "sid-03", workspace: { workspacePath: WORKSPACE }, updatedAt: 1_000 },
  ];

  async function list(server: ZcodeAcpServer, params: Record<string, unknown>) {
    const { client } = await connectV1(server);
    return client.request("session/list", { cwd: WORKSPACE, ...params });
  }

  beforeEach(async () => {
    await setSessionArchived("sid-01", true);
  });

  it("defaults to exclude and flags every row with archived", async () => {
    const server = setup(fakeBackend(rows));
    for (const params of [{}, { archived: "exclude" }, { archived: null }]) {
      const response = await list(server, params);
      expect(response.error).toBeUndefined();
      const sessions = (response.result as acp.ListSessionsResponse).sessions as Array<
        acp.SessionInfo & { archived: boolean }
      >;
      expect(sessions.map((s) => [s.sessionId, s.archived])).toEqual([
        ["sid-02", false],
        ["sid-03", false],
      ]);
    }
  });

  it("includes archived rows for include and only archived rows for only", async () => {
    const server = setup(fakeBackend(rows));

    const included = await list(server, { archived: "include" });
    expect(included.error).toBeUndefined();
    const all = (included.result as acp.ListSessionsResponse).sessions as Array<
      acp.SessionInfo & { archived: boolean }
    >;
    expect(all.map((s) => [s.sessionId, s.archived])).toEqual([
      ["sid-01", true],
      ["sid-02", false],
      ["sid-03", false],
    ]);

    const only = await list(server, { archived: "only" });
    expect(only.error).toBeUndefined();
    const archivedRows = (only.result as acp.ListSessionsResponse).sessions as Array<
      acp.SessionInfo & { archived: boolean }
    >;
    expect(archivedRows.map((s) => [s.sessionId, s.archived])).toEqual([["sid-01", true]]);
  });

  it("rejects an unknown archive filter value with -32602", async () => {
    const server = setup(fakeBackend(rows));
    const { client } = await connectV1(server);
    const response = await client.request("session/list", {
      cwd: WORKSPACE,
      archived: "future-filter",
    });
    expect(response.error).toMatchObject({ code: -32602 });
  });
});
