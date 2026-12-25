/**
 * V2 face: the ACP 2.16.0 standard surfaces — the rewind cursors and
 * `session/rewind`, a foreground shell's terminal output and exit, the
 * loading state, `quota/status` and `session/set_title`.
 *
 * Harness: the real router over an in-memory transport (tests/v2-helpers.ts)
 * on a fake backend whose `session/messages` answers a history the test owns
 * and whose v4 face answers the conversation rows and commands.
 */

import { AgentContext } from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ZcodeEvent, ZcodeMessage } from "../src/backend/types.js";
import { accountUsageStatsViaHub, type UsageStatsResult } from "../src/handlers/account.js";
import { sendSessionUpdate } from "../src/handlers/io.js";
import { fetchMessages } from "../src/handlers/replay.js";
import { pendingRewindOf } from "../src/v2/pending-rewind.js";
import { ZcodeAcpServer } from "../src/server.js";
import { ingestV4Frame, resetV4TrackerForTests } from "../src/v2/queue.js";
import { connect, connectV2, faces, V2_INITIALIZE, type TestClient } from "./v2-helpers.js";

// A whole factory: with importOriginal the quota module was handed the real
// function through the import cycle (as in tests/token-usage.test.ts).
vi.mock("../src/handlers/account.js", () => ({
  accountUsageStats: vi.fn(),
  accountUsageStatsViaHub: vi.fn(),
}));

const SESSION = "sess_v2";
const ZSID = "zs_v2";

/** `capabilities.session.rewind`: the client applies `session_rewound`. */
const REWIND_CAPS = {
  ...V2_INITIALIZE.capabilities,
  session: { ...V2_INITIALIZE.capabilities.session, rewind: {} },
};

type History = Array<{ info: Record<string, unknown>; parts: Array<Record<string, unknown>> }>;

const HISTORY: History = [
  { info: { id: "m1", role: "user" }, parts: [{ type: "text", text: "hello" }] },
  { info: { id: "m2", role: "assistant" }, parts: [{ type: "text", text: "hi" }] },
  { info: { id: "m3", role: "user" }, parts: [{ type: "text", text: "again" }] },
  { info: { id: "m4", role: "assistant" }, parts: [{ type: "text", text: "sure" }] },
];

/** The conversation rows of HISTORY as `v4/conversation/rowsRange` reports them. */
function rows(editable: string[], retryable: string[] = ["m4"]) {
  return {
    rows: [
      {
        rowId: 1,
        entityId: "m1",
        kind: "userInput",
        actions: { canEdit: editable.includes("m1") },
      },
      {
        rowId: 2,
        entityId: "m2",
        kind: "assistantText",
        actions: { canRetry: retryable.includes("m2") },
      },
      {
        rowId: 3,
        entityId: "m3",
        kind: "userInput",
        actions: { canEdit: editable.includes("m3") },
      },
      {
        rowId: 4,
        entityId: "m4",
        kind: "assistantText",
        actions: { canRetry: retryable.includes("m4") },
      },
    ],
    atRevision: 7,
    atLogEpoch: "e1",
  };
}

interface FakeOptions {
  /** The history `session/messages` answers, by the backend session id asked. */
  messages?: (zcodeSid: string) => History;
  /** The user rows `v4/conversation/rowsRange` marks editable. */
  editable?: () => string[];
  /** The assistant rows it marks retryable (the latest reply by default). */
  retryable?: () => string[];
  /** The events of the turn a legacy `session/send` starts. */
  onSend?: (content: string) => ZcodeEvent[];
  /** The events of the replacement turn `editUserQuery` / `retryTurn` starts
   * (an empty text for a retry); null: the backend blocks the edit. */
  edit?: (newText: string) => ZcodeEvent[] | null;
}

