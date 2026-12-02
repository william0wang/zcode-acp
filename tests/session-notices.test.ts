/**
 * V1 per-connection session capabilities: `notice` and `compaction_update`
 * reach only the connections that advertised `session.notices` /
 * `session.compaction` at initialize; the others keep the pre-existing form.
 *
 * The gate rests on three pieces, each pinned here: `initialize` records
 * `clientCapabilities.session` PER CONNECTION (keyed by the connection root —
 * the merged copy in `server.clientCapabilities` leaves it out, it was
 * last-wins), the wire path through the SDK's own connection contexts
 * resolves that record, and the status line / compaction lifecycle pick per
 * receiving connection. The both-faces assertions live with the V2 face, in
 * the v2-* test files.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { beginCompaction, failCompaction, settleCompaction } from "../src/handlers/compaction.js";
import { dispatchEvent } from "../src/handlers/dispatch.js";
import type { ClientLike } from "../src/remote/broadcast.js";
import { ZcodeAcpServer } from "../src/server.js";
import { connect, faces, type TestClient } from "./v2-helpers.js";

const SESSION = "sess_v1caps";
const ZSID = "zs_v1caps";

type Update = Record<string, unknown>;

interface Fake {
  cx: ClientLike & { connectionContext: object };
  updates: Update[];
}

/** A registered V1 connection with its own connection root, updates recorded. */
function registerClient(server: ZcodeAcpServer): Fake {
  const updates: Update[] = [];
  const cx = {
    connectionContext: {},
    notify: (method: string, params?: unknown) => {
      if (method === "session/update") {
        updates.push((params as { update: Update }).update);
      }
      return Promise.resolve();
    },
    request: () => Promise.resolve({}),
  };
  server.clients.add(cx);
  return { cx, updates };
}

function fakeClient(server: ZcodeAcpServer, session?: Record<string, unknown>): Fake {
  const client = registerClient(server);
  server.clients.recordSessionCapabilities(client.cx, session);
  return client;
}

/** What a V1 connection sends at `initialize`; `session` is the caps under test. */
function initializeParams(session?: unknown): Record<string, unknown> {
  return {
    protocolVersion: 1,
    clientInfo: { name: "test-client", version: "1" },
    clientCapabilities: { ...(session === undefined ? {} : { session }) },
  };
}

/**
 * Run a V1 `initialize` the way index.ts does: the handler receives a
 * per-request context, NOT the connection-level object the registry holds —
 * only their `connectionContext` (the root) is shared.
 */
async function initialize(
  server: ZcodeAcpServer,
  client: Fake,
  params: Record<string, unknown>,
): Promise<void> {
  const requestContext = {
    connectionContext: client.cx.connectionContext,
    notify: client.cx.notify,
    request: client.cx.request,
  };
  await server.initialize(params as never, requestContext as never);
}

function setup(): ZcodeAcpServer {
  const server = new ZcodeAcpServer();
  server.registerSession(SESSION, ZSID);
  return server;
}

beforeEach(() => vi.stubEnv("ZCODE_ACP_LANG", "en"));
afterEach(() => vi.unstubAllEnvs());

