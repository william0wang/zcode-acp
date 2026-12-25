/**
 * The standard usage updates (ACP SDK 2.16.0 rules; handlers/token-usage.ts):
 * one `token_usage` per completed backend turn and the cumulative
 * `usage_update`, on both faces, counted in the 2.16.0 `Usage` convention
 * (cache tokens INSIDE `inputTokens`).
 *
 * Harness: the real router over an in-memory transport (tests/v2-helpers.ts).
 */

import { afterEach, describe, expect, it, vi } from "vitest";

import type { ZcodeEvent } from "../src/backend/types.js";
import { currentModelCached } from "../src/config/model-cache.js";
import { BackgroundTaskListener } from "../src/handlers/background-tasks.js";
import { dispatchEvent } from "../src/handlers/dispatch.js";
import { forgetTokenUsage, noteTurnTokenUsage, toTokenUsage } from "../src/handlers/token-usage.js";
import { ZcodeAcpServer } from "../src/server.js";
import { connect, connectV2, faces, type TestClient } from "./v2-helpers.js";

// The real module imports the dispatcher, which imports the usage module: a
// factory that re-imported the original would hand the usage module the real
// function (the cycle through the mock). The stub answers from the session
// cache alone, which is all these tests seed.
vi.mock("../src/config/model-cache.js", () => ({
  currentModelCached: vi.fn(
    async (server: { modelCache: Map<string, string> }, zcodeSid: string) => {
      const cached = server.modelCache.get(zcodeSid);
      if (!cached) throw new Error("session/read failed");
      return cached;
    },
  ),
  emitInitialUsage: vi.fn(),
  readContextUsed: vi.fn(),
}));

const SESSION = "sess_usage";
const ZSID = "zs_usage";
const MODEL = "zai/glm-5.4";
const OTHER = "zai/glm-5.3";

/** A backend turn's usage block, in the backend's own spelling. */
const TURN = { inputTokens: 120, outputTokens: 30, cacheReadTokens: 100, reasoningTokens: 8 };
/** The same turn as a 2.16.0 `Usage`. */
const USAGE = {
  totalTokens: 150,
  inputTokens: 120,
  outputTokens: 30,
  thoughtTokens: 8,
  cachedReadTokens: 100,
};

function setup(): ZcodeAcpServer {
  const server = new ZcodeAcpServer();
  server.registerSession(SESSION, ZSID);
  server.markBackendLoaded(SESSION);
  server.modelCache.set(ZSID, MODEL);
  return server;
}

/** A V2 connection that holds the test session. */
async function v2Holder(server: ZcodeAcpServer): Promise<TestClient> {
  const client = await connectV2(server);
  server.clients.v2Handles()[0]!.attached.add(SESSION);
  return client;
}

/** A V1 connection that advertised the given `clientCapabilities.session`. */
async function v1Client(
  server: ZcodeAcpServer,
  session: Record<string, unknown>,
): Promise<TestClient> {
  const client = connect(faces(server));
  const response = await client.request("initialize", {
    protocolVersion: 1,
    clientCapabilities: { session },
  });
  expect(response.result).toMatchObject({ protocolVersion: 1 });
  return client;
}

function note(server: ZcodeAcpServer, id: string, usage: Record<string, unknown> | null) {
  return noteTurnTokenUsage(server, SESSION, { id, usage });
}

function updatesOf(client: TestClient, kind: string): Array<Record<string, unknown>> {
  return client
    .sessionUpdates(SESSION)
    .map((p) => p.update)
    .filter((u) => u.sessionUpdate === kind);
}

/** The `usage_update`s that carry a running total. */
function cumulativeOf(client: TestClient): Array<Record<string, unknown>> {
  return updatesOf(client, "usage_update").filter((u) => u.cumulativeUsage !== undefined);
}

afterEach(() => {
  vi.mocked(currentModelCached).mockClear();
});