function fakeBackend(opts: FakeOptions = {}) {
  const calls: string[] = [];
  const commands: Array<{
    type: string;
    payload: Record<string, unknown>;
    envelope: Record<string, unknown>;
  }> = [];
  const listeners: Array<{ handleEvent: (e: ZcodeEvent) => void }> = [];
  let seq = 0;
  const ev = (type: string, turnId: string, payload: Record<string, unknown> = {}): ZcodeEvent =>
    ({ sessionId: ZSID, seq: ++seq, type, turnId, payload }) as ZcodeEvent;
  const push = (events: ZcodeEvent[]): void => {
    for (const e of events) for (const l of [...listeners]) l.handleEvent(e);
  };
  const backend = {
    isDead: false,
    request: async (_id: number, method: string, params: Record<string, unknown> = {}) => {
      calls.push(method);
      switch (method) {
        case "session/messages":
          return { result: { messages: opts.messages?.(String(params.sessionId)) ?? [] } };
        case "session/read":
          return { result: { projection: { status: "idle", contextUsed: 0 }, settings: {} } };
        case "session/subagents":
          return { error: { code: -32601, message: "Method not found" } };
        case "session/send": {
          push(opts.onSend?.(String(params.content)) ?? []);
          return { result: { accepted: true } };
        }
        case "v4/conversation/subscribe":
          return { result: { ack: { subscriptionId: "sub_1", mode: "snapshot" } } };
        case "v4/conversation/rowsRange":
          return { result: rows(opts.editable?.() ?? [], opts.retryable?.() ?? ["m4"]) };
        case "v4/command": {
          const envelope = params;
          const type = String(envelope.type);
          commands.push({
            type,
            payload: (envelope.payload ?? {}) as Record<string, unknown>,
            envelope,
          });
          if (type === "renameSession") {
            return { result: { commandId: envelope.commandId, status: "accepted" } };
          }
          if (type === "retryTurn") {
            // Upstream answers a retry with the bare accepted ack.
            const events = opts.edit?.("");
            if (!events) throw new Error("a retry must start its turn");
            push(events);
            return { result: { commandId: envelope.commandId, status: "accepted" } };
          }
          if (type === "editUserQuery") {
            const events = opts.edit?.(String(envelope.payload?.["newText"]));
            if (!events) {
              return {
                result: {
                  commandId: envelope.commandId,
                  status: "accepted",
                  result: { type, disposition: "blocked", reasonCode: "guard.actionUnavailable" },
                },
              };
            }
            push(events);
            return {
              result: { commandId: envelope.commandId, status: "accepted", result: { type } },
            };
          }
          return {
            result: { commandId: envelope.commandId, status: "failed", reasonCode: "unhandled" },
          };
        }
        default:
          return { result: {} };
      }
    },
    send: () => {},
    pollServerRequests: () => [],
    requeueServerRequests: () => {},
    sendReply: () => {},
    registerEventListener: (_sid: string, l: { handleEvent: (e: ZcodeEvent) => void }) => {
      listeners.push(l);
    },
    unregisterEventListener: (_sid: string, l: { handleEvent: (e: ZcodeEvent) => void }) => {
      const idx = listeners.indexOf(l);
      if (idx >= 0) listeners.splice(idx, 1);
    },
  } as unknown as ZcodeAcpServer["backend"];
  return { backend, calls, commands, ev };
}

function setup(backend: ZcodeAcpServer["backend"]): ZcodeAcpServer {
  const server = new ZcodeAcpServer();
  server.backend = backend;
  server.registerSession(SESSION, ZSID);
  server.markBackendLoaded(SESSION);
  return server;
}

const RESUME = {
  sessionId: SESSION,
  cwd: process.env.HOME!,
  replayFrom: { type: "start" },
  _meta: { zcode: { limit: 0 } },
};

/** Attach with a replay, and wait for the closing snapshot. */
async function attach(server: ZcodeAcpServer, capabilities: Record<string, unknown>) {
  const client = await connectV2(server, capabilities);
  const response = await client.request("session/resume", RESUME);
  expect(response.error).toBeUndefined();
  await vi.waitFor(() =>
    expect(client.sessionUpdates(SESSION).at(-1)?.update.sessionUpdate).toBe(
      "available_commands_update",
    ),
  );
  return client;
}

const cursorUpdates = (client: TestClient) =>
  client
    .sessionUpdates(SESSION)
    .filter((p) => p.update.sessionUpdate === "cursor_update")
    .map((p) => p.update);

const rewindCursors = (client: TestClient, sessionId: string = SESSION) =>
  client
    .sessionUpdates(sessionId)
    .filter(
      (p) =>
        p.update.sessionUpdate === "cursor_update" &&
        (p.update.capabilities as { rewind?: unknown } | undefined)?.rewind !== undefined,
    )
    .map((p) => p.update);

const idsOf = (messages: ZcodeMessage[]) => messages.map((m) => m.info?.id);

/** Wait for the turn's reply and for the session to settle idle after it. */
async function settled(client: TestClient, reply: string) {
  await vi.waitFor(() => {
    const updates = client.sessionUpdates(SESSION).map((p) => p.update);
    const chunks = updates.filter((u) => u.sessionUpdate === "agent_message_chunk");
    expect(JSON.stringify(chunks.map((c) => c.content))).toContain(reply);
    expect(stateTrail(client).at(-1)).toBe("idle");
  });
}