describe("V1 session.notices gate", () => {
  it("sends the turn status line as a notice only to connections that advertised it", async () => {
    const server = setup();
    const plain = fakeClient(server);
    const noticing = fakeClient(server, { notices: {} });

    await dispatchEvent(
      server,
      server.clients.broadcast(),
      SESSION,
      { kind: "TurnInfo", resultType: "error_max_turns" },
      "m1",
    );

    expect(plain.updates).toEqual([
      expect.objectContaining({ sessionUpdate: "agent_message_chunk", messageId: "turninfo_m1" }),
    ]);
    expect(noticing.updates).toEqual([
      expect.objectContaining({ sessionUpdate: "notice", severity: "warning" }),
    ]);
    expect((noticing.updates[0]!.title as string).length).toBeGreaterThan(0);
  });

  it("picks per connection for a direct (non-broadcast) context", async () => {
    const server = setup();
    const noticing = fakeClient(server, { notices: {} });

    await dispatchEvent(
      server,
      noticing.cx as never,
      SESSION,
      { kind: "TurnInfo", resultType: "error_max_turns" },
      "m2",
    );

    expect(noticing.updates.map((u) => u.sessionUpdate)).toEqual(["notice"]);
  });

  it("sends the success line as an info notice, the on/off gate untouched", async () => {
    vi.stubEnv("ZCODE_ACP_SHOW_COMPLETION_STATUS", "1");
    const server = setup();
    const plain = fakeClient(server);
    const noticing = fakeClient(server, { notices: {} });

    await dispatchEvent(
      server,
      server.clients.broadcast(),
      SESSION,
      {
        kind: "TurnInfo",
        resultType: "success",
        cacheStats: { cachedMessages: 2, totalMessages: 4, lastCacheHit: true },
      },
      "m3",
    );

    expect(noticing.updates).toEqual([
      expect.objectContaining({ sessionUpdate: "notice", severity: "info" }),
    ]);
    expect(plain.updates).toEqual([
      expect.objectContaining({ sessionUpdate: "agent_message_chunk", messageId: "turninfo_m3" }),
    ]);
  });

  it("still sends no success line where the status line is off", async () => {
    // No explicit preference ("" = unset) and no martty connection: the
    // editor default. The form change must not turn the line on.
    vi.stubEnv("ZCODE_ACP_SHOW_COMPLETION_STATUS", "");
    const server = setup();
    const plain = fakeClient(server);
    const noticing = fakeClient(server, { notices: {} });

    await dispatchEvent(
      server,
      server.clients.broadcast(),
      SESSION,
      {
        kind: "TurnInfo",
        resultType: "success",
        cacheStats: { cachedMessages: 2, totalMessages: 4, lastCacheHit: true },
      },
      "m3",
    );

    expect(plain.updates).toEqual([]);
    expect(noticing.updates).toEqual([]);
  });
});

describe("V1 session.compaction gate", () => {
  it("sends the compaction lifecycle only to connections that advertised it", async () => {
    const server = setup();
    const plain = fakeClient(server, { notices: {} });
    const compacting = fakeClient(server, { compaction: {} });

    beginCompaction(server, SESSION);
    settleCompaction(server, ZSID, "session_compact_failed");

    await vi.waitFor(() => expect(compacting.updates).toHaveLength(2));
    expect(compacting.updates[0]).toMatchObject({
      sessionUpdate: "compaction_update",
      status: "in_progress",
    });
    expect(compacting.updates[1]).toMatchObject({
      sessionUpdate: "compaction_update",
      status: "failed",
      error: "context was not compressed",
    });
    expect(compacting.updates[0]!.compactionId).toBe(compacting.updates[1]!.compactionId);
    expect(plain.updates).toEqual([]);
  });

  it("settles a completed compaction without an error field", async () => {
    const server = setup();
    const compacting = fakeClient(server, { compaction: {} });

    beginCompaction(server, SESSION);
    settleCompaction(server, ZSID, "session_compacted");

    await vi.waitFor(() => expect(compacting.updates).toHaveLength(2));
    expect(compacting.updates[1]).toEqual({
      sessionUpdate: "compaction_update",
      compactionId: compacting.updates[0]!.compactionId,
      status: "completed",
    });
  });
});