describe("toTokenUsage", () => {
  it("keeps the backend's cache-inclusive inputTokens and totals the two parts", () => {
    expect(toTokenUsage(TURN)).toEqual(USAGE);
  });

  it("falls back to the backend's total when a part is missing, and reports nothing without one", () => {
    expect(toTokenUsage({ totalTokens: 12 })).toEqual({ totalTokens: 12 });
    expect(toTokenUsage({ inputTokens: 10, outputTokens: 0, totalTokens: 99 })).toEqual({
      totalTokens: 10,
      inputTokens: 10,
      outputTokens: 0,
    });
    // No synthetic totals or zeros from counts the backend did not report.
    expect(toTokenUsage({ inputTokens: 5 })).toBeUndefined();
    expect(toTokenUsage({ outputTokens: 0 })).toBeUndefined();
    expect(toTokenUsage({ cacheReadTokens: 40 })).toBeUndefined();
    expect(toTokenUsage({})).toBeUndefined();
    expect(toTokenUsage(null)).toBeUndefined();
    expect(toTokenUsage({ totalTokens: Number.NaN })).toBeUndefined();
  });
});

describe("token usage updates on the V2 face", () => {
  it("sends token_usage, then the cumulative usage_update, to the session's holders", async () => {
    const server = setup();
    const client = await v2Holder(server);
    const stranger = await connectV2(server);

    await note(server, "t1", TURN);

    expect(client.updateKinds(SESSION)).toEqual(["token_usage", "usage_update"]);
    expect(updatesOf(client, "token_usage")).toEqual([
      { sessionUpdate: "token_usage", usage: USAGE, model: MODEL },
    ]);
    // The split must add up to the total.
    expect(cumulativeOf(client)).toEqual([
      {
        sessionUpdate: "usage_update",
        cumulativeUsage: { ...USAGE, models: [{ model: MODEL, usage: USAGE }] },
      },
    ]);
    // A connection that does not hold the session hears nothing.
    expect(stranger.notifications("session/update")).toHaveLength(0);
  });

  it("reports a backend turn once, whichever path reaches its terminal", async () => {
    const server = setup();
    const client = await v2Holder(server);

    await note(server, "t1", TURN);
    await note(server, "t1", TURN);

    expect(updatesOf(client, "token_usage")).toHaveLength(1);
    expect(cumulativeOf(client)[0]?.cumulativeUsage).toMatchObject({ totalTokens: 150 });
  });

  it("sums the session across turns and splits the total by model", async () => {
    const server = setup();
    const client = await v2Holder(server);

    await note(server, "t1", TURN);
    server.modelCache.set(ZSID, OTHER);
    await note(server, "t2", { inputTokens: 10, outputTokens: 5, cacheReadTokens: 20 });

    // The per-turn update carries that turn alone.
    expect(updatesOf(client, "token_usage")[1]).toMatchObject({
      usage: { totalTokens: 15, inputTokens: 10, outputTokens: 5, cachedReadTokens: 20 },
      model: OTHER,
    });
    const { models, ...total } = cumulativeOf(client)[1]!.cumulativeUsage as Record<
      string,
      unknown
    > & { models: Array<{ usage: { totalTokens: number } }> };
    // A count one turn lacked stays out of the sum.
    expect(total).toEqual({
      totalTokens: 165,
      inputTokens: 130,
      outputTokens: 35,
      cachedReadTokens: 120,
    });
    expect(models).toHaveLength(2);
    expect(models.map((m) => m.usage.totalTokens)).toEqual([150, 15]);
    expect(models.reduce((sum, m) => sum + m.usage.totalTokens, 0)).toBe(165);
  });

  it("leaves the split out once a turn's model stayed unknown", async () => {
    const server = setup();
    const client = await v2Holder(server);
    server.modelCache.delete(ZSID);

    await note(server, "t1", { inputTokens: 10, outputTokens: 5 });
    await note(server, "t2", { inputTokens: 20, outputTokens: 10 });

    expect(updatesOf(client, "token_usage")[0]).not.toHaveProperty("model");
    const cumulative = cumulativeOf(client)[1]!.cumulativeUsage as Record<string, unknown>;
    expect(cumulative).toMatchObject({ totalTokens: 45, inputTokens: 30, outputTokens: 15 });
    expect(cumulative).not.toHaveProperty("models");
  });

  it("sends nothing for a turn without a usage block", async () => {
    const server = setup();
    const client = await v2Holder(server);

    await note(server, "t1", null);
    await note(server, "t2", {});

    expect(client.notifications("session/update")).toHaveLength(0);
  });

  it("starts over once the session retired", async () => {
    const server = setup();
    const client = await v2Holder(server);
    await note(server, "t1", TURN);
    forgetTokenUsage(server, ZSID);

    await note(server, "t2", { inputTokens: 10, outputTokens: 5 });

    expect(cumulativeOf(client)).toHaveLength(2);
    expect(cumulativeOf(client)[1]?.cumulativeUsage).toMatchObject({ totalTokens: 15 });
  });
});