/** The states the snapshots reported so far, in order. */
function stateTrail(client: TestClient): unknown[] {
  return client
    .sessionUpdates(SESSION)
    .filter((p) => p.update.sessionUpdate === "state_update")
    .map((p) => p.update.state);
}

beforeEach(() => vi.stubEnv("ZCODE_ACP_LANG", "en"));
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  resetV4TrackerForTests();
});

describe("v2 rewind cursors", () => {
  it("closes a replay with the newest user message's cursor, to a connection that declared rewind", async () => {
    const fake = fakeBackend({ messages: () => HISTORY });
    const server = setup(fake.backend);
    const client = await attach(server, REWIND_CAPS);
    // A connection without the capability is never offered a rewind.
    const plain = await attach(server, V2_INITIALIZE.capabilities);

    const kinds = client.updateKinds(SESSION);
    const completeAt = kinds.indexOf("replay_complete");
    expect(kinds[completeAt - 1]).toBe("cursor_update");
    expect(rewindCursors(client)).toEqual([
      {
        sessionUpdate: "cursor_update",
        cursorId: "before:m3",
        anchor: { type: "user_message", messageId: "m3", position: "before" },
        capabilities: { rewind: {} },
      },
    ]);
    // Every user row keeps its fork cursor.
    expect(cursorUpdates(client).map((u) => u.cursorId)).toEqual([
      "after:m1",
      "after:m3",
      "before:m3",
    ]);
    expect(rewindCursors(plain)).toEqual([]);
    expect(cursorUpdates(plain).map((u) => u.cursorId)).toEqual(["after:m1", "after:m3"]);
  });

  it("closes a state-only attach with the cursor too: a kept view learns it again", async () => {
    const fake = fakeBackend({ messages: () => HISTORY });
    const server = setup(fake.backend);
    const client = await connectV2(server, REWIND_CAPS);
    // No `replayFrom`: the metadata-only reconcile a client runs while it
    // still holds the view. Nothing is replayed.
    const response = await client.request("session/resume", {
      sessionId: SESSION,
      cwd: process.env.HOME!,
      mcpServers: [],
    });
    expect(response.error).toBeUndefined();
    await vi.waitFor(() =>
      expect(client.sessionUpdates(SESSION).at(-1)?.update.sessionUpdate).toBe(
        "available_commands_update",
      ),
    );
    expect(client.updateKinds(SESSION)).not.toContain("user_message_chunk");
    expect(rewindCursors(client)).toEqual([
      {
        sessionUpdate: "cursor_update",
        cursorId: "before:m3",
        anchor: { type: "user_message", messageId: "m3", position: "before" },
        capabilities: { rewind: {} },
      },
    ]);
  });

  it("keeps the rewind cursors of two sessions on one connection apart", async () => {
    const OTHER = "sess_v2_other";
    const otherHistory: History = [
      { info: { id: "n1", role: "user" }, parts: [{ type: "text", text: "one" }] },
      { info: { id: "n2", role: "assistant" }, parts: [{ type: "text", text: "two" }] },
    ];
    const fake = fakeBackend({
      messages: (zcodeSid) => (zcodeSid === ZSID ? HISTORY : otherHistory),
    });
    const server = setup(fake.backend);
    server.registerSession(OTHER, "zs_v2_other");
    server.markBackendLoaded(OTHER);
    const client = await attach(server, REWIND_CAPS);

    const response = await client.request("session/resume", { ...RESUME, sessionId: OTHER });
    expect(response.error).toBeUndefined();
    await vi.waitFor(() =>
      expect(client.sessionUpdates(OTHER).at(-1)?.update.sessionUpdate).toBe(
        "available_commands_update",
      ),
    );
    // Each session keeps its own: the later cursor withdrew nothing of the
    // first session's.
    expect(rewindCursors(client).map((u) => u.cursorId)).toEqual(["before:m3"]);
    expect(rewindCursors(client, OTHER).map((u) => u.cursorId)).toEqual(["before:n1"]);
  });

  it("moves the capability to each new user message", async () => {
    let history = HISTORY;
    const fake = fakeBackend({
      messages: () => history,
      onSend: () => {
        history = [
          ...HISTORY,
          { info: { id: "m5", role: "user" }, parts: [{ type: "text", text: "next" }] },
        ];
        return [
          fake.ev("turn.started", "T8", { messageId: "m5", input: "next" }),
          fake.ev("model.streaming", "T8", {
            kind: "text_delta",
            delta: "ok",
            assistantMessageId: "m6",
          }),
          fake.ev("turn.completed", "T8", { resultType: "success" }),
        ];
      },
    });
    const server = setup(fake.backend);
    const client = await attach(server, REWIND_CAPS);

    const prompt = await client.request("session/prompt", {
      sessionId: SESSION,
      prompt: [{ type: "text", text: "next" }],
    });
    expect(prompt.error).toBeUndefined();
    await settled(client, "ok");
    expect(rewindCursors(client)).toEqual([
      expect.objectContaining({ cursorId: "before:m3", capabilities: { rewind: {} } }),
      { sessionUpdate: "cursor_update", cursorId: "before:m3", capabilities: { rewind: null } },
      expect.objectContaining({ cursorId: "before:m5", capabilities: { rewind: {} } }),
    ]);
    // No edit carried it: the prompt went through the ordinary legacy send.
    expect(fake.calls).toContain("session/send");
    expect(fake.commands.map((c) => c.type)).toEqual([]);
  });
});

