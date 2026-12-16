/**
 * V2 face private surface (ADR-0039 §4.5): the prompt queue, turn summaries,
 * draft completion, the selection side chat, streaming tool arguments, and
 * MCP authorization through URL elicitation.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ZcodeBackend } from "../src/backend/client.js";
import { EventTranslator } from "../src/translators/event-translator.js";
import { ZcodeAcpServer } from "../src/server.js";
import {
  clearV4ConversationState,
  conversationOf,
  nudgeV4QueueDrain,
  releaseV4Conversation,
  resetV4TrackerForTests,
} from "../src/v2/queue.js";
import { resetToolsForTests, v4ObservationForTests } from "../src/v2/tools.js";
import { connectV2 } from "./v2-helpers.js";

// The bridge opens the OAuth URL in its own browser when no client takes the
// URL form. Record the launch instead of reaching the developer's `open`.
const { localOpens } = vi.hoisted(() => ({ localOpens: [] as string[] }));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: (cmd: string, args: string[]) => {
      localOpens.push(args.at(-1) ?? cmd);
      return { on: () => undefined, unref: () => undefined };
    },
  };
});

const SESSION = "sess_v2";
const ZSID = "zs_v2";

interface FakeOptions {
  /** Answers for backend RPCs by method (params in, result out). */
  answers?: Record<string, (params: Record<string, unknown>) => unknown>;
  /** Results `mcp/list` returns, in call order (last one repeats). */
  mcp?: unknown[];
  /** Runs when the topic subscribe is answered (a test pushes frames from here). */
  onSubscribe?: (backend: ZcodeBackend) => void;
}

function fakeBackend(opts: FakeOptions = {}) {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  let mcpCalls = 0;
  const backend = {
    isDead: false,
    request: async (_id: number, method: string, params: Record<string, unknown> = {}) => {
      calls.push({ method, params });
      if (method === "mcp/list") {
        const list = opts.mcp ?? [];
        return { result: list[Math.min(mcpCalls++, list.length - 1)] ?? {} };
      }
      if (method === "v4/conversation/subscribe") opts.onSubscribe?.(backend);
      const answer = opts.answers?.[method]?.(params);
      // An answer shaped `{error}` is a backend error (the fake has no schema layer).
      if (answer && typeof answer === "object" && "error" in answer)
        return { error: (answer as { error: { message: string } }).error };
      return { result: answer ?? {} };
    },
    send: () => undefined,
    pollServerRequests: () => [],
    registerEventListener: () => {},
    unregisterEventListener: () => {},
  } as unknown as ZcodeBackend;
  return { backend, calls };
}

async function setup(opts: FakeOptions = {}, caps: Record<string, unknown> = {}) {
  const fake = fakeBackend(opts);
  const server = new ZcodeAcpServer();
  server.backend = fake.backend;
  server.registerSession(SESSION, ZSID);
  server.markBackendLoaded(SESSION);
  const client = await connectV2(server, caps);
  server.clients.v2Handles()[0]!.attached.add(SESSION);
  return { server, client, ...fake };
}

/** A snapshot frame for the session's topic (what a subscribe delivers first). */
function snapshot(extra: Record<string, unknown>) {
  return {
    frame: {
      topic: `conversation/${ZSID}`,
      payload: {
        kind: "snapshot",
        snapshot: { sessionId: ZSID, logEpoch: "e1", revision: 3, ...extra },
      },
    },
  };
}

function patchFrame(patch: Record<string, unknown>) {
  return {
    frame: {
      topic: `conversation/${ZSID}`,
      payload: { kind: "deltas", deltas: [{ op: "state.updated", patch }] },
    },
  };
}

beforeEach(() => vi.stubEnv("ZCODE_ACP_LANG", "en"));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  resetV4TrackerForTests();
  resetToolsForTests();
});