describe("session capabilities are recorded per connection at initialize", () => {
  it("records each connection's `session` capabilities on its own", async () => {
    const server = setup();
    const noticing = registerClient(server);
    const compacting = registerClient(server);
    const bare = registerClient(server);

    await initialize(server, noticing, initializeParams({ notices: {} }));
    await initialize(server, compacting, initializeParams({ compaction: {} }));
    await initialize(server, bare, initializeParams());

    const capsOf = (c: Fake) => [
      server.clients.advertisesSession(c.cx, "notices"),
      server.clients.advertisesSession(c.cx, "compaction"),
    ];
    expect([noticing, compacting, bare].map(capsOf)).toEqual([
      [true, false],
      [false, true],
      [false, false],
    ]);
  });

  it("reads an omitted or `null` capability as not advertised, `{}` as advertised", async () => {
    const server = setup();
    const nulled = registerClient(server);
    const empty = registerClient(server);

    await initialize(server, nulled, initializeParams({ notices: null }));
    await initialize(server, empty, initializeParams({ notices: {} }));

    expect(server.clients.advertisesSession(nulled.cx, "notices")).toBe(false);
    expect(server.clients.advertisesSession(empty.cx, "notices")).toBe(true);
  });

  it("keeps `session` out of the merged capabilities, the rest still unioned", async () => {
    const server = setup();
    const first = registerClient(server);
    const second = registerClient(server);

    await initialize(server, first, {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: true },
        elicitation: { form: {} },
        session: { notices: {} },
      },
    });
    await initialize(server, second, {
      protocolVersion: 1,
      clientCapabilities: { terminal: true, session: { compaction: {} } },
    });

    // A merged `session` was last-wins: after the second initialize it read
    // `compaction`, as if every attached client had advertised it.
    expect(server.clientCapabilities).not.toHaveProperty("session");
    expect(server.clientCapabilities.fs?.readTextFile).toBe(true);
    expect(server.clientCapabilities.terminal).toBe(true);
    expect(server.clientCapabilities.elicitation?.form).toEqual({});
  });
});

describe("V1 initialize over the wire", () => {
  it("gates by what each connection advertised, through the SDK's connection contexts", async () => {
    const server = setup();
    const f = faces(server);
    const advertising: TestClient = connect(f);
    const plain: TestClient = connect(f);
    await advertising.request("initialize", initializeParams({ notices: {}, compaction: {} }));
    await plain.request("initialize", initializeParams());

    await dispatchEvent(
      server,
      server.clients.broadcast(),
      SESSION,
      { kind: "TurnInfo", resultType: "error_max_turns" },
      "m5",
    );
    beginCompaction(server, SESSION);
    settleCompaction(server, ZSID, "session_compact_cancelled");

    await vi.waitFor(() => expect(advertising.sessionUpdates(SESSION)).toHaveLength(3));
    expect(advertising.sessionUpdates(SESSION).map((p) => p.update)).toEqual([
      expect.objectContaining({ sessionUpdate: "notice", severity: "warning" }),
      expect.objectContaining({ sessionUpdate: "compaction_update", status: "in_progress" }),
      expect.objectContaining({ sessionUpdate: "compaction_update", status: "cancelled" }),
    ]);
    expect(plain.sessionUpdates(SESSION).map((p) => p.update)).toEqual([
      expect.objectContaining({
        sessionUpdate: "agent_message_chunk",
        messageId: "turninfo_m5",
      }),
    ]);
  });
});

describe("the lifecycle ends exactly once", () => {
  /** Let queued session sends land before asserting that nothing more arrives. */
  const settleSends = async (): Promise<void> => {
    for (let i = 0; i < 4; i++) await new Promise<void>((r) => setImmediate(r));
  };

  /** The status of every update received, in order. */
  const statusesOf = (updates: Update[]) => updates.map((u) => u.status);

  it("ignores a failure report for a compaction that is no longer current", async () => {
    const server = setup();
    const compacting = fakeClient(server, { compaction: {} });

    const first = beginCompaction(server, SESSION);
    settleCompaction(server, ZSID, "session_compacted");
    const second = beginCompaction(server, SESSION);
    await vi.waitFor(() => expect(compacting.updates).toHaveLength(3));

    // The first attempt's report arrives after a newer compaction began.
    failCompaction(server, SESSION, first, "compact failed: late report");
    await settleSends();
    expect(statusesOf(compacting.updates)).toEqual(["in_progress", "completed", "in_progress"]);

    failCompaction(server, SESSION, second, "compact failed: refused");
    await vi.waitFor(() => expect(compacting.updates).toHaveLength(4));
    expect(compacting.updates[3]).toEqual({
      sessionUpdate: "compaction_update",
      compactionId: second,
      status: "failed",
      error: "compact failed: refused",
    });
  });
});