describe("v2 session/rewind", () => {
  it("records the cut, tells every holder that applies it, and the next prompt carries the edit", async () => {
    let history: History = HISTORY;
    const fake = fakeBackend({
      messages: () => history,
      editable: () => ["m3"],
      edit: (newText) => {
        history = [
          ...HISTORY.slice(0, 2),
          { info: { id: "m3", role: "user" }, parts: [{ type: "text", text: newText }] },
        ];
        return [
          fake.ev("turn.started", "T9", {
            messageId: "m3",
            input: newText,
            foregroundExecutionId: "fx_9",
          }),
          fake.ev("model.streaming", "T9", {
            kind: "text_delta",
            delta: "redone",
            assistantMessageId: "m6",
          }),
          fake.ev("turn.completed", "T9", {
            resultType: "success",
            usage: { inputTokens: 4, outputTokens: 2, totalTokens: 6 },
          }),
        ];
      },
    });
    const server = setup(fake.backend);
    const client = await attach(server, REWIND_CAPS);
    const other = await connectV2(server, REWIND_CAPS);
    server.clients.attach(server.clients.v2Handles()[1]!, SESSION);
    const plain = await connectV2(server, V2_INITIALIZE.capabilities);
    server.clients.attach(server.clients.v2Handles()[2]!, SESSION);

    const rewind = await client.request("session/rewind", {
      sessionId: SESSION,
      cursorId: "before:m3",
    });
    expect(rewind.result).toEqual({});
    // `session_rewound` reached every holder that applies it, before the answer.
    const rewound = client
      .notifications("session/update")
      .indexOf(
        client
          .notifications("session/update")
          .find(
            (m) =>
              (m.params as { update: { sessionUpdate: string } }).update.sessionUpdate ===
              "session_rewound",
          ),
      );
    expect(rewound).toBeGreaterThanOrEqual(0);
    expect(rewound).toBeLessThan(client.received.indexOf(rewind));
    expect(
      other
        .sessionUpdates(SESSION)
        .filter((p) => p.update.sessionUpdate === "session_rewound")
        .map((p) => p.update),
    ).toEqual([{ sessionUpdate: "session_rewound", cursorId: "before:m3" }]);
    expect(
      plain.sessionUpdates(SESSION).some((p) => p.update.sessionUpdate === "session_rewound"),
    ).toBe(false);
    // Nothing reached the backend yet; the view every reader gets is cut.
    expect(fake.commands).toEqual([]);
    expect(pendingRewindOf(server, ZSID)).toEqual({
      messageId: "m3",
      cursorId: "before:m3",
      text: "again",
      retry: "m4",
    });
    expect(idsOf(await fetchMessages(server, ZSID))).toEqual(["m1", "m2"]);

    // The session's model is cached, as every resume flight leaves it.
    server.modelCache.set(ZSID, "zai/glm-5.4");
    const prompt = await client.request("session/prompt", {
      sessionId: SESSION,
      prompt: [{ type: "text", text: "edited" }],
    });
    expect(prompt.error).toBeUndefined();
    await settled(client, "redone");
    expect(fake.calls).not.toContain("session/send");
    expect(fake.commands.map((c) => c.type)).toEqual(["editUserQuery"]);
    expect(fake.commands[0]).toMatchObject({
      payload: {
        target: { rowId: 3, entityId: "m3" },
        newText: "edited",
        workspaceMode: "preserve",
      },
      envelope: { sessionId: ZSID, baseRevision: 7, baseLogEpoch: "e1" },
    });
    // The replacement turn is this prompt's: its message, its reply, its
    // tokens, its end.
    const kinds = client.updateKinds(SESSION).filter((k) => k !== "prompt_suggestions_update");
    const startedAt = kinds.indexOf("user_message");
    expect(kinds.slice(startedAt)).toEqual([
      "user_message",
      "cursor_update",
      "cursor_update",
      "agent_message_chunk",
      "token_usage",
      "usage_update",
      "state_update",
    ]);
    expect(client.sessionUpdates(SESSION)[startedAt]?.update).toMatchObject({
      messageId: "m3",
      content: [{ type: "text", text: "edited" }],
    });
    expect(rewindCursors(client).at(-1)).toMatchObject({
      cursorId: "before:m3",
      capabilities: { rewind: {} },
    });
    // The cut is spent with the edit.
    expect(pendingRewindOf(server, ZSID)).toBeUndefined();
    expect(idsOf(await fetchMessages(server, ZSID))).toEqual(["m1", "m2", "m3"]);
  });

  it("sends the regenerate as the reply's retry: a prompt carrying the rewound message's own text", async () => {
    // The standard has no regenerate: the client rewinds before its message
    // and prompts the same text again. The backend then re-runs the turn
    // with its original input — attachments included — instead of editing.
    const fake = fakeBackend({
      messages: () => HISTORY,
      editable: () => ["m3"],
      edit: () => [
        fake.ev("turn.started", "T9", {
          messageId: "m5",
          input: "again",
          foregroundExecutionId: "fx_9",
        }),
        fake.ev("model.streaming", "T9", {
          kind: "text_delta",
          delta: "sure, again",
          assistantMessageId: "m6",
        }),
        fake.ev("turn.completed", "T9", { resultType: "success" }),
      ],
    });
    const server = setup(fake.backend);
    const client = await attach(server, REWIND_CAPS);
    await client.request("session/rewind", { sessionId: SESSION, cursorId: "before:m3" });

    // What the client shows back may differ in surrounding whitespace.
    const prompt = await client.request("session/prompt", {
      sessionId: SESSION,
      prompt: [{ type: "text", text: " again " }],
    });
    expect(prompt.error).toBeUndefined();
    await settled(client, "sure, again");
    expect(fake.calls).not.toContain("session/send");
    expect(fake.commands.map((c) => c.type)).toEqual(["retryTurn"]);
    expect(fake.commands[0]).toMatchObject({
      payload: { target: { rowId: 4, entityId: "m4" } },
      envelope: { sessionId: ZSID, baseRevision: 7, baseLogEpoch: "e1" },
    });
    expect(pendingRewindOf(server, ZSID)).toBeUndefined();
  });

  it("edits where the rewound turn gave no reply to retry", async () => {
    const fake = fakeBackend({
      messages: () => HISTORY,
      editable: () => ["m3"],
      retryable: () => [],
      edit: (newText) => [
        fake.ev("turn.started", "T9", { messageId: "m5", input: newText }),
        fake.ev("model.streaming", "T9", {
          kind: "text_delta",
          delta: "redone",
          assistantMessageId: "m6",
        }),
        fake.ev("turn.completed", "T9", { resultType: "success" }),
      ],
    });
    const server = setup(fake.backend);
    const client = await attach(server, REWIND_CAPS);
    await client.request("session/rewind", { sessionId: SESSION, cursorId: "before:m3" });

    const prompt = await client.request("session/prompt", {
      sessionId: SESSION,
      prompt: [{ type: "text", text: "again" }],
    });
    expect(prompt.error).toBeUndefined();
    await settled(client, "redone");
    expect(fake.commands.map((c) => c.type)).toEqual(["editUserQuery"]);
    expect(fake.commands[0]?.payload).toMatchObject({
      target: { rowId: 3, entityId: "m3" },
      newText: "again",
    });
  });

  it("refuses a cursor that is not the latest user message, and cancels nothing", async () => {
    const fake = fakeBackend({ messages: () => HISTORY });
    const server = setup(fake.backend);
    const client = await attach(server, REWIND_CAPS);

    const older = await client.request("session/rewind", {
      sessionId: SESSION,
      cursorId: "before:m1",
    });
    expect(older.error).toMatchObject({ code: -32602 });
    const fork = await client.request("session/rewind", {
      sessionId: SESSION,
      cursorId: "after:m3",
    });
    expect(fork.error).toMatchObject({ code: -32602 });
    expect(
      client.sessionUpdates(SESSION).some((p) => p.update.sessionUpdate === "session_rewound"),
    ).toBe(false);
    expect(pendingRewindOf(server, ZSID)).toBeUndefined();
    expect(fake.commands).toEqual([]);
  });

  it("fails the prompt with rewindLost when the edit can no longer be made, and keeps nothing pending", async () => {
    // The rows no longer mark the message editable: the conversation moved on
    // after the rewind (a notification turn, another writer).
    let moved = false;
    const fake = fakeBackend({
      messages: () => HISTORY,
      editable: () => (moved ? [] : ["m3"]),
      edit: () => {
        throw new Error("the edit must not be sent");
      },
    });
    const server = setup(fake.backend);
    const client = await attach(server, REWIND_CAPS);
    const rewind = await client.request("session/rewind", {
      sessionId: SESSION,
      cursorId: "before:m3",
    });
    expect(rewind.result).toEqual({});
    moved = true;
    const statesBefore = stateTrail(client).length;

    const prompt = await client.request("session/prompt", {
      sessionId: SESSION,
      prompt: [{ type: "text", text: "edited" }],
    });
    expect(prompt.error).toMatchObject({
      code: -32603,
      data: { type: "zcode_prompt_failed", reasonCode: "rewindLost" },
    });
    expect(fake.calls).not.toContain("session/send");
    expect(fake.commands).toEqual([]);
    expect(pendingRewindOf(server, ZSID)).toBeUndefined();
    expect(idsOf(await fetchMessages(server, ZSID))).toEqual(["m1", "m2", "m3", "m4"]);
    // The failed prompt leaves the session idle, not busy.
    await vi.waitFor(() => expect(stateTrail(client).slice(statesBefore).at(-1)).toBe("idle"));
  });

  it("refuses a prompt with attachments while the edit is pending", async () => {
    const fake = fakeBackend({ messages: () => HISTORY, editable: () => ["m3"] });
    const server = setup(fake.backend);
    const client = await attach(server, REWIND_CAPS);
    await client.request("session/rewind", { sessionId: SESSION, cursorId: "before:m3" });

    const prompt = await client.request("session/prompt", {
      sessionId: SESSION,
      prompt: [
        { type: "text", text: "look" },
        { type: "image", data: "AAEC", mimeType: "image/png" },
      ],
    });
    expect(prompt.error).toMatchObject({
      code: -32603,
      data: { type: "zcode_prompt_failed", reasonCode: "rewindNeedsText" },
    });
    expect(fake.calls).not.toContain("session/send");
    expect(pendingRewindOf(server, ZSID)).toMatchObject({ messageId: "m3" });
  });

  it("keeps a queued item behind the rewind: the stopped turn's drain nudge stands down", async () => {
    // `session/rewind` stops the running turn like a cancel, and a cancelled
    // turn's settle-time nudge drains the queue. Not here: the next prompt
    // carries the edit, and a queued item run first would make it refuse.
    let ev!: ReturnType<typeof fakeBackend>["ev"];
    const fake = fakeBackend({
      messages: () => HISTORY,
      editable: () => ["m3"],
      onSend: () => [
        ev("turn.started", "T12", {
          messageId: "m5",
          input: "next",
          foregroundExecutionId: "fx_12",
        }),
      ],
    });
    ev = fake.ev;
    const server = setup(fake.backend);
    const client = await attach(server, REWIND_CAPS);
    await server.ensureBackgroundListener(ZSID);
    const prompt = await client.request("session/prompt", {
      sessionId: SESSION,
      prompt: [{ type: "text", text: "next" }],
    });
    expect(prompt.error).toBeUndefined();
    // A follow-up waits in the queue with auto-drain on while the turn runs,
    // and the tracker reads a foreground phase (it never drops after a stop).
    ingestV4Frame({
      frame: {
        topic: `conversation/${ZSID}`,
        payload: {
          kind: "snapshot",
          revision: 12,
          snapshot: {
            logEpoch: "ep1",
            control: { phase: "running" },
            queue: { items: [{ queueItemId: "q1", text: "queued follow-up" }], autoDrain: true },
          },
        },
      },
    });
    const rewind = await client.request("session/rewind", {
      sessionId: SESSION,
      cursorId: "before:m3",
    });
    expect(rewind.error).toBeUndefined();
    await vi.waitFor(() =>
      expect([...server.pendingTurns.values()].some((t) => t.zcodeSid === ZSID)).toBe(false),
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(fake.commands.filter((c) => c.type === "setAutoDrain")).toEqual([]);
  });
});

describe("v2 terminal output of a foreground shell", () => {
  it("reports the bytes and the exit on the standard terminal updates", async () => {
    const fake = fakeBackend({ messages: () => HISTORY });
    const server = setup(fake.backend);
    const client = await attach(server, V2_INITIALIZE.capabilities);
    const before = client.sessionUpdates(SESSION).length;

    const output = (data: string) =>
      sendSessionUpdate(server.clients.broadcast() as AgentContext, SESSION, {
        sessionUpdate: "tool_call_update",
        toolCallId: "call_1",
        status: "in_progress",
        _meta: { terminal_output: { terminal_id: "call_1", data } },
      });
    await output("hel");
    await output("lo\n");
    await sendSessionUpdate(server.clients.broadcast() as AgentContext, SESSION, {
      sessionUpdate: "tool_call_update",
      toolCallId: "call_1",
      status: "completed",
      content: [{ type: "terminal", terminalId: "call_1" }],
      _meta: { terminal_exit: { terminal_id: "call_1", exit_code: 3, signal: null } },
    });

    const sent = client
      .sessionUpdates(SESSION)
      .slice(before)
      .map((p) => p.update);
    expect(sent.filter((u) => u.sessionUpdate !== "tool_call_update")).toEqual([
      { sessionUpdate: "terminal_update", terminalId: "call_1" },
      { sessionUpdate: "terminal_output_chunk", terminalId: "call_1", data: "aGVs" },
      { sessionUpdate: "terminal_output_chunk", terminalId: "call_1", data: "bG8K" },
      {
        sessionUpdate: "terminal_update",
        terminalId: "call_1",
        exitStatus: { exitCode: 3 },
        capabilities: null,
      },
    ]);
    // No private terminal carrier rides the tool update any more.
    for (const update of sent) {
      expect(JSON.stringify(update)).not.toContain("terminalOutput");
      expect(JSON.stringify(update)).not.toContain("terminalExit");
    }
  });
});

describe("v2 loading state", () => {
  it("always reads the attach marker as the standard running state", async () => {
    const fake = fakeBackend({ messages: () => HISTORY });
    const server = setup(fake.backend);
    const client = await connectV2(server, V2_INITIALIZE.capabilities);
    await client.request("session/resume", RESUME);
    expect(client.sessionUpdates(SESSION)[0]?.update).toEqual({
      sessionUpdate: "state_update",
      state: "running",
      _meta: { zcode: { loading: { stage: "resume" } } },
    });
  });
});

describe("v2 quota/status", () => {
  const STATS: UsageStatsResult = {
    glm: {
      kind: "success",
      level: "Pro",
      items: [
        {
          key: "token_5h",
          label: "5h",
          usedPercent: 42,
          leftPercent: 58,
          nextResetTime: 1_700_000_000_000,
        },
        {
          key: "mcp",
          label: "MCP",
          usedPercent: 100,
          leftPercent: 0,
          usedCount: 10,
          totalCount: 10,
        },
      ],
    },
    opencode: { kind: "auth_error" },
    ollama: {
      kind: "success",
      windows: [{ key: "weekly", label: "Week", usagePercent: 12.5, resetsAt: 1_700_000_000_000 }],
      usage: { usageUsd: 2.5, creditUsd: 10, window: "30d" },
    },
    zcode: {
      kind: "success",
      planId: "plan-1",
      planName: "BUILD",
      windows: [
        {
          key: "ent-1",
          label: "BUILD · GLM",
          plan: "BUILD",
          model: "GLM",
          modelIds: ["glm"],
          usagePercent: 90,
          usedUnits: 90,
          totalUnits: 100,
          remainingUnits: 10,
          oneTime: true,
        },
      ],
    },
    antigravity: {
      kind: "success",
      groups: [
        {
          name: "Gemini",
          description: "The Gemini models",
          buckets: [{ id: "gemini-weekly", window: "weekly", label: "Week", usagePercent: 5 }],
        },
      ],
    },
  };

  const POOLS = [
    {
      poolId: "glm",
      label: "GLM Coding Plan",
      description: "Pro",
      state: "exhausted",
      meters: [
        {
          meterId: "token_5h",
          label: "5h",
          usedPercent: 42,
          window: "PT5H",
          resetsAt: "2023-11-14T22:13:20.000Z",
          status: "ok",
        },
        {
          meterId: "mcp",
          label: "MCP",
          usedPercent: 100,
          used: 10,
          limit: 10,
          unit: "requests",
          status: "exceeded",
        },
      ],
    },
    {
      poolId: "opencode",
      label: "Opencode Go",
      state: "unavailable",
      description: "sign in required",
      meters: [],
    },
    {
      poolId: "ollama",
      label: "Ollama Cloud",
      state: "available",
      meters: [
        {
          meterId: "weekly",
          label: "Week",
          usedPercent: 12.5,
          window: "P7D",
          resetsAt: "2023-11-14T22:13:20.000Z",
          status: "ok",
        },
        {
          meterId: "spend_30d",
          label: "Spend, last 30 days",
          usedPercent: 25,
          used: 2.5,
          limit: 10,
          unit: "USD",
          window: "P30D",
          status: "ok",
        },
      ],
    },
    {
      poolId: "zcode",
      label: "BUILD",
      description: "plan-1",
      state: "available",
      meters: [
        {
          meterId: "ent-1",
          label: "BUILD · GLM",
          usedPercent: 90,
          used: 90,
          limit: 100,
          remaining: 10,
          unit: "tokens",
          status: "warning",
        },
      ],
    },
    {
      poolId: "antigravity:Gemini",
      label: "Gemini",
      description: "The Gemini models",
      state: "available",
      meters: [{ meterId: "gemini-weekly", label: "Week", usedPercent: 5, status: "ok" }],
    },
  ];

  it("answers the providers as pools and meters, nothing beside the standard", async () => {
    const hub = vi.mocked(accountUsageStatsViaHub).mockResolvedValue(STATS);
    const server = setup(fakeBackend().backend);
    const client = await connectV2(server);

    const response = await client.request("quota/status", {});
    expect(response.error).toBeUndefined();
    expect(hub).toHaveBeenCalledTimes(1);
    expect((response.result as { pools: unknown }).pools).toEqual(POOLS);
    // Ours alone is gone: no private `_meta` rides beside the standard.
    expect(response.result).not.toHaveProperty("_meta");
  });

  it("serves V1 quota/status from the same pools and declares the quota capability", async () => {
    const hub = vi.mocked(accountUsageStatsViaHub).mockResolvedValue(STATS);
    const server = setup(fakeBackend().backend);
    const client = connect(faces(server));
    const initialized = await client.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
    });
    expect(initialized.result).toMatchObject({
      protocolVersion: 1,
      agentCapabilities: { quota: {} },
    });

    const response = await client.request("quota/status", {});
    expect(response.error).toBeUndefined();
    expect(hub).toHaveBeenCalledTimes(1);
    expect((response.result as { pools: unknown }).pools).toEqual(POOLS);
    expect(response.result).not.toHaveProperty("_meta");
  });
});