describe("v2 queue surface", () => {
  it("reads the queue view, runs queue commands with the CAS watermark, and pushes changes", async () => {
    const topicSnapshot = snapshot({
      queue: { items: [{ queueItemId: "q1", text: "first" }], autoDrain: true },
      inputRouting: { mode: "enqueue" },
      config: { followupMode: "queue" },
    });
    const { server, client, calls } = await setup({
      onSubscribe: (b) => b.onV4Frame?.(topicSnapshot),
      answers: {
        "v4/command": (p) => ({
          commandId: p.commandId,
          status: "accepted",
          revisionAtDecision: p.baseRevision ?? 0,
          result: { type: "ack" },
        }),
      },
    });
    server.wireBackendHooks(server.backend!);
    const view = await client.request("_zcode/queue/get", { sessionId: SESSION });
    expect((view.result as { view: { queue: unknown } }).view.queue).toEqual({
      items: [{ queueItemId: "q1", text: "first" }],
      autoDrain: true,
    });
    await vi.waitFor(() =>
      expect(client.notifications("_zcode/queue_changed").length).toBeGreaterThan(0),
    );
    const pushed = client.notifications("_zcode/queue_changed").at(-1)?.params as Record<
      string,
      unknown
    >;
    expect(pushed).toMatchObject({ sessionId: SESSION, followupMode: "queue", revision: 3 });
    expect((pushed.queue as { items: unknown[] }).items).toHaveLength(1);

    const mode = await client.request("_zcode/queue/setMode", {
      sessionId: SESSION,
      mode: "guide",
    });
    expect(mode.error).toBeUndefined();
    const sent = calls.find((c) => c.method === "v4/command");
    expect(sent?.params).toMatchObject({
      type: "setFollowupMode",
      payload: { mode: "guide" },
      baseRevision: 3,
      baseLogEpoch: "e1",
    });

    // A queue patch upstream reaches the client as a push.
    const before = client.notifications("_zcode/queue_changed").length;
    server.backend!.onV4Frame?.(patchFrame({ queue: { items: [], autoDrain: true }, revision: 4 }));
    await vi.waitFor(() =>
      expect(client.notifications("_zcode/queue_changed").length).toBeGreaterThan(before),
    );
  });

  it("carries a command rejection to the client", async () => {
    const { server, client } = await setup({
      onSubscribe: (b) => b.onV4Frame?.(snapshot({})),
      answers: {
        "v4/command": (p) => ({
          commandId: p.commandId,
          status: "failed",
          reasonCode: "guard.queueItemNotFound",
          message: "no such item",
        }),
      },
    });
    server.wireBackendHooks(server.backend!);
    const response = await client.request("_zcode/queue/delete", {
      sessionId: SESSION,
      queueItemId: "q_x",
    });
    expect(response.error).toMatchObject({
      data: { type: "zcode_command_rejected", reasonCode: "guard.queueItemNotFound" },
    });
  });

  it("answers a queue command on a session whose state is not known yet with -32602", async () => {
    // No snapshot ever arrives: the command waits for the topic (2s), then
    // says so instead of sending upstream a CAS command without a watermark
    // (observed live: setAutoDrain right after session/new came back as the
    // backend's own "CAS commands require baseRevision and baseLogEpoch").
    const { client, calls } = await setup();
    await client.send({
      jsonrpc: "2.0",
      id: 999,
      method: "_zcode/queue/setAutoDrain",
      params: { sessionId: SESSION, autoDrain: false },
    });
    await vi.waitFor(
      () => expect(client.received.some((m) => m.id === 999)).toBe(true),
      { timeout: 4_000 },
    );
    const response = client.received.find((m) => m.id === 999)!;
    expect(response.error).toMatchObject({ code: -32602 });
    expect(calls.some((c) => c.method === "v4/command")).toBe(false);
  });

  it("freezes a queued item for in-place editing, and answers a noop release as the state it asked for", async () => {
    const { server, client, calls } = await setup({
      onSubscribe: (b) => b.onV4Frame?.(snapshot({})),
      answers: {
        "v4/command": (p) =>
          p.type === "releaseQueueItemEdit"
            ? { commandId: p.commandId, status: "noop", reasonCode: "queue.editLockMissing" }
            : { commandId: p.commandId, status: "accepted", revisionAtDecision: 0 },
      },
    });
    server.wireBackendHooks(server.backend!);
    const lock = await client.request("_zcode/queue/lockEdit", {
      sessionId: SESSION,
      queueItemId: "q1",
      editorId: "editor_1",
    });
    expect(lock.error).toBeUndefined();
    expect(calls.find((c) => c.method === "v4/command")?.params).toMatchObject({
      type: "lockQueueItemEdit",
      payload: { queueItemId: "q1", editorId: "editor_1" },
    });

    // Releasing a lock that is already gone is not a failure: the ack says
    // noop and the client reads the reason off it.
    const release = await client.request("_zcode/queue/releaseEdit", {
      sessionId: SESSION,
      queueItemId: "q1",
    });
    expect(release.error).toBeUndefined();
    const result = release.result as {
      ack: { status: string; reasonCode?: string };
      view: unknown;
    };
    expect(result.ack).toMatchObject({ status: "noop", reasonCode: "queue.editLockMissing" });
    // The view is the topic's merged state under the snapshot's watermark.
    expect(result.view).toMatchObject({ revision: 3, logEpoch: "e1" });
  });

  it("pushes a finished turn's file changes from its header row, and keeps it for later reads", async () => {
    const { server, client } = await setup({
      onSubscribe: (b) => b.onV4Frame?.(snapshot({ queue: { items: [], autoDrain: true } })),
    });
    server.wireBackendHooks(server.backend!);
    await client.request("_zcode/queue/get", { sessionId: SESSION });
    server.backend!.onV4Frame?.({
      frame: {
        topic: `conversation/${ZSID}`,
        payload: {
          kind: "deltas",
          deltas: [
            {
              op: "row.upserted",
              row: {
                rowId: 9,
                kind: "turnHeader",
                entityId: "turn_9",
                fileChanges: { additions: 12, deletions: 3, files: 2 },
              },
            },
          ],
        },
      },
    });
    await vi.waitFor(() => expect(client.updateKinds(SESSION)).toContain("_zcode_turn_summary"));
    const summary = client
      .sessionUpdates(SESSION)
      .find((p) => p.update.sessionUpdate === "_zcode_turn_summary");
    expect(summary?.update).toMatchObject({
      rowId: 9,
      entityId: "turn_9",
      fileChanges: { additions: 12, deletions: 3, files: 2 },
    });
    const summaries = () =>
      client.updateKinds(SESSION).filter((k) => k === "_zcode_turn_summary");
    // Upstream upserts a finished turn's header again as its facets settle
    // (three identical copies in one frame, observed live): an unchanged
    // summary is not pushed twice.
    const header = {
      rowId: 9,
      kind: "turnHeader",
      entityId: "turn_9",
      fileChanges: { additions: 12, deletions: 3, files: 2 },
    };
    server.backend!.onV4Frame?.({
      frame: {
        topic: `conversation/${ZSID}`,
        payload: { kind: "deltas", deltas: [1, 2, 3].map(() => ({ op: "row.upserted", row: header })) },
      },
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(summaries()).toHaveLength(1);
    // A real change (the turn's usage settling) is news.
    server.backend!.onV4Frame?.({
      frame: {
        topic: `conversation/${ZSID}`,
        payload: {
          kind: "deltas",
          deltas: [{ op: "row.upserted", row: { ...header, outputTokens: 483 } }],
        },
      },
    });
    await vi.waitFor(() => expect(summaries()).toHaveLength(2));
    // A header without file changes (a turn still running) is no summary.
    server.backend!.onV4Frame?.(patchFrame({ control: { phase: "running" } }));
    const read = await client.request("_zcode/turn_summaries", { sessionId: SESSION });
    expect(read.result).toEqual({
      summaries: [
        {
          rowId: 9,
          entityId: "turn_9",
          fileChanges: { additions: 12, deletions: 3, files: 2 },
          outputTokens: 483,
        },
      ],
    });
  });

  it("reads a re-entering client the turn headers the row window holds, pushing nothing", async () => {
    // Live summaries reach the holders of the moment only: a client that
    // re-enters reads the window back after its transcript.
    const { server, client } = await setup({
      onSubscribe: (b) =>
        b.onV4Frame?.(
          snapshot({
            rows: {
              window: [
                { rowId: 3, kind: "userInput", entityId: "u3" },
                {
                  rowId: 4,
                  kind: "turnHeader",
                  entityId: "u3",
                  turnId: "t1",
                  fileChanges: { additions: 5, deletions: 1, files: 1 },
                  outputTokens: 120,
                },
                { rowId: 7, kind: "turnHeader", entityId: "u7", fileChanges: { files: 1 } },
                // Still running: a header with nothing to summarize yet.
                { rowId: 8, kind: "turnHeader", entityId: "u8" },
              ],
            },
          }),
        ),
    });
    server.wireBackendHooks(server.backend!);
    const read = await client.request("_zcode/turn_summaries", { sessionId: SESSION });
    expect(read.result).toEqual({
      summaries: [
        {
          rowId: 4,
          entityId: "u3",
          turnId: "t1",
          fileChanges: { additions: 5, deletions: 1, files: 1 },
          outputTokens: 120,
        },
        { rowId: 7, entityId: "u7", fileChanges: { files: 1 } },
      ],
    });
    // The snapshot pushes nothing on its own — the transcript is not there yet.
    expect(client.updateKinds(SESSION)).not.toContain("_zcode_turn_summary");
  });
});

describe("v2 automatic queue drain", () => {
  const queued = { items: [{ queueItemId: "q1", text: "next in line" }], autoDrain: true };
  let drainServer: ZcodeAcpServer | undefined;
  afterEach(() => drainServer?.dispose());

  async function setupDrain(extra: Record<string, unknown> = {}) {
    const fixture = await setup({
      onSubscribe: (b) => b.onV4Frame?.(snapshot({ queue: queued, ...extra })),
      answers: {
        "v4/command": (p) => {
          const revision = p.baseRevision as number;
          if (revision === 3) {
            fixture.backend.onV4Frame?.(patchFrame({ revision: 4, logEpoch: "e2" }));
            return { commandId: p.commandId, status: "stale", revisionAtDecision: 4 };
          }
          const { autoDrain } = p.payload as { autoDrain: boolean };
          fixture.backend.onV4Frame?.(
            patchFrame({ revision: revision + 1, queue: { ...queued, autoDrain } }),
          );
          return { commandId: p.commandId, status: "accepted", revisionAtDecision: revision };
        },
      },
    });
    const { server, backend, client, calls } = fixture;
    drainServer = server;
    server.wireBackendHooks(backend);
    await client.request("_zcode/queue/get", { sessionId: SESSION });
    return {
      server,
      backend,
      commands: () => calls.filter((c) => c.method === "v4/command").map((c) => c.params),
    };
  }

  async function startRetry(server: ZcodeAcpServer, opts?: { ignoreForeground: boolean }) {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const done = nudgeV4QueueDrain(server, ZSID, opts);
    // Let the stale ACK be handled and the retry timer be armed.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(vi.getTimerCount()).toBe(1);
    return { done };
  }

  it("preserves a pause from another V2 client during the retry delay", async () => {
    const { server, commands } = await setupDrain();
    const other = await connectV2(server);
    server.clients.v2Handles()[1]!.attached.add(SESSION);
    const { done } = await startRetry(server);

    // TestClient.request polls with vi.waitFor, which advances the fake clock.
    // Send directly so the SDK's pause round trip leaves the retry timer armed.
    await other.send({
      jsonrpc: "2.0",
      id: 999,
      method: "_zcode/queue/setAutoDrain",
      params: { sessionId: SESSION, autoDrain: false },
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(other.received.find((message) => message.id === 999)).toMatchObject({
      result: { ack: { status: "accepted" }, view: { revision: 5, queue: { autoDrain: false } } },
    });
    expect(conversationOf(ZSID)).toMatchObject({ revision: 5, queue: { autoDrain: false } });

    await vi.advanceTimersToNextTimerAsync();
    await done;
    expect(commands()).toMatchObject([
      { type: "setAutoDrain", baseRevision: 3, payload: { autoDrain: true } },
      { type: "setAutoDrain", baseRevision: 4, payload: { autoDrain: false } },
    ]);
    expect(conversationOf(ZSID)).toMatchObject({ revision: 5, queue: { autoDrain: false } });

    vi.useRealTimers();
    const resumed = await other.request("_zcode/queue/setAutoDrain", {
      sessionId: SESSION,
      autoDrain: true,
    });
    expect(resumed.result).toMatchObject({ view: { revision: 6, queue: { autoDrain: true } } });
    expect(commands().at(-1)).toMatchObject({ baseRevision: 5, payload: { autoDrain: true } });
  });

  it.each([
    { phase: "idle", ignoreForeground: false },
    { phase: "running", ignoreForeground: true },
  ])(
    "retries with the latest watermark in phase $phase with ignoreForeground=$ignoreForeground",
    async ({ phase, ignoreForeground }) => {
      const { server, commands } = await setupDrain({ control: { phase } });
      const { done } = await startRetry(server, { ignoreForeground });
      await vi.advanceTimersToNextTimerAsync();
      await done;
      expect(commands()).toMatchObject([
        { baseRevision: 3, baseLogEpoch: "e1" },
        { baseRevision: 4, baseLogEpoch: "e2" },
      ]);
    },
  );

  it.each([
    [
      "the queue empties",
      ({ backend }) => backend.onV4Frame?.(patchFrame({ queue: { ...queued, items: [] } })),
    ],
    ["the tracker is cleared", () => clearV4ConversationState(ZSID)],
    ["the epoch is blank", ({ backend }) => backend.onV4Frame?.(patchFrame({ logEpoch: " " }))],
    [
      "the revision is invalid",
      ({ backend }) => backend.onV4Frame?.(patchFrame({ revision: Number.NaN })),
    ],
    ["a foreign turn begins", ({ server }) => server.foreignActiveTurns.set(ZSID, "new_turn")],
  ] satisfies Array<[string, (fixture: Awaited<ReturnType<typeof setupDrain>>) => void]>)(
    "skips the retry after cancellation when %s",
    async (_label, change) => {
      const fixture = await setupDrain({ control: { phase: "running" } });
      const { done } = await startRetry(fixture.server, { ignoreForeground: true });
      change(fixture);
      await vi.advanceTimersToNextTimerAsync();
      await done;
      expect(fixture.commands()).toHaveLength(1);
    },
  );

  it("rechecks queue eligibility after waiting for the backend on the first attempt", async () => {
    const { server, backend, commands } = await setupDrain({ revision: 0 });
    let ready!: (backend: ZcodeBackend) => void;
    vi.spyOn(server, "ensureBackend").mockReturnValueOnce(
      new Promise<ZcodeBackend>((resolve) => {
        ready = resolve;
      }),
    );
    const done = nudgeV4QueueDrain(server, ZSID);
    backend.onV4Frame?.(patchFrame({ revision: 1, queue: { ...queued, autoDrain: false } }));
    ready(backend);
    await done;
    expect(commands()).toHaveLength(0);
  });

  it("accepts revision zero with a valid epoch", async () => {
    const { server, commands } = await setupDrain({ revision: 0 });
    await nudgeV4QueueDrain(server, ZSID);
    expect(commands()).toMatchObject([{ baseRevision: 0, baseLogEpoch: "e1" }]);
  });
});

describe("v2 change detail and file rewind", () => {
  it("sends the revision watermark with the detail query, refreshing it when upstream calls it stale", async () => {
    // Upstream's gateway is strict: the watermark is required, and must be
    // exactly the current revision — else `proto.staleRevision`.
    const files = {
      files: 1,
      additions: 12,
      deletions: 3,
      state: "active",
      items: [{ path: "src/a.ts", additions: 12, deletions: 3, writeCount: 1, toolNames: ["Edit"], patches: [] }],
    };
    let moved = false;
    const { server, client, calls } = await setup({
      onSubscribe: (b) => b.onV4Frame?.(snapshot({})),
      answers: {
        "v4/conversation/fileChanges": (p) => {
          if (p.baseRevision === 3) {
            // The turn moved on while the query travelled; the next frame lands now.
            if (!moved) {
              moved = true;
              server.backend!.onV4Frame?.(patchFrame({ revision: 4, control: { phase: "idle" } }));
            }
            return { error: { message: "proto.staleRevision" } };
          }
          return files;
        },
      },
    });
    server.wireBackendHooks(server.backend!);
    const response = await client.request("_zcode/rewind/file_changes", {
      sessionId: SESSION,
      rowId: 9,
      entityId: "turn_9",
    });
    expect(response.error).toBeUndefined();
    expect(response.result).toEqual(files);
    const sent = calls.filter((c) => c.method === "v4/conversation/fileChanges");
    expect(sent.map((c) => c.params.baseRevision)).toEqual([3, 4]);
    expect(sent[0]?.params).toMatchObject({
      sessionId: ZSID,
      target: { rowId: 9, entityId: "turn_9" },
      baseLogEpoch: "e1",
    });
  });

  it("answers a query on a session whose state is not known yet with -32602", async () => {
    // No snapshot ever arrives here: the query waits for the topic (2s), then
    // says so instead of sending upstream a query it would reject.
    const { client, calls } = await setup();
    await client.send({
      jsonrpc: "2.0",
      id: 999,
      method: "_zcode/rewind/preview",
      params: { sessionId: SESSION, rowId: 9, entityId: "turn_9" },
    });
    await vi.waitFor(
      () => expect(client.received.some((m) => m.id === 999)).toBe(true),
      { timeout: 4_000 },
    );
    const response = client.received.find((m) => m.id === 999)!;
    expect(response.error).toMatchObject({ code: -32602 });
    expect(calls.some((c) => c.method === "v4/conversation/fileRewindPreview")).toBe(false);
  });
});

describe("v2 draft completion", () => {
  it("forwards the draft with the revision and a request id", async () => {
    const { client, calls } = await setup({
      answers: {
        "v4/conversation/inputPrediction": (p) => ({
          decision: "show",
          candidates: [{ text: " the parser", confidence: 0.9 }],
          topConfidence: 0.9,
          requestId: p.requestId,
        }),
      },
    });
    const response = await client.request("_zcode/input_prediction", {
      sessionId: SESSION,
      draft: "run",
      requestId: "17",
    });
    expect(response.result).toMatchObject({
      decision: "show",
      candidates: [{ text: " the parser" }],
      requestId: "17",
    });
    expect(calls.find((c) => c.method === "v4/conversation/inputPrediction")?.params).toMatchObject(
      {
        sessionId: ZSID,
        draft: "run",
        revision: 0,
        requestId: "17",
      },
    );
  });

  it("keeps ONE prediction in flight per session: a superseded draft never reaches the backend", async () => {
    const { client, backend } = await setup();
    // A slow backend: every prediction settles only when the test says so.
    const inFlight: Array<{ params: Record<string, unknown>; settle: () => void }> = [];
    let live = 0;
    let maxLive = 0;
    const request = backend.request.bind(backend);
    backend.request = (async (id: number, method: string, params: Record<string, unknown> = {}) => {
      if (method !== "v4/conversation/inputPrediction") return request(id, method, params);
      live++;
      maxLive = Math.max(maxLive, live);
      return new Promise((resolve) => {
        inFlight.push({
          params,
          settle: () => {
            live--;
            resolve({ result: { decision: "hide", candidates: [], requestId: params.requestId } });
          },
        });
      });
    }) as typeof backend.request;
    // The app asks after every typing pause and does not wait for the previous ask.
    for (const [i, draft] of ["r", "ru", "run"].entries()) {
      void client.send({
        jsonrpc: "2.0",
        id: 100 + i,
        method: "_zcode/input_prediction",
        params: { sessionId: SESSION, draft, requestId: String(i) },
      });
    }
    await vi.waitFor(() => expect(inFlight.length).toBeGreaterThanOrEqual(1));
    // Every chance for the two later asks to reach the backend.
    await new Promise((r) => setTimeout(r, 50));
    expect(inFlight.map((c) => c.params.draft)).toEqual(["r"]);
    expect(maxLive).toBe(1);

    // The first settles: the drafts that arrived meanwhile collapsed into the
    // newest one, and still only one is in flight.
    inFlight[0]!.settle();
    await vi.waitFor(() => expect(inFlight.length).toBe(2));
    expect(inFlight[1]!.params.draft).toBe("run");
    inFlight[1]!.settle();
    const answers = () => client.received.filter((m) => [100, 101, 102].includes(m.id as number));
    await vi.waitFor(() => expect(answers()).toHaveLength(3));
    expect(maxLive).toBe(1);
    // The newest ask got the backend's own answer.
    expect(answers().find((m) => m.id === 102)?.result).toMatchObject({
      decision: "hide",
      requestId: "2",
    });
  });

  it("offers next-input suggestions to a holder that asked for them once the session is idle", async () => {
    const { server, client } = await setup(
      {
        answers: {
          "v4/conversation/inputPrediction": () => ({
            decision: "show",
            candidates: [{ text: "Summarize the changes", confidence: 0.95 }],
          }),
        },
      },
      { session: { promptSuggestions: {} } },
    );
    const { offerPromptSuggestions } = await import("../src/v2/tools.js");
    await offerPromptSuggestions(server, SESSION);
    const suggestions = client
      .sessionUpdates(SESSION)
      .filter((p) => p.update.sessionUpdate === "prompt_suggestions_update");
    expect(suggestions.at(-1)?.update).toMatchObject({
      suggestions: [{ prompt: [{ type: "text", text: "Summarize the changes" }] }],
    });
  });

  it("skips inputPrediction while foreground work or compaction is active on the backend", async () => {
    const { server, client, calls } = await setup({
      answers: {
        "v4/conversation/inputPrediction": () => ({
          decision: "show",
          candidates: [{ text: "should not run", confidence: 0.9 }],
        }),
      },
    });
    server.pendingTurns.set("req-busy", { zcodeSid: "zs_other", cancelled: false });
    const duringTurn = await client.request("_zcode/input_prediction", {
      sessionId: SESSION,
      draft: "fix",
    });
    expect(duringTurn.result).toMatchObject({ decision: "unavailable", candidates: [] });
    server.pendingTurns.clear();

    server.autoCompactInFlight.add(ZSID);
    const duringCompact = await client.request("_zcode/input_prediction", {
      sessionId: SESSION,
      draft: "fix",
    });
    expect(duringCompact.result).toMatchObject({ decision: "unavailable", candidates: [] });
    server.autoCompactInFlight.clear();

    expect(calls.some((c) => c.method === "v4/conversation/inputPrediction")).toBe(false);
  });
});

describe("v2 selection side chat", () => {
  it("creates the child through the v4 command and answers like a new session", async () => {
    const { server, client, calls } = await setup({
      answers: {
        "v4/command": (p) => ({
          commandId: p.commandId,
          status: "accepted",
          result: { type: "createSelectionSideSession", sessionId: "sess_side" },
        }),
      },
    });
    const response = await client.request("_zcode/side_chat/create", { sessionId: SESSION });
    expect(response.error).toBeUndefined();
    expect(response.result).toMatchObject({
      sessionId: "sess_side",
      _meta: { zcode: { sideChat: true } },
    });
    expect(calls.find((c) => c.method === "v4/command")?.params).toMatchObject({
      sessionId: ZSID,
      type: "createSelectionSideSession",
    });
    expect(server.clients.holdersOf(["sess_side"])).toHaveLength(1);
  });
});

describe("v2 streaming tool arguments", () => {
  it("exposes the accumulated arguments as partial input and clears them when done", async () => {
    const { server, client } = await setup();
    const { dispatchEvent } = await import("../src/handlers/dispatch.js");
    const cx = server.clients.broadcast() as never;
    await dispatchEvent(
      server,
      cx,
      SESSION,
      { kind: "ToolInputDelta", callId: "call_1", text: "", done: false },
      "c",
    );
    await dispatchEvent(
      server,
      cx,
      SESSION,
      { kind: "ToolInputDelta", callId: "call_1", text: '{"path":', done: false },
      "c",
    );
    await new Promise((r) => setTimeout(r, 70));
    await dispatchEvent(
      server,
      cx,
      SESSION,
      { kind: "ToolInputDelta", callId: "call_1", text: '{"path":"/a"}', done: true },
      "c",
    );
    const partials = client
      .sessionUpdates(SESSION)
      .filter((p) => p.update.sessionUpdate === "tool_call_update")
      .map((p) => (p.update._meta as { zcode: { partialInput: unknown } }).zcode.partialInput);
    expect(partials[0]).toBe("");
    expect(partials.at(-1)).toBeNull();
  });

  it("translates the backend's tool_input_* stream", () => {
    const t = new EventTranslator();
    const stream = (kind: string, delta: string) =>
      t.translate({
        type: "model.streaming",
        payload: { kind, delta, toolCallId: "c9" },
      }) as Array<{
        kind: string;
        text: string;
        done: boolean;
      }>;
    expect(stream("tool_input_start", "")[0]).toMatchObject({
      kind: "ToolInputDelta",
      text: "",
      done: false,
    });
    expect(stream("tool_input_delta", '{"a":')[0]).toMatchObject({ text: '{"a":', done: false });
    expect(stream("tool_input_delta", "1}")[0]).toMatchObject({ text: '{"a":1}', done: false });
    expect(stream("tool_input_end", "")[0]).toMatchObject({ text: '{"a":1}', done: true });
  });
});

describe("v2 MCP authorization", () => {
  const waiting = {
    servers: [
      {
        name: "files",
        authorization: {
          type: "OAuth_authorization_code",
          authorizationUrl: "https://example.test/oauth",
        },
      },
    ],
  };
  const done = { servers: [{ name: "files", status: "connected" }] };
  const OAUTH_URL = "https://example.test/oauth";
  /** The bridge gave up on the URL form and opened the browser here. */
  async function openedLocally(client: Awaited<ReturnType<typeof setup>>["client"]) {
    await vi.waitFor(() => expect(localOpens).toContain(OAUTH_URL));
    await vi.waitFor(() => {
      const notices = client.notifications("_zcode/mcp_authorization");
      expect(
        notices.some((n) => (n.params as { openedLocal?: boolean }).openedLocal === true),
      ).toBe(true);
    });
  }

  it("offers the URL to a same-machine client, completes it once the server is authorized, and opens no browser after that", async () => {
    const { server, client } = await setup(
      { mcp: [waiting, done] },
      { elicitation: { url: {} }, _meta: { zcode: { sameMachine: true } } },
    );
    const { checkMcpAuthorization } = await import("../src/v2/tools.js");
    client.autoAnswer = () => ({ action: "accept" });
    // Fake timers from here on: the flow's own clocks (the status poll, the
    // browser fallback) are stepped by hand.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await checkMcpAuthorization(server, SESSION);
    const ask = await vi.waitFor(() => {
      const a = client.asked.find((x) => x.method === "elicitation/create");
      expect(a).toBeDefined();
      return a!;
    });
    expect(ask.params).toMatchObject({ mode: "url", url: OAUTH_URL, sessionId: SESSION });
    // Let the client's accept travel back before the server turns connected.
    for (let i = 0; i < 5; i++) await new Promise<void>((r) => setImmediate(r));
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => {
      const notices = client.notifications("_zcode/mcp_authorization");
      expect(
        notices.some((n) => (n.params as { outcome?: string }).outcome === "completed"),
      ).toBe(true);
    });
    const elicitationId = (ask.params as { elicitationId: string }).elicitationId;
    expect(
      client
        .notifications("elicitation/complete")
        .some((n) => (n.params as { elicitationId: string }).elicitationId === elicitationId),
    ).toBe(true);
    // The client took the URL and the flow is over: ten seconds on, the
    // "nobody answered" fallback must not pop a browser over it.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(localOpens).not.toContain(OAUTH_URL);
  });

  it("never asks a same-machine client that did not declare the URL form, and opens the browser itself", async () => {
    // The phone app has no authorization screen and declares no URL form:
    // it must not be sent one.
    const { server, client } = await setup(
      { mcp: [waiting, done] },
      { _meta: { zcode: { sameMachine: true } } },
    );
    const { checkMcpAuthorization } = await import("../src/v2/tools.js");
    await checkMcpAuthorization(server, SESSION);
    await openedLocally(client);
    expect(client.asked.some((a) => a.method === "elicitation/create")).toBe(false);
  });

  it("never sends the URL form off this machine, whatever the client declared", async () => {
    // The OAuth callback is the backend's loopback: a remote browser cannot
    // finish it, so the URL only opens here.
    const { server, client } = await setup(
      { mcp: [waiting, done] },
      { elicitation: { url: {} }, _meta: { zcode: { sameMachine: false } } },
    );
    const { checkMcpAuthorization } = await import("../src/v2/tools.js");
    await checkMcpAuthorization(server, SESSION);
    await openedLocally(client);
    expect(client.asked.some((a) => a.method === "elicitation/create")).toBe(false);
  });

  it("opens the browser itself once every asked client declines the URL form", async () => {
    const { server, client } = await setup(
      { mcp: [waiting, done] },
      { elicitation: { url: {} }, _meta: { zcode: { sameMachine: true } } },
    );
    const { checkMcpAuthorization } = await import("../src/v2/tools.js");
    client.autoAnswer = () => ({ action: "decline" });
    await checkMcpAuthorization(server, SESSION);
    await vi.waitFor(() =>
      expect(client.asked.some((a) => a.method === "elicitation/create")).toBe(true),
    );
    await openedLocally(client);
    // A decliner never completed the form: no completion notice for it.
    expect(client.notifications("elicitation/complete")).toHaveLength(0);
  });
});

describe("v2 pendingBackgroundWork", () => {
  it("is declared in the V2 capabilities _meta.zcode", async () => {
    const { v2AgentCapabilities } = await import("../src/v2/initialize.js");
    expect(v2AgentCapabilities()._meta?.zcode).toMatchObject({
      pendingBackgroundWork: "_zcode/pendingBackgroundWork",
    });
  });

  it("answers the read-only probe over the V2 face", async () => {
    const { BackgroundTaskListener } = await import("../src/handlers/background-tasks.js");
    const { server, client } = await setup();
    // Outstanding subagent work, tracked exactly as the live listener does.
    const listener = new BackgroundTaskListener(server, ZSID);
    server.backgroundListeners.set(ZSID, listener);
    listener.handleEvent({
      sessionId: ZSID,
      seq: 0,
      type: "session.updated",
      payload: { taskId: "t1", taskKind: "subagent", toolName: "Agent", status: "running" },
    } as never);
    await Promise.resolve();

    const response = await client.request("_zcode/pendingBackgroundWork", {
      sessionId: SESSION,
    });
    expect(response.result).toMatchObject({ subagentsOutstanding: true, count: 1 });
    expect((response.result as { callIds: string[] }).callIds[0]).toMatch(/^bg_/);

    // Strictly read-only: an unknown session answers empty (no materialize).
    const ghost = await client.request("_zcode/pendingBackgroundWork", {
      sessionId: "sess_ghost",
    });
    expect(ghost.result).toEqual({
      subagentsOutstanding: false,
      count: 0,
      callIds: [],
      tasks: [],
    });
  });
});
describe("v4 observation release (0019-B): a closed session leaves nothing behind", () => {
  /** Attach, land a turn header, and return the fixture. */
  async function observeTurnHeader() {
    const { server, backend, client } = await setup({
      // The backend acks every subscribe with a subscription id — without it
      // releaseV4Conversation has nothing to unsubscribe and re-attachment
      // would (wrongly) see the session as still subscribed.
      answers: {
        "v4/conversation/subscribe": () => ({ ack: { subscriptionId: "sub_1" } }),
      },
      onSubscribe: (b) => b.onV4Frame?.(snapshot({ queue: { items: [], autoDrain: true } })),
    });
    server.wireBackendHooks(server.backend!);
    await client.request("_zcode/queue/get", { sessionId: SESSION });
    const header = {
      rowId: 9,
      kind: "turnHeader",
      entityId: "turn_9",
      fileChanges: { additions: 12, deletions: 3, files: 2 },
    };
    backend.onV4Frame?.({
      frame: {
        topic: `conversation/${ZSID}`,
        payload: { kind: "deltas", deltas: [{ op: "row.upserted", row: header }] },
      },
    });
    await vi.waitFor(() => expect(client.updateKinds(SESSION)).toContain("_zcode_turn_summary"));
    expect(v4ObservationForTests(ZSID)).toMatchObject({
      observed: true,
      summaries: [{ rowId: 9, entityId: "turn_9" }],
    });
    return { server, backend, client };
  }

  /**
   * Release, then verify the registries are empty, then re-attach and verify
   * exactly ONE fresh consumer: the release must have unsubscribed the old
   * frame consumer too — a stale registration plus a re-registered one would
   * push every summary twice.
   */
  async function expectReleaseThenCleanReattach(
    release: (fixture: Awaited<ReturnType<typeof observeTurnHeader>>) => Promise<void> | void,
  ) {
    const fixture = await observeTurnHeader();
    const { backend, client } = fixture;

    await release(fixture);

    // The observation is gone: the registry entries and the noted headers
    // with them (a closed session must not keep them resident).
    expect(v4ObservationForTests(ZSID)).toMatchObject({ observed: false, summaries: [] });
    expect(conversationOf(ZSID)).toBeUndefined();

    // Re-entering (the next queue read re-attaches) observes afresh.
    await client.request("_zcode/queue/get", { sessionId: SESSION });
    expect(v4ObservationForTests(ZSID).observed).toBe(true);
    backend.onV4Frame?.({
      frame: {
        topic: `conversation/${ZSID}`,
        payload: {
          kind: "deltas",
          deltas: [
            {
              op: "row.upserted",
              row: {
                rowId: 11,
                kind: "turnHeader",
                entityId: "turn_11",
                fileChanges: { files: 1 },
              },
            },
          ],
        },
      },
    });
    await vi.waitFor(() =>
      expect(client.updateKinds(SESSION).filter((k) => k === "_zcode_turn_summary")).toHaveLength(
        2,
      ),
    );
  }

  it("releaseV4Conversation drops the session's observation and re-observes cleanly", async () => {
    await expectReleaseThenCleanReattach(({ server }) => releaseV4Conversation(server, ZSID));
  }, 10_000);

  it("clearV4ConversationState(zcodeSid) drops the session's observation and re-observes cleanly", async () => {
    await expectReleaseThenCleanReattach(() => clearV4ConversationState(ZSID));
  }, 10_000);

  it("clearV4ConversationState() (backend respawn) drops every session's observation", async () => {
    const fixture = await observeTurnHeader();
    clearV4ConversationState();
    expect(v4ObservationForTests(ZSID)).toMatchObject({ observed: false, summaries: [] });
    // Re-entering observes afresh after the global drop too.
    await fixture.client.request("_zcode/queue/get", { sessionId: SESSION });
    expect(v4ObservationForTests(ZSID).observed).toBe(true);
  }, 10_000);
});