describe("token usage updates on the V1 face", () => {
  it("reach a connection that advertised session.tokenUsage alone, the gauge repeated", async () => {
    const server = setup();
    const optedIn = await v1Client(server, { tokenUsage: {} });
    const silent = await v1Client(server, { compaction: {} });
    // The bridge's own gauge update: V1 still requires both fields on a usage_update.
    await dispatchEvent(
      server,
      server.clients.broadcast(),
      SESSION,
      { kind: "UsageDelta", used: 400, size: 50 },
      "u1",
    );
    const gauge = updatesOf(optedIn, "usage_update")[0];

    await note(server, "t1", TURN);

    await vi.waitFor(() =>
      expect(optedIn.updateKinds(SESSION)).toEqual(["usage_update", "token_usage", "usage_update"]),
    );
    expect(updatesOf(optedIn, "token_usage")).toEqual([
      { sessionUpdate: "token_usage", usage: USAGE, model: MODEL },
    ]);
    expect(cumulativeOf(optedIn)).toEqual([
      {
        sessionUpdate: "usage_update",
        used: gauge?.used,
        size: gauge?.size,
        cumulativeUsage: { ...USAGE, models: [{ model: MODEL, usage: USAGE }] },
      },
    ]);
    // The gauge goes to everyone; the token accounting needs the opt-in.
    expect(silent.updateKinds(SESSION)).toEqual(["usage_update"]);
  });

  it("carry no cumulative usage_update before the bridge published a gauge", async () => {
    const server = setup();
    const client = await v1Client(server, { tokenUsage: {} });

    await note(server, "t1", TURN);

    await vi.waitFor(() => expect(client.updateKinds(SESSION)).toEqual(["token_usage"]));
  });
});

describe("token usage reporting sites", () => {
  it("keeps a turn no loop reports out of token_usage, and waits for a loop that holds the session", async () => {
    const server = setup();
    const client = await v2Holder(server);
    const listener = new BackgroundTaskListener(server, ZSID);
    const terminal = (seq: number, turnId?: string): ZcodeEvent =>
      ({
        sessionId: ZSID,
        seq,
        type: "turn.completed",
        ...(turnId ? { turnId } : {}),
        payload: { resultType: "success", usage: TURN },
      }) as ZcodeEvent;
    const reported = () => cumulativeOf(client).length;
    const perTurn = () => updatesOf(client, "token_usage").length;
    // The delayed report is a timer: record and run it under fake timers, the
    // streams stay real (the sends ride microtasks alone).
    const record = async (event: ZcodeEvent): Promise<void> => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        listener.handleEvent(event);
        await vi.advanceTimersByTimeAsync(5_000);
      } finally {
        vi.useRealTimers();
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    };

    // No turn loop holds the session (the abandoned turn after a bridge-side
    // cancel): the session total moves as the terminal arrives. It is no
    // `token_usage` — a client adds those up per foreground work, and this
    // turn belongs to none.
    listener.handleEvent(terminal(1, "t9"));
    await vi.waitFor(() => expect(reported()).toBe(1));
    expect(perTurn()).toBe(0);

    // A terminal naming no turn cannot be deduplicated: the loop's alone.
    listener.handleEvent(terminal(2));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(reported()).toBe(1);

    // A loop holds the session: the loop that processes the terminal reports
    // the turn in the turn's own order — its `token_usage` included — and that
    // report stands; the delayed one never follows.
    server.pendingTurns.set("pending", { zcodeSid: ZSID } as never);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      listener.handleEvent(terminal(3, "t10"));
      expect(reported()).toBe(1);
      await note(server, "t10", TURN);
      await vi.advanceTimersByTimeAsync(5_000);
    } finally {
      vi.useRealTimers();
    }
    expect(reported()).toBe(2);
    expect(perTurn()).toBe(1);
    await note(server, "t10", TURN);
    expect(reported()).toBe(2);
    expect(perTurn()).toBe(1);

    // A terminal the holding loop never reports (a foreign wake-up turn,
    // compaction's internal turn): the total alone, once the wait has passed.
    await record(terminal(4, "t11"));
    expect(reported()).toBe(3);
    expect(perTurn()).toBe(1);
    expect(cumulativeOf(client).at(-1)?.cumulativeUsage).toMatchObject({ totalTokens: 450 });
  });
});