describe("v2 session/set_title", () => {
  it("renames through the shared path and pushes the title to the holders", async () => {
    const fake = fakeBackend({ messages: () => HISTORY });
    const server = setup(fake.backend);
    const client = await attach(server, V2_INITIALIZE.capabilities);
    const before = client.sessionUpdates(SESSION).length;

    const response = await client.request("session/set_title", {
      sessionId: SESSION,
      title: "  New name\n",
    });
    expect(response.result).toEqual({ title: "New name" });
    expect(fake.commands.map((c) => c.type)).toEqual(["renameSession"]);
    expect(fake.commands[0]?.payload).toEqual({ title: "New name" });
    expect(
      client
        .sessionUpdates(SESSION)
        .slice(before)
        .filter((p) => p.update.sessionUpdate === "session_info_update")
        .map((p) => p.update.title),
    ).toEqual(["New name"]);
  });

  it("answers -32002 for an unknown session and -32602 for a blank title", async () => {
    const fake = fakeBackend({ messages: () => HISTORY });
    const server = setup(fake.backend);
    const client = await connectV2(server);

    const unknown = await client.request("session/set_title", {
      sessionId: "sess_missing",
      title: "New name",
    });
    expect(unknown.error).toMatchObject({ code: -32002, data: { sessionId: "sess_missing" } });
    const blank = await client.request("session/set_title", {
      sessionId: SESSION,
      title: "   ",
    });
    expect(blank.error).toMatchObject({ code: -32602 });
    expect(fake.commands).toEqual([]);
  });
});
