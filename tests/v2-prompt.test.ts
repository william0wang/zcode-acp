/**
 * V2 face: the session surface over the protocol router (ADR-0039 B5).
 *
 * `session/prompt` answers at insertion with the backend's persisted message
 * id; the turn runs on and the client reads `state_update` snapshots. A
 * running session takes the v4 `sendText` command, a paused queue the same
 * command through the shared pipeline, and a backend-owned turn is picked up
 * by the full turn path instead of text forwarding.
 *
 * Harness: the real router over an in-memory transport (tests/v2-helpers.ts)
 * on top of a fake backend with an event log, modeled on
 * held-prompt-turn.test.ts.
 */

import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ServerRequest, ZcodeBackend } from "../src/backend/client.js";
import type { ZcodeEvent, ZcodeMessage } from "../src/backend/types.js";
import { dispatchEvent } from "../src/handlers/dispatch.js";
import { compact } from "../src/handlers/extensions.js";
import { ensureRealSession, setTurnRateIntervalMsForTests } from "../src/handlers/session.js";
import {
  handleAskUserQuestion,
  resendPendingInteractions,
} from "../src/handlers/server-requests.js";
import { messages } from "../src/i18n.js";
import { isClosedSessionId } from "../src/closed-sessions.js";
import { lookupLazySession } from "../src/lazy-sessions.js";
import { faceOf } from "../src/remote/client-handle.js";
import {
  announceSessionClosed,
  retireSession,
  setForceSettleMsForTests,
} from "../src/remote/session-close-endpoint.js";
import { ZcodeAcpServer } from "../src/server.js";
import { withFileLock } from "../src/settings/file-lock.js";
import { zcodeHomeDir } from "../src/utils.js";
import { lookupPromptKey } from "../src/v2/prompt-keys.js";
import {
  conversationOf,
  hasQueuedInput,
  ingestV4Frame,
  isV4ForegroundActive,
  resetV4TrackerForTests,
  revisionSource,
} from "../src/v2/queue.js";
import {
  projectRequest,
  projectToolCallContent,
  projectUpdate,
  wholeFilePatch,
} from "../src/v2/project.js";
import { noteV2TurnClocks, V2StateStore } from "../src/v2/state.js";
import { connect, connectV2, faces, type TestClient } from "./v2-helpers.js";

// The lazy-create cases open a real `session/new`; on a machine with the
// desktop bundle that response waits for the cold catalog probe, which spawns
// a backend (tests/session-lazy.test.ts stubs it for the same reason).
vi.mock("../src/config/initial-model-catalog.js", () => ({
  probeInitialModelCatalog: vi.fn(async () => null),
}));

const SESSION = "sess_v2";
const ZSID = "zs_v2";

interface V4Reply {
  result?: Record<string, unknown>;
  error?: { code?: number; message: string };
}

interface FakeOptions {
  onCreate?: () => Promise<void>;
  onSetModel?: (model: string) => void;
  onSetMode?: (mode: string) => void;
  settings?: () => Record<string, unknown>;
  beforeSubscribeReply?: () => Promise<void> | undefined;
  beforeSendAck?: () => Promise<void>;
  /** Events pushed synchronously when the prompt's session/send is accepted. */
  onSend?: (content: string, inputId?: string) => ZcodeEvent[];
  messages?: () => ZcodeMessage[];
  /** Backend → bridge requests served once, after the prompt's send is accepted. */
  serverRequests?: ServerRequest[];
  /** Make the legacy session/send answer this error. */
  sendError?: { code: number; message: string };
  /** Answers a v4 command; may push events through the returned `push`. */
  v4?: (
    type: string,
    payload: Record<string, unknown>,
    envelope: Record<string, unknown>,
    push: (e: ZcodeEvent[]) => void,
  ) => V4Reply | Promise<V4Reply>;
}

function fakeBackend(opts: FakeOptions = {}) {
  const calls: string[] = [];
  const sends: string[] = [];
  const v4Commands: Array<{ type: string; payload: Record<string, unknown>; commandId: unknown }> =
    [];
  const log: ZcodeEvent[] = [];
  const listeners: Array<{ handleEvent: (e: ZcodeEvent) => void }> = [];
  const pendingRequests: ServerRequest[] = [];
  const replies: Array<{ id: number; result: unknown }> = [];
  const push = (events: ZcodeEvent[]): void => {
    for (const e of events) {
      log.push(e);
      for (const l of [...listeners]) l.handleEvent(e);
    }
  };
  let seq = 0;
  const ev = (
    type: string,
    turnId: string | undefined,
    payload: Record<string, unknown> = {},
  ): ZcodeEvent =>
    ({
      sessionId: ZSID,
      seq: ++seq,
      type,
      ...(turnId !== undefined ? { turnId } : {}),
      payload,
    }) as ZcodeEvent;
  const backend = {
    isDead: false,
    request: async (_id: number, method: string, params: Record<string, unknown> = {}) => {
      calls.push(method);
      if (method === "session/setModel" && opts.onSetModel) {
        opts.onSetModel((params.model as { modelId: string }).modelId);
        return { result: {} };
      }
      if (method === "session/setMode" && opts.onSetMode) {
        opts.onSetMode(String(params.mode));
        return { result: { settings: opts.settings?.() } };
      }
      switch (method) {
        case "session/create":
          await opts.onCreate?.();
          return { result: { session: { sessionId: ZSID } } };
        case "workspace/updateProviderRegistry":
        case "session/resume":
        case "session/setThoughtLevel":
          return { result: {} };
        case "session/lifecycle/getState":
          return { result: { state: "unloaded" } };
        case "session/subscribe": {
          const holdReply = opts.beforeSubscribeReply?.();
          if (holdReply) await holdReply;
          return {
            result: {
              eventSeq: seq,
              ...(params.afterSeq !== undefined
                ? { events: log.filter((e) => e.seq > (params.afterSeq as number)) }
                : {}),
            },
          };
        }
        case "session/read":
          return {
            result: {
              projection: { status: "idle", contextUsed: 0 },
              settings: opts.settings?.() ?? {},
            },
          };
        case "session/messages":
          return { result: { messages: opts.messages?.() ?? [] } };
        case "session/subagents":
          return { error: { code: -32601, message: "Method not found" } };
        case "session/compact":
          return { result: { compact: { state: "accepted" } } };
        case "session/goal":
          return { error: { message: "backend reader exited" } };
        case "session/send": {
          if (opts.sendError) return { error: opts.sendError };
          if (opts.beforeSendAck) await opts.beforeSendAck();
          pendingRequests.push(...(opts.serverRequests ?? []));
          if (opts.onSend)
            push(
              opts.onSend(
                params.content as string,
                typeof params.inputId === "string" ? params.inputId : undefined,
              ),
            );
          return { result: { accepted: true } };
        }
        case "v4/conversation/subscribe":
          return { result: { ack: { subscriptionId: "sub_1", mode: "snapshot" } } };
        case "v4/command": {
          const envelope = params;
          const type = String(envelope.type);
          v4Commands.push({
            type,
            payload: (envelope.payload ?? {}) as Record<string, unknown>,
            commandId: envelope.commandId,
          });
          return (
            opts.v4?.(
              type,
              (envelope.payload ?? {}) as Record<string, unknown>,
              envelope,
              push,
            ) ?? {
              result: { commandId: envelope.commandId, status: "failed", reasonCode: "unhandled" },
            }
          );
        }
        default:
          return { error: { message: `unhandled ${method}` } };
      }
    },
    send: (method: string) => sends.push(method),
    pollServerRequests: () => pendingRequests.splice(0),
    requeueServerRequests: (reqs: ServerRequest[]) => pendingRequests.unshift(...reqs),
    sendReply: (id: number, result: unknown) => replies.push({ id, result }),
    registerEventListener: (_sid: string, l: { handleEvent: (e: ZcodeEvent) => void }) => {
      listeners.push(l);
    },
    unregisterEventListener: (_sid: string, l: { handleEvent: (e: ZcodeEvent) => void }) => {
      const idx = listeners.indexOf(l);
      if (idx >= 0) listeners.splice(idx, 1);
    },
  } as unknown as ZcodeBackend;
  return {
    backend,
    calls,
    sends,
    v4Commands,
    replies,
    push,
    ev,
    listenerCount: () => listeners.length,
  };
}

function setup(backend: ZcodeAcpServer["backend"]): ZcodeAcpServer {
  const server = new ZcodeAcpServer();
  server.backend = backend;
  server.registerSession(SESSION, ZSID);
  server.markBackendLoaded(SESSION);
  return server;
}

/** A V2 connection that holds the test session. */
async function attachedClient(server: ZcodeAcpServer): Promise<TestClient> {
  const client = await connectV2(server);
  server.clients.v2Handles()[0]!.attached.add(SESSION);
  return client;
}

/** One ordinary backend turn: started (with the persisted message id), a reply, completed. */
function plainTurn(
  ev: ReturnType<typeof fakeBackend>["ev"],
  text = "hello reply",
  input = "hello",
  turnId = "T1",
): ZcodeEvent[] {
  return [
    ev("turn.started", turnId, { messageId: "msg_1", input, foregroundExecutionId: "fx_1" }),
    ev("model.streaming", turnId, { kind: "text_delta", delta: text, assistantMessageId: "m_a" }),
    ev("turn.completed", turnId, {
      resultType: "success",
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    }),
  ];
}

function hold() {
  let release!: () => void;
  const untilReleased = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { untilReleased, release };
}

/** Write a prompt while the backend is gated. Start polling only after release. */
async function sendPrompt(client: TestClient, id: number, params: Record<string, unknown>) {
  await client.send({ jsonrpc: "2.0", id, method: "session/prompt", params });
  return () =>
    vi.waitFor(
      () => {
        const response = client.received.find((message) => message.id === id);
        expect(response).toBeDefined();
        return response!;
      },
      { timeout: 5_000 },
    );
}

function queueAccepted(envelope: Record<string, unknown>): V4Reply {
  return {
    result: {
      commandId: envelope.commandId,
      status: "accepted",
      result: { type: "inputAccepted", delivery: "queue", inputId: envelope.commandId },
    },
  };
}

beforeEach(() => {
  vi.stubEnv("ZCODE_ACP_LANG", "en");
});

afterEach(() => {
  setForceSettleMsForTests(3_000);
  vi.unstubAllEnvs();
  resetV4TrackerForTests();
});

describe("v2 session/prompt on an idle session", () => {
  it.each([
    { live: "LocalToolSearch", stored: "ToolSearch", terminal: "success" },
    { live: "DeferredToolCall", stored: "DeferredMutation", terminal: "success" },
    { live: "DeferredToolCall", stored: "DeferredMutation", terminal: "failed" },
    { live: "DeferredToolCall", stored: "DeferredMutation", terminal: "cancelled" },
    { live: "DeferredToolCall", stored: "DeferredToolCall", terminal: "success" },
  ])("reconciles $live to $stored on $terminal", async ({ live, stored, terminal }) => {
    const callId = "c1";
    let accepted = false;
    const fake = fakeBackend({
      messages: () =>
        accepted
          ? [
              {
                info: { id: "m_a", role: "assistant" },
                parts: [
                  {
                    type: "tool",
                    callId: "unseen",
                    tool: "OtherTool",
                    state: { status: "error" },
                  },
                  {
                    type: "tool",
                    callId,
                    tool: stored,
                    state: { status: "error", error: "stored failure" },
                  },
                ],
              },
            ]
          : [],
      onSend: () => {
        accepted = true;
        return [
          fake.ev("turn.started", "T1", { messageId: "msg_1", input: "hello" }),
          fake.ev("model.streaming", "T1", {
            kind: "text_delta",
            delta: "working",
            assistantMessageId: "m_a",
          }),
          live === "DeferredToolCall"
            ? fake.ev("model.streaming", "T1", {
                kind: "tool_call",
                toolCallId: callId,
                toolName: live,
                input: { name: "DeferredMutation", input: {} },
              })
            : fake.ev("tool.updated", "T1", {
                kind: "scheduled",
                toolCallId: callId,
                toolName: live,
              }),
          fake.ev("tool.updated", "T1", {
            kind: "error",
            toolCallId: callId,
            error: { message: "tool failed" },
          }),
          terminal === "failed"
            ? fake.ev("turn.failed", "T1", { error: { type: "Fatal", message: "turn failed" } })
            : fake.ev("turn.completed", "T1", {
                resultType: terminal === "cancelled" ? "cancelled" : "success",
              }),
        ];
      },
    });
    const server = setup(fake.backend);
    const client = await attachedClient(server);
    await client.request("session/prompt", {
      sessionId: SESSION,
      prompt: [{ type: "text", text: "hello" }],
    });
    await vi.waitFor(() => {
      const states = client
        .sessionUpdates(SESSION)
        .filter((p) => p.update.sessionUpdate === "state_update");
      expect(states.some((p) => p.update.state === "running")).toBe(true);
      expect(states.at(-1)?.update.state).toBe("idle");
    });
    const updates = client.sessionUpdates(SESSION).map((p) => p.update);
    const card = updates.filter((update) => update.toolCallId === callId);
    expect(card.flatMap((update) => update.name ?? [])).toEqual(
      live === stored ? [live] : [live, stored],
    );
    expect(card.filter((update) => update.status).at(-1)?.status).toBe("failed");
    if (terminal !== "success") {
      expect(updates.some((update) => update.toolCallId === "unseen")).toBe(false);
    }
  });

  it("keeps the permission's canonical name when a queued scheduled alias and denial follow", async () => {
    const callId = "c_write";
    const fake = fakeBackend({
      serverRequests: [
        {
          id: 7,
          method: "interaction/requestPermission",
          params: {
            requestId: "req_w",
            sessionId: ZSID,
            toolCallId: callId,
            toolName: "Write",
            input: { file_path: "/tmp/x" },
            options: [
              { optionId: "allow_once", kind: "allow_once", name: "Allow" },
              { optionId: "reject_once", kind: "reject_once", name: "Deny" },
            ],
          },
        } as ServerRequest,
      ],
      onSend: () => [
        fake.ev("turn.started", "T1", { messageId: "msg_1", input: "hello" }),
        fake.ev("model.streaming", "T1", {
          kind: "text_delta",
          delta: "writing",
          assistantMessageId: "m_a",
        }),
        fake.ev("tool.updated", "T1", {
          kind: "scheduled",
          toolCallId: callId,
          toolName: "AliasWrite",
        }),
        fake.ev("tool.updated", "T1", {
          kind: "error",
          toolCallId: callId,
          error: { message: "permission denied" },
        }),
        fake.ev("turn.completed", "T1", { resultType: "success" }),
      ],
    });
    const server = setup(fake.backend);
    const client = await attachedClient(server);
    client.autoAnswer = () => ({ outcome: { outcome: "selected", optionId: "reject_once" } });
    await client.request("session/prompt", {
      sessionId: SESSION,
      prompt: [{ type: "text", text: "hello" }],
    });
    await vi.waitFor(() => {
      const states = client
        .sessionUpdates(SESSION)
        .filter((p) => p.update.sessionUpdate === "state_update");
      expect(states.some((p) => p.update.state === "running")).toBe(true);
      expect(states.at(-1)?.update.state).toBe("idle");
    });

    expect(fake.replies).toHaveLength(1);
    expect(client.asked).toMatchObject([
      {
        method: "session/request_permission",
        params: { subject: { toolCall: { name: "Write" } } },
      },
    ]);
    const card = client
      .sessionUpdates(SESSION)
      .map((p) => p.update)
      .filter((update) => update.toolCallId === callId);
    // The queued `scheduled` may still re-emit the card (a known duplicate), but never the alias.
    expect(new Set(card.flatMap((update) => update.name ?? []))).toEqual(new Set(["Write"]));
    expect(card.filter((update) => update.status).at(-1)?.status).toBe("failed");
  });

  it("answers at insertion with the backend's message id and ends idle with end_turn", async () => {
    const fake = fakeBackend({ onSend: () => plainTurn(fake.ev) });
    const server = setup(fake.backend);
    const client = await attachedClient(server);

    const response = await client.request("session/prompt", {
      sessionId: SESSION,
      prompt: [{ type: "text", text: "hello" }],
    });
    expect(response.error).toBeUndefined();
    expect(response.result).toMatchObject({ messageId: "msg_1" });

    await vi.waitFor(() => expect(client.updateKinds(SESSION)).toContain("state_update"));
    await vi.waitFor(() => {
      const states = client
        .sessionUpdates(SESSION)
        .filter((p) => p.update.sessionUpdate === "state_update");
      expect(states.at(-1)?.update).toMatchObject({ state: "idle", stopReason: "end_turn" });
    });
    const kinds = client.updateKinds(SESSION);
    expect(kinds.indexOf("user_message")).toBeLessThan(kinds.indexOf("agent_message_chunk"));
    expect(
      client.sessionUpdates(SESSION).find((p) => p.update.sessionUpdate === "user_message")?.update,
    ).toMatchObject({
      messageId: "msg_1",
      content: [{ type: "text", text: "hello" }],
    });
    expect(
      client.sessionUpdates(SESSION).find((p) => p.update.sessionUpdate === "state_update")?.update,
    ).toMatchObject({ state: "running" });
    // A fork cursor follows the inserted message.
    const kindsWithCursor = client.updateKinds(SESSION);
    const userAt = kindsWithCursor.indexOf("user_message");
    expect(kindsWithCursor[userAt + 1]).toBe("cursor_update");
    expect(client.sessionUpdates(SESSION)[userAt + 1]?.update).toMatchObject({
      cursorId: "after:msg_1",
      anchor: { type: "user_message", messageId: "msg_1", position: "after" },
      capabilities: { fork: {} },
    });
    // Nothing a V1 client reads was projected onto the wire.
    expect(client.notifications("$/zcode/turnState")).toHaveLength(0);
    expect(client.notifications("_zcode/turnState")).toHaveLength(0);
    expect(fake.v4Commands).toHaveLength(0);
  });

  it("reports token_usage and the cumulative usage_update once per turn, ahead of the idle snapshot", async () => {
    // The backend names each turn once: the ledger tells turns apart by id.
    let sent = 0;
    const fake = fakeBackend({
      onSend: () => plainTurn(fake.ev, "hello reply", "hello", `T${++sent}`),
    });
    const server = setup(fake.backend);
    server.modelCache.set(ZSID, "zai/glm-5.4");
    const client = await attachedClient(server);

    const run = async () => {
      await client.request("session/prompt", {
        sessionId: SESSION,
        prompt: [{ type: "text", text: "hello" }],
      });
      await vi.waitFor(() => {
        const states = client
          .sessionUpdates(SESSION)
          .filter((p) => p.update.sessionUpdate === "state_update");
        expect(states.at(-1)?.update).toMatchObject({ state: "idle", stopReason: "end_turn" });
      });
    };
    await run();
    await run();

    // The accounting trail of the two turns: each turn's updates in order,
    // each ahead of the idle snapshot that closes it.
    const trail = client
      .sessionUpdates(SESSION)
      .filter((p) => p.update.sessionUpdate === "token_usage")
      .map((p) => p.update);
    expect(trail).toEqual([
      {
        sessionUpdate: "token_usage",
        usage: { totalTokens: 15, inputTokens: 10, outputTokens: 5 },
        model: "zai/glm-5.4",
      },
      {
        sessionUpdate: "token_usage",
        usage: { totalTokens: 15, inputTokens: 10, outputTokens: 5 },
        model: "zai/glm-5.4",
      },
    ]);
    const relevant = client
      .sessionUpdates(SESSION)
      .filter(
        (p) =>
          p.update.sessionUpdate === "token_usage" ||
          (p.update.sessionUpdate === "usage_update" && p.update.cumulativeUsage !== undefined) ||
          (p.update.sessionUpdate === "state_update" && p.update.state === "idle"),
      )
      .map((p) =>
        p.update.sessionUpdate === "state_update"
          ? "idle"
          : p.update.cumulativeUsage !== undefined
            ? "cumulative"
            : "token_usage",
      );
    expect(relevant).toEqual([
      "token_usage",
      "cumulative",
      "idle",
      "token_usage",
      "cumulative",
      "idle",
    ]);
    const totals = client
      .sessionUpdates(SESSION)
      .filter(
        (p) => p.update.sessionUpdate === "usage_update" && p.update.cumulativeUsage !== undefined,
      )
      .map((p) => (p.update.cumulativeUsage as { totalTokens: number }).totalTokens);
    expect(totals).toEqual([15, 30]);
  });

  it("matches the submitted block join and outer trim before adopting the backend message id", async () => {
    const submitted = "hello \n world";
    const fake = fakeBackend({
      onSend: (content) => {
        expect(content).toBe(submitted);
        return [
          fake.ev("turn.started", "T1", { messageId: "msg_joined", input: submitted }),
          fake.ev("turn.completed", "T1", { resultType: "success" }),
        ];
      },
    });
    const server = setup(fake.backend);
    const client = await attachedClient(server);

    const response = await client.request("session/prompt", {
      sessionId: SESSION,
      prompt: [
        { type: "text", text: "  hello " },
        { type: "text", text: " world  " },
      ],
    });

    expect(response.result).toMatchObject({ messageId: "msg_joined" });
  });

  it("skips same-text background and other user turns before adopting the submitted input", async () => {
    const fake = fakeBackend({
      onSend: (_content, inputId) => [
        fake.ev("turn.started", "background", {
          messageId: "msg_background",
          inputId: "background-input",
          input: "hello",
          inputSource: "background_task",
        }),
        fake.ev("turn.started", "other-user-turn", {
          messageId: "msg_other_user",
          inputId: "other-user-input",
          input: "hello",
          inputSource: "user_prompt",
        }),
        fake.ev("turn.started", "T1", {
          messageId: "msg_prompt",
          inputId,
          input: "hello",
          inputSource: "user_prompt",
        }),
        fake.ev("turn.completed", "T1", { resultType: "success" }),
      ],
    });
    const server = setup(fake.backend);
    const client = await attachedClient(server);

    const response = await client.request("session/prompt", {
      sessionId: SESSION,
      prompt: [{ type: "text", text: "hello" }],
      idempotencyKey: "pipeline-input-identity",
    });

    expect(response.error).toBeUndefined();
    expect(response.result?.messageId).toBe("msg_prompt");
    await vi.waitFor(() =>
      expect(
        client
          .sessionUpdates(SESSION)
          .some(
            (p) => p.update.sessionUpdate === "user_message" && p.update.messageId === "msg_prompt",
          ),
      ).toBe(true),
    );
    expect(lookupPromptKey(ZSID, "pipeline-input-identity")).toBe("msg_prompt");
  });

  it("uses a provisional id when the turn start has no input identity", async () => {
    const fake = fakeBackend({
      onSend: () => [
        fake.ev("turn.started", "T1", { messageId: "msg_unverified" }),
        fake.ev("turn.completed", "T1", { resultType: "success" }),
      ],
    });
    const server = setup(fake.backend);
    const client = await attachedClient(server);

    const response = await client.request("session/prompt", {
      sessionId: SESSION,
      prompt: [{ type: "text", text: "hello" }],
    });

    expect(response.error).toBeUndefined();
    expect(response.result?.messageId).toMatch(/^uprompt_/);
    expect(response.result?.messageId).not.toBe("msg_unverified");
    await vi.waitFor(() =>
      expect(
        client
          .sessionUpdates(SESSION)
          .some(
            (p) =>
              p.update.sessionUpdate === "user_message" &&
              p.update.messageId === response.result?.messageId,
          ),
      ).toBe(true),
    );
  });

  it("offers next-input suggestions once the turn has settled", async () => {
    // The settled turn arms the detached auto-compact first, and its in-flight
    // flag reads as `running` until that check settles — offered synchronously
    // after the arming, the suggestions were dropped after every end_turn.
    const fake = fakeBackend({ onSend: () => plainTurn(fake.ev) });
    const server = setup(fake.backend);
    const client = await attachedClient(server);
    await client.request("session/prompt", {
      sessionId: SESSION,
      prompt: [{ type: "text", text: "hello" }],
    });
    await vi.waitFor(() => {
      const kinds = client.updateKinds(SESSION);
      expect(kinds.indexOf("prompt_suggestions_update")).toBeGreaterThan(
        kinds.lastIndexOf("state_update"),
      );
    });
    // The fake backend answers no prediction: the offer is the empty withdrawal.
    expect(
      client
        .sessionUpdates(SESSION)
        .filter((p) => p.update.sessionUpdate === "prompt_suggestions_update")
        .at(-1)?.update,
    ).toMatchObject({ suggestions: [] });
  });

  it("opens a manual /compact with the status line and the in-progress lifecycle", async () => {
    // The command's request stays open for the whole compaction; what the
    // client sees first is the status line, then the lifecycle row — never
    // the verdict alone.
    const fake = fakeBackend();
    const server = setup(fake.backend);
    const client = await attachedClient(server);

    const prompt = {
      sessionId: SESSION,
      prompt: [{ type: "text", text: "/compact" }],
      idempotencyKey: "manual-compact",
    };
    const response = await client.request("session/prompt", prompt);
    expect(response.error).toBeUndefined();
    expect(response.result).toEqual({ messageId: expect.stringMatching(/^uprompt_/) });
    expect((await client.request("session/prompt", prompt)).result).toEqual({
      ...(response.result as { messageId: string }),
      _meta: { zcode: { duplicate: true } },
    });
    await vi.waitFor(() => {
      const texts = client
        .sessionUpdates(SESSION)
        .filter((p) => p.update.sessionUpdate === "agent_message_chunk");
      expect(texts.length).toBeGreaterThanOrEqual(2);
    });
    const kinds = client.updateKinds(SESSION);
    const lifecycleAt = kinds.indexOf("compaction_update");
    expect(lifecycleAt).toBeGreaterThan(kinds.indexOf("agent_message_chunk"));
    expect(lifecycleAt).toBeLessThan(kinds.lastIndexOf("agent_message_chunk"));
    expect(client.sessionUpdates(SESSION)[lifecycleAt]?.update).toMatchObject({
      status: "in_progress",
    });
    const texts = client
      .sessionUpdates(SESSION)
      .filter((p) => p.update.sessionUpdate === "agent_message_chunk")
      .map((p) => (p.update.content as { text: string }).text);
    // The fake backend's lock probe reads as a dead reader: the verdict is
    // the timeout line, under the status line's message id.
    expect(texts[0]).toBe(messages().slashCompacting);
    expect(texts.at(-1)).toBe(messages().slashCompactTimeout);
    expect(fake.calls.filter((method) => method === "session/compact")).toHaveLength(1);
  });

  it("surfaces a failure before the send as the request's error", async () => {
    const fake = fakeBackend({ sendError: { code: -32031, message: "permanent failure" } });
    const server = setup(fake.backend);
    const client = await attachedClient(server);

    const response = await client.request("session/prompt", {
      sessionId: SESSION,
      prompt: [{ type: "text", text: "hello" }],
    });
    expect(response.error).toMatchObject({ code: -32603 });
    expect(String((response.error as { message: string }).message)).toMatch(/permanent failure/);
  });

  it("ends a cancelled prompt idle with stopReason cancelled and no stale readouts", async () => {
    let ev!: ReturnType<typeof fakeBackend>["ev"];
    // The turn starts and never completes on its own.
    const fake = fakeBackend({
      onSend: () => [
        ev("turn.started", "T1", {
          messageId: "msg_1",
          input: "hello",
          foregroundExecutionId: "fx_1",
        }),
      ],
    });
    ev = fake.ev;
    const server = setup(fake.backend);
    const client = await attachedClient(server);
    // A previous turn's clocks must not survive into the cancelled turn's
    // snapshot (observed live: end_turn and the predecessor's usage after a cancel).
    noteV2TurnClocks(server, SESSION, { turnMs: 4414, llmMs: 4072 });

    const response = await client.request("session/prompt", {
      sessionId: SESSION,
      prompt: [{ type: "text", text: "hello" }],
    });
    expect(response.result).toMatchObject({ messageId: "msg_1" });
    await client.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: SESSION } });
    await vi.waitFor(() =>
      expect([...server.pendingTurns.values()].some((t) => t.zcodeSid === ZSID)).toBe(false),
    );
    const idle = client
      .sessionUpdates(SESSION)
      .filter((p) => p.update.sessionUpdate === "state_update" && p.update.state === "idle")
      .at(-1)?.update;
    expect(idle).toMatchObject({ state: "idle", stopReason: "cancelled" });
    expect(idle).not.toHaveProperty("usage");
    expect(idle).not.toHaveProperty("_meta");
  });

  it("rejects an empty prompt and an unknown session without touching the backend", async () => {
    const fake = fakeBackend();
    const server = setup(fake.backend);
    const client = await attachedClient(server);
    const empty = await client.request("session/prompt", { sessionId: SESSION, prompt: [] });
    expect(empty.error).toMatchObject({ code: -32602 });
    const unknown = await client.request("session/prompt", {
      sessionId: "sess_nope",
      prompt: [{ type: "text", text: "x" }],
      idempotencyKey: "k1",
    });
    expect(unknown.error).toMatchObject({ code: -32002 });
    expect(fake.calls).not.toContain("session/send");
  });

  it.each(["retry-key-1", "__proto__", "constructor", "toString"])(
    "remembers the opaque key %s",
    async (idempotencyKey) => {
      const fake = fakeBackend({ onSend: () => plainTurn(fake.ev) });
      const server = setup(fake.backend);
      const client = await attachedClient(server);
      const params = {
        sessionId: SESSION,
        prompt: [{ type: "text", text: "hello" }],
        idempotencyKey,
      };
      const first = await client.request("session/prompt", params);
      expect(first.result).toEqual({
        messageId: "msg_1",
        _meta: { zcode: { delivery: "started" } },
      });
      await vi.waitFor(() =>
        expect(
          client.updateKinds(SESSION).filter((k) => k === "state_update").length,
        ).toBeGreaterThanOrEqual(2),
      );
      const second = await client.request("session/prompt", params);
      expect(second.result).toEqual({
        messageId: "msg_1",
        _meta: { zcode: { duplicate: true } },
      });
      expect(fake.calls.filter((c) => c === "session/send")).toHaveLength(1);
    },
  );
});

describe("first use while the lazy mapping is being saved", () => {
  it.each(["V1 load", "V1 resume", "V2 resume", "V2 replay"])(
    "keeps the mode another client published before the %s response",
    async (route) => {
      const server = new ZcodeAcpServer();
      let mode = "yolo";
      server.backend = fakeBackend({
        settings: () => ({ mode: { current: mode, planEnabled: false } }),
        onSetMode(value) {
          mode = value;
        },
      }).backend;
      const owner = await connectV2(server);
      const v1 = route.startsWith("V1");
      const client = v1 ? connect(faces(server)) : await connectV2(server);
      try {
        if (v1) await client.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
        const params = { cwd: process.cwd(), mcpServers: [] };
        const { sessionId } = (await owner.request("session/new", params)).result as {
          sessionId: string;
        };
        const build = expect.arrayContaining([
          expect.objectContaining({ [v1 ? "id" : "configId"]: "mode", currentValue: "build" }),
        ]);
        const file = path.join(zcodeHomeDir(), "v2", "acp-lazy-sessions.json");
        await withFileLock(file, async () => {
          await client.send({
            jsonrpc: "2.0",
            id: 100,
            method: route === "V1 load" ? "session/load" : "session/resume",
            params: {
              ...params,
              sessionId,
              ...(route === "V2 replay" ? { replayFrom: { type: "start" } } : {}),
            },
          });
          await vi.waitFor(() => {
            expect(server.clients.holdersOf([sessionId])).toHaveLength(2);
            expect(server.lastMode.get(sessionId)).toBe("yolo");
            if (!v1)
              expect(
                client.updateKinds(sessionId).filter((k) => k === "state_update").length,
              ).toBeGreaterThanOrEqual(2);
          });
          await owner.request("session/set_config_option", {
            sessionId,
            configId: "mode",
            type: "id",
            value: "build",
          });
          await vi.waitFor(() =>
            expect(
              client.sessionUpdates(sessionId).map(({ update }) => update.configOptions),
            ).toContainEqual(build),
          );
          expect(client.received.some((m) => m.id === 100)).toBe(false);
        });
        await vi.waitFor(() =>
          expect(client.received.find((m) => m.id === 100)?.result).toBeDefined(),
        );
        expect(mode).toBe("build");
        expect(client.received.find((m) => m.id === 100)?.result).toMatchObject({
          configOptions: build,
          ...(v1 ? { modes: { currentModeId: mode } } : {}),
        });
      } finally {
        server.dispose();
      }
    },
  );

  it.each(["V1 load", "V1 resume", "V2 resume"])(
    "attaches %s before another close can retire the session",
    async (route) => {
      const server = new ZcodeAcpServer();
      const fake = fakeBackend();
      server.backend = fake.backend;
      const owner = await connectV2(server);
      const v1 = route.startsWith("V1");
      const client = v1 ? connect(faces(server)) : owner;
      try {
        if (v1) await client.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
        const session = await owner.request("session/new", { cwd: process.cwd(), mcpServers: [] });
        const { sessionId } = session.result as { sessionId: string };
        const file = path.join(zcodeHomeDir(), "v2", "acp-lazy-sessions.json");
        await withFileLock(file, async () => {
          await client.send({
            jsonrpc: "2.0",
            id: 100,
            method: route === "V1 load" ? "session/load" : "session/resume",
            params: { sessionId, cwd: process.cwd(), mcpServers: [] },
          });
          await vi.waitFor(() => {
            if (v1) expect(server.clients.holdersOf([sessionId])).toHaveLength(2);
            else expect(fake.calls).toContain("v4/conversation/subscribe");
          });
          await owner.request("session/close", { sessionId });
          expect(client.received.some((m) => m.id === 100)).toBe(false);
        });
        await vi.waitFor(() =>
          expect(client.received.find((m) => m.id === 100)?.result).toBeDefined(),
        );
        expect(server.isBackendSessionLive(sessionId)).toBe(v1);
        expect(fake.sends.includes("session/close")).toBe(!v1);
        expect(fake.calls.filter((m) => m === "v4/conversation/subscribe")).toHaveLength(
          v1 ? 0 : 1,
        );
        expect(lookupLazySession(sessionId)?.zcodeSid).toBe(ZSID);
      } finally {
        server.dispose();
      }
    },
  );

  it.each([
    ["hello", false],
    ["hello", true],
    ["/model p\\second", false],
    ["/model p\\second", true],
  ] as const)("applies the initial model before %s (keyed %s)", async (text, keyed) => {
    vi.stubEnv("ZCODE_ACP_PIN_DEFAULT_MODEL", "1");
    const server = new ZcodeAcpServer();
    const trace: string[] = [];
    let active = "default";
    const fake = fakeBackend({
      settings: () => ({ model: { current: { providerId: "p", modelId: active } } }),
      onSetModel(model) {
        active = model;
        trace.push("set " + model);
      },
      onSend(input) {
        trace.push("send on " + active);
        return plainTurn(fake.ev, "reply", input);
      },
    });
    server.backend = fake.backend;
    const client = await connectV2(server);
    try {
      const session = await client.request("session/new", { cwd: process.cwd(), mcpServers: [] });
      const { sessionId } = session.result as { sessionId: string };
      const file = path.join(zcodeHomeDir(), "v2", "acp-lazy-sessions.json");
      const model = text === "hello" ? "p\\first" : "p\\second";
      const menu = expect.arrayContaining([
        expect.objectContaining({ configId: "model", currentValue: model }),
      ]);
      const response = await withFileLock(file, async () => {
        await client.send({
          jsonrpc: "2.0",
          id: 100,
          method: "session/set_config_option",
          params: { sessionId, configId: "model", type: "id", value: "p\\first" },
        });
        await vi.waitFor(() => expect(server.isBackendSessionLive(sessionId)).toBe(true));
        const answer = await sendPrompt(client, 101, {
          sessionId,
          ...(keyed ? { idempotencyKey: sessionId } : {}),
          prompt: [{ type: "text", text }],
        });
        await vi.waitFor(() =>
          expect(trace.slice(-2)).toEqual([
            "set first",
            text === "hello" ? "send on first" : "set second",
          ]),
        );
        await vi.waitFor(() =>
          expect(
            client.sessionUpdates(sessionId).map(({ update }) => update.configOptions),
          ).toContainEqual(menu),
        );
        expect(client.received.some((m) => m.id === 100 || m.id === 101)).toBe(false);
        return answer;
      });
      expect((await response()).result).toBeDefined();
      await vi.waitFor(() =>
        expect(client.received.find((m) => m.id === 100)?.result).toBeDefined(),
      );
      expect(client.received.find((m) => m.id === 100)?.result).toMatchObject({
        configOptions: menu,
      });
      expect(server.sessionModelChoices.get(ZSID)?.model).toBe(model);
      expect(lookupLazySession(sessionId)?.modelChoice?.model).toBe(model);
    } finally {
      server.dispose();
    }
  });

  it("steers the running V1 turn before its mapping is saved", async () => {
    const server = new ZcodeAcpServer();
    let completion: ZcodeEvent[] = [];
    const fake = fakeBackend({
      onSend(input) {
        const turn = plainTurn(fake.ev, "reply", input);
        completion = turn.slice(1);
        return turn.slice(0, 1);
      },
      v4: (_type, _payload, envelope) => queueAccepted(envelope),
    });
    server.backend = fake.backend;
    const client = connect(faces(server));
    try {
      await client.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
      const session = await client.request("session/new", { cwd: process.cwd(), mcpServers: [] });
      const { sessionId } = session.result as { sessionId: string };
      const file = path.join(zcodeHomeDir(), "v2", "acp-lazy-sessions.json");
      const response = await withFileLock(file, async () => {
        const answer = await sendPrompt(client, 100, {
          sessionId,
          prompt: [{ type: "text", text: "hello" }],
        });
        await vi.waitFor(() => expect(completion.length).toBeGreaterThan(0));
        const steer = await client.request("_session/steering", {
          sessionId,
          prompt: [{ type: "text", text: "another" }],
          _meta: { steering: { priority: "next" } },
        });
        expect(steer.result).toEqual({ outcome: "queued" });
        expect(fake.v4Commands.map((v) => v.type)).toEqual(["sendText"]);
        expect(server.pendingTurns.size).toBe(1);
        fake.push(completion);
        await vi.waitFor(() => expect(server.pendingTurns.size).toBe(0), { timeout: 5_000 });
        expect(client.received.some((m) => m.id === 100)).toBe(false);
        return answer;
      });
      expect((await response()).result).toBeDefined();
      expect(lookupLazySession(sessionId)?.zcodeSid).toBe(ZSID);
    } finally {
      server.dispose();
    }
  });
});

describe("native V2 prompt retries", () => {
  it.each([false, true])(
    "queues the next input while saving a lazy mapping (keyed %s)",
    async (keyed) => {
      const server = new ZcodeAcpServer();
      const sent: string[] = [];
      let completion: ZcodeEvent[] = [];
      const fake = fakeBackend({
        onSend: (input) => {
          sent.push(input);
          const turn = plainTurn(fake.ev, "reply", input);
          completion = turn.slice(1);
          return turn.slice(0, 1);
        },
        v4: (type, payload, envelope) => {
          if (type === "sendText") sent.push(String(payload.text));
          return queueAccepted(envelope);
        },
      });
      server.backend = fake.backend;
      const client = await connectV2(server);
      const session = await client.request("session/new", { cwd: process.cwd(), mcpServers: [] });
      const { sessionId } = session.result as { sessionId: string };
      const file = path.join(zcodeHomeDir(), "v2", "acp-lazy-sessions.json");
      const send = (id: number, text: string) =>
        sendPrompt(client, id, {
          sessionId,
          ...(keyed ? { idempotencyKey: "order-" + text } : {}),
          prompt: [{ type: "text", text }],
        });
      try {
        const [first, second] = await withFileLock(file, async () => {
          const first = await send(100, "first");
          await vi.waitFor(() => expect(sent).toEqual(["first"]));
          const second = await send(101, "second");
          await vi.waitFor(() => expect(sent).toEqual(["first", "second"]));
          fake.push(completion);
          await vi.waitFor(() => expect(server.pendingTurns.size).toBe(0), { timeout: 5_000 });
          expect(client.received.some((m) => m.id === 100 || m.id === 101)).toBe(false);
          expect(lookupLazySession(sessionId)?.zcodeSid).toBeUndefined();
          return [first, second] as const;
        });
        expect((await first()).result).toMatchObject({ _meta: { zcode: { delivery: "started" } } });
        expect((await second()).result).toMatchObject({ _meta: { zcode: { delivery: "queued" } } });
        expect(fake.sends).not.toContain("session/stop");
        expect(lookupLazySession(sessionId)?.zcodeSid).toBe(ZSID);
      } finally {
        server.dispose();
      }
    },
  );

  it.each(["cancel", "close", "close then configure"])(
    "honors %s before send while saving the first prompt's mapping",
    async (action) => {
      const server = new ZcodeAcpServer();
      const subscribe = hold();
      const fake = fakeBackend({
        beforeSubscribeReply: () =>
          server.pendingTurns.size ? subscribe.untilReleased : undefined,
        onSend: () => plainTurn(fake.ev),
      });
      server.backend = fake.backend;
      const client = await connectV2(server);
      const session = await client.request("session/new", { cwd: process.cwd(), mcpServers: [] });
      const { sessionId } = session.result as { sessionId: string };
      const file = path.join(zcodeHomeDir(), "v2", "acp-lazy-sessions.json");
      const key = action + "-at-lock";
      try {
        let response: Awaited<ReturnType<typeof sendPrompt>>;
        const joiners: Promise<string>[] = [];
        await withFileLock(file, async () => {
          response = await sendPrompt(client, 100, {
            sessionId,
            idempotencyKey: key,
            prompt: [{ type: "text", text: "hello" }],
          });
          await vi.waitFor(() => expect(server.pendingTurns.size).toBe(1));
          expect(server.isBackendSessionLive(sessionId)).toBe(true);
          expect(lookupLazySession(sessionId)?.zcodeSid).toBeUndefined();
          if (action === "cancel") {
            await client.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
            await vi.waitFor(() => expect(fake.sends).toContain("session/stop"));
            subscribe.release();
            return;
          }
          joiners.push(ensureRealSession(server, sessionId));
          const closing = client.request("session/close", { sessionId });
          await vi.waitFor(() => expect(fake.sends).toContain("session/stop"));
          subscribe.release();
          await closing;
          expect(fake.sends).toContain("session/close");
          expect(server.isBackendSessionLive(sessionId)).toBe(false);
          if (action === "close") {
            joiners.push(ensureRealSession(server, sessionId, { ensureResident: false }));
            return;
          }
          // Dispatch the switch before letting the create finish.
          await client.send({
            jsonrpc: "2.0",
            id: 101,
            method: "session/set_config_option",
            params: { sessionId, configId: "thought", type: "id", value: "high" },
          });
          await client.request("_zcode/ping", {});
        });
        expect((await response!()).error).toMatchObject({
          data: { reasonCode: "cancelledBeforeSend" },
        });
        expect(fake.calls).not.toContain("session/send");
        expect(lookupPromptKey(ZSID, key)).toBeUndefined();
        await Promise.all(joiners);
        await vi.waitFor(() => expect(lookupLazySession(sessionId)?.zcodeSid).toBe(ZSID));
        if (action === "close then configure") {
          await vi.waitFor(
            () => expect(client.received.find((m) => m.id === 101)?.result).toBeDefined(),
            { timeout: 5_000 },
          );
          const expected = [
            "session/lifecycle/getState",
            "session/resume",
            "session/setThoughtLevel",
          ];
          expect(fake.calls.filter((call) => expected.includes(call))).toEqual(expected);
          expect(server.isBackendSessionLive(sessionId)).toBe(true);
          expect(lookupLazySession(sessionId)?.modelChoice?.thought).toBe("high");
        } else {
          expect(fake.calls).not.toContain("session/lifecycle/getState");
          expect(fake.calls).not.toContain("session/resume");
        }
      } finally {
        subscribe.release();
        server.dispose();
      }
    },
  );

  it("joins a keyed first prompt both during lazy create and through an alias after mapping", async () => {
    const create = hold();
    const fake = fakeBackend({ onCreate: () => create.untilReleased });
    const server = new ZcodeAcpServer();
    server.backend = fake.backend;
    const owner = await connectV2(server);
    const retry = await connectV2(server);
    const newSession = await owner.request("session/new", { cwd: process.cwd(), mcpServers: [] });
    expect(newSession.error).toBeUndefined();
    const { sessionId } = newSession.result as { sessionId: string };
    const params = {
      sessionId,
      prompt: [{ type: "text", text: "hello" }],
      idempotencyKey: "initial",
    };

    try {
      expect(server.pendingSessions.has(sessionId)).toBe(true);
      expect(fake.calls).not.toContain("session/create");
      const first = await sendPrompt(owner, 100, params);
      await vi.waitFor(() => expect(fake.calls).toContain("session/create"), { timeout: 5_000 });
      const beforeMapping = await sendPrompt(retry, 101, params);
      await retry.request("_zcode/ping", {});
      expect(server.resolveSid(sessionId)).toBeUndefined();

      create.release();
      await vi.waitFor(() => expect(fake.calls).toContain("session/send"), { timeout: 5_000 });
      expect(server.resolveSid(sessionId)).toBe(ZSID);
      const alias = "alias-for-lazy";
      server.registerSession(alias, ZSID);
      const afterMapping = await sendPrompt(retry, 102, { ...params, sessionId: alias });
      await retry.request("_zcode/ping", {});

      fake.push(plainTurn(fake.ev));
      expect((await first()).result).toEqual({
        messageId: "msg_1",
        _meta: { zcode: { delivery: "started" } },
      });
      const duplicate = { messageId: "msg_1", _meta: { zcode: { duplicate: true } } };
      expect((await beforeMapping()).result).toEqual(duplicate);
      expect((await afterMapping()).result).toEqual(duplicate);
      expect((await owner.request("session/prompt", params)).result).toEqual(duplicate);
      expect(fake.calls.filter((method) => method === "session/create")).toHaveLength(1);
      expect(fake.calls.filter((method) => method === "session/send")).toHaveLength(1);
      expect(fake.v4Commands).toHaveLength(0);
      expect(owner.updateKinds(sessionId).filter((kind) => kind === "user_message")).toHaveLength(
        1,
      );
      expect(server.clients.holdersOf(server.sessionAliases(sessionId))).toHaveLength(1);
    } finally {
      create.release();
      server.dispose();
    }
  }, 15_000);

  it("shares a first prompt's pre-send cancellation and lets the same key retry", async () => {
    const subscribe = hold();
    let waitingToSend = false;
    const server = new ZcodeAcpServer();
    const fake = fakeBackend({
      beforeSubscribeReply: () => {
        if (!server.pendingTurns.size) return;
        waitingToSend = true;
        return subscribe.untilReleased;
      },
      onSend: () => plainTurn(fake.ev),
    });
    server.backend = fake.backend;
    const owner = await connectV2(server);
    const retry = await connectV2(server);
    const session = await owner.request("session/new", { cwd: process.cwd(), mcpServers: [] });
    expect(session.error).toBeUndefined();
    const { sessionId } = session.result as { sessionId: string };
    const params = {
      sessionId,
      prompt: [{ type: "text", text: "hello" }],
      idempotencyKey: "cancel-first",
    };

    try {
      const first = await sendPrompt(owner, 100, params);
      await vi.waitFor(() => expect(waitingToSend).toBe(true), { timeout: 5_000 });
      expect(server.resolveSid(sessionId)).toBe(ZSID);
      const overlapping = await sendPrompt(retry, 101, params);
      await retry.request("_zcode/ping", {});
      await owner.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
      await vi.waitFor(() =>
        expect([...server.pendingTurns.values()]).toEqual([
          expect.objectContaining({ zcodeSid: ZSID, cancelled: true }),
        ]),
      );
      subscribe.release();

      const cancelled = await first();
      expect(fake.calls).not.toContain("session/send");
      expect(cancelled.result).toBeUndefined();
      expect(cancelled.error).toMatchObject({
        code: -32603,
        data: { type: "zcode_prompt_failed", reasonCode: "cancelledBeforeSend" },
      });
      expect((await overlapping()).error).toEqual(cancelled.error);
      expect(lookupPromptKey(ZSID, params.idempotencyKey)).toBeUndefined();

      const resubmitted = await sendPrompt(retry, 102, params);
      expect((await resubmitted()).result).toEqual({
        messageId: "msg_1",
        _meta: { zcode: { delivery: "started" } },
      });
      expect((await owner.request("session/prompt", params)).result).toEqual({
        messageId: "msg_1",
        _meta: { zcode: { duplicate: true } },
      });
      expect(fake.calls.filter((method) => method === "session/send")).toHaveLength(1);
    } finally {
      subscribe.release();
      server.dispose();
    }
  }, 15_000);

  it("keeps a distinct key retryable after preemption during lazy creation", async () => {
    const create = hold();
    const subscribe = hold();
    const server = new ZcodeAcpServer();
    const sent: string[] = [];
    let waitingToSend = false;
    const fake = fakeBackend({
      onCreate: () => create.untilReleased,
      beforeSubscribeReply: () => {
        if (!server.pendingTurns.size) return;
        waitingToSend = true;
        return subscribe.untilReleased;
      },
      onSend: (content) => {
        sent.push(content);
        const id = String(sent.length);
        return [
          fake.ev("turn.started", id, {
            messageId: `msg_${id}`,
            foregroundExecutionId: `fx_${id}`,
            input: content,
          }),
          fake.ev("model.streaming", id, {
            kind: "text_delta",
            delta: "hello reply",
            assistantMessageId: `reply_${id}`,
          }),
          fake.ev("turn.completed", id, { resultType: "success" }),
        ];
      },
    });
    server.backend = fake.backend;
    const pipelineStarts = vi.spyOn(server, "applySandboxFlip");
    const owner = await connectV2(server);
    const other = await connectV2(server);
    const session = await owner.request("session/new", { cwd: process.cwd(), mcpServers: [] });
    expect(session.error).toBeUndefined();
    const { sessionId } = session.result as { sessionId: string };
    const requests = ["preempt-first", "preempt-second"].map((idempotencyKey) => ({
      sessionId,
      prompt: [{ type: "text", text: idempotencyKey }],
      idempotencyKey,
    }));

    try {
      const first = await sendPrompt(owner, 100, requests[0]!);
      await vi.waitFor(() => expect(fake.calls).toContain("session/create"), { timeout: 5_000 });
      const second = await sendPrompt(other, 101, requests[1]!);
      await vi.waitFor(() => expect(pipelineStarts).toHaveBeenCalledTimes(2));
      expect(server.resolveSid(sessionId)).toBeUndefined();
      create.release();
      await vi.waitFor(
        () => {
          expect(waitingToSend).toBe(true);
          expect([...server.pendingTurns.values()].some((turn) => turn.cancelled)).toBe(true);
        },
        { timeout: 5_000 },
      );
      expect(sent).toHaveLength(0);
      subscribe.release();

      const responses = await Promise.all([first(), second()]);
      expect(sent).toHaveLength(1);
      const winner = requests.findIndex((request) => request.idempotencyKey === sent[0]);
      expect(winner).not.toBe(-1);
      const lost = 1 - winner;
      expect(responses[winner]!.result).toMatchObject({ messageId: "msg_1" });
      expect(responses[lost]!.result).toBeUndefined();
      expect(responses[lost]!.error).toMatchObject({
        code: -32603,
        data: { reasonCode: "cancelledBeforeSend" },
      });
      const retryParams = requests[lost]!;
      expect(lookupPromptKey(ZSID, retryParams.idempotencyKey)).toBeUndefined();
      await vi.waitFor(() => expect(server.pendingTurns.size).toBe(0), { timeout: 5_000 });
      const retry = await sendPrompt(owner, 102, retryParams);
      expect((await retry()).result).toMatchObject({ messageId: "msg_2" });
      expect(sent).toEqual([requests[winner]!.idempotencyKey, retryParams.idempotencyKey]);
      expect(fake.calls.filter((method) => method === "session/create")).toHaveLength(1);
    } finally {
      create.release();
      subscribe.release();
      server.dispose();
    }
  }, 15_000);

  it("remembers a send that was accepted while cancellation raced its ACK", async () => {
    const ack = hold();
    const fake = fakeBackend({ beforeSendAck: () => ack.untilReleased });
    const server = setup(fake.backend);
    const owner = await attachedClient(server);
    const params = {
      sessionId: SESSION,
      prompt: [{ type: "text", text: "hello" }],
      idempotencyKey: "cancel-after-send",
    };

    try {
      const first = await sendPrompt(owner, 100, params);
      await vi.waitFor(() => expect(fake.calls).toContain("session/send"));
      await owner.send({
        jsonrpc: "2.0",
        method: "session/cancel",
        params: { sessionId: SESSION },
      });
      await vi.waitFor(() =>
        expect([...server.pendingTurns.values()]).toEqual([
          expect.objectContaining({ zcodeSid: ZSID, cancelled: true }),
        ]),
      );
      ack.release();

      const accepted = await first();
      expect(accepted.error).toBeUndefined();
      expect(accepted.result).toEqual({ messageId: expect.stringMatching(/^uprompt_/) });
      expect((await owner.request("session/prompt", params)).result).toEqual({
        ...(accepted.result as { messageId: string }),
        _meta: { zcode: { duplicate: true } },
      });
      expect(fake.calls.filter((method) => method === "session/send")).toHaveLength(1);
    } finally {
      ack.release();
      server.dispose();
    }
  });

  it("shares a held queue ACK across connections while other keys and sessions progress", async () => {
    const ack = hold();
    const fake = fakeBackend({
      v4: async (_type, payload, envelope) => {
        if (payload.text === "held input") await ack.untilReleased;
        return queueAccepted(envelope);
      },
    });
    const server = setup(fake.backend);
    const owner = await attachedClient(server);
    const retry = await connectV2(server);
    const disconnecting = await connectV2(server);
    const disconnectedHandle = server.clients.v2Handles()[2]!;
    const otherSession = "other-session";
    server.registerSession(otherSession, "other-backend");
    server.pendingTurns.set("current", { zcodeSid: ZSID, cancelled: false });
    server.pendingTurns.set("other-current", { zcodeSid: "other-backend", cancelled: false });
    const params = {
      sessionId: SESSION,
      prompt: [{ type: "text", text: "held input" }],
      idempotencyKey: "queue-retry",
    };

    try {
      const first = await sendPrompt(owner, 100, params);
      await vi.waitFor(() => expect(fake.v4Commands).toHaveLength(1));
      const second = await sendPrompt(retry, 101, params);
      await disconnecting.send({ jsonrpc: "2.0", id: 100, method: "session/prompt", params });
      await disconnecting.request("_zcode/ping", {});
      disconnecting.close();
      await vi.waitFor(() => expect(server.clients.v2Handles()).not.toContain(disconnectedHandle));
      expect(server.clients.holdersOf([SESSION])).toHaveLength(1);

      const independent = await retry.request("session/prompt", {
        ...params,
        prompt: [{ type: "text", text: "other key" }],
        idempotencyKey: "other-key",
      });
      const crossSession = await retry.request("session/prompt", {
        ...params,
        sessionId: otherSession,
        prompt: [{ type: "text", text: "other session" }],
      });
      ack.release();

      const commandId = fake.v4Commands[0]!.commandId;
      const messageId = `uprompt_${commandId}`;
      expect((await first()).result).toEqual({
        messageId,
        _meta: { zcode: { delivery: "queued", queueItemId: `queue_${commandId}` } },
      });
      const duplicate = { messageId, _meta: { zcode: { duplicate: true } } };
      expect((await second()).result).toEqual(duplicate);
      expect((await owner.request("session/prompt", params)).result).toEqual(duplicate);
      expect(independent.result).toMatchObject({ _meta: { zcode: { delivery: "queued" } } });
      expect(crossSession.result).toMatchObject({ _meta: { zcode: { delivery: "queued" } } });
      expect(fake.v4Commands.map((command) => command.payload.text)).toEqual([
        "held input",
        "other key",
        "other session",
      ]);
      expect(server.clients.holdersOf([SESSION])).toHaveLength(2);
      expect(disconnectedHandle.attached.has(SESSION)).toBe(false);
      expect(owner.updateKinds(SESSION)).not.toContain("user_message");
    } finally {
      ack.release();
      server.dispose();
    }
  }, 15_000);

  it("shares the original failure and allows a later retry to submit", async () => {
    const ack = hold();
    const fake = fakeBackend({
      v4: async (_type, _payload, envelope) => {
        if (fake.v4Commands.length > 1) return queueAccepted(envelope);
        await ack.untilReleased;
        return { result: { status: "failed", reasonCode: "inputRejected", message: "try again" } };
      },
    });
    const server = setup(fake.backend);
    const owner = await attachedClient(server);
    const retry = await connectV2(server);
    server.pendingTurns.set("current", { zcodeSid: ZSID, cancelled: false });
    const params = {
      sessionId: SESSION,
      prompt: [{ type: "text", text: "retry after rejection" }],
      idempotencyKey: "retry-after-error",
    };

    try {
      const first = await sendPrompt(owner, 100, params);
      await vi.waitFor(() => expect(fake.v4Commands).toHaveLength(1));
      const second = await sendPrompt(retry, 101, params);
      await retry.request("_zcode/ping", {});
      ack.release();
      const failed = await first();
      expect(failed.error).toMatchObject({ code: -32603, data: { reasonCode: "inputRejected" } });
      expect((await second()).error).toEqual(failed.error);
      expect(fake.v4Commands).toHaveLength(1);
      expect((await retry.request("session/prompt", params)).result).toMatchObject({
        _meta: { zcode: { delivery: "queued" } },
      });
      expect(fake.v4Commands).toHaveLength(2);
    } finally {
      ack.release();
      server.dispose();
    }
  }, 15_000);

  it("remembers the backend that accepted a shared-pipeline send across an alias remap", async () => {
    const fake = fakeBackend({ v4: (_type, _payload, envelope) => queueAccepted(envelope) });
    const server = setup(fake.backend);
    const owner = await attachedClient(server);
    const params = {
      sessionId: SESSION,
      prompt: [{ type: "text", text: "hello" }],
      idempotencyKey: "remapped",
    };

    try {
      const first = await sendPrompt(owner, 100, params);
      await vi.waitFor(() => expect(fake.calls).toContain("session/send"));
      const originalAlias = "original-alias";
      server.registerSession(originalAlias, ZSID);
      server.registerSession(SESSION, "replacement-backend");
      server.pendingTurns.set("replacement", { zcodeSid: "replacement-backend", cancelled: false });

      fake.push(plainTurn(fake.ev));
      expect((await first()).result).toMatchObject({ messageId: "msg_1" });
      const original = await owner.request("session/prompt", {
        ...params,
        sessionId: originalAlias,
      });
      expect(original.result).toEqual({
        messageId: "msg_1",
        _meta: { zcode: { duplicate: true } },
      });
      const replacement = await owner.request("session/prompt", params);
      expect(replacement.result).toMatchObject({ _meta: { zcode: { delivery: "queued" } } });
      expect(fake.calls.filter((method) => method === "session/send")).toHaveLength(1);
      expect(fake.v4Commands).toHaveLength(1);
    } finally {
      server.dispose();
    }
  }, 15_000);
});

describe("v2 session/prompt on a running session", () => {
  it("waits past other turn starts and uses the matching v4 input identity", async () => {
    const fake = fakeBackend({
      v4: (type, _payload, envelope) => ({
        result: {
          commandId: envelope.commandId,
          status: "accepted",
          result: { type: "inputAccepted", delivery: "startNow", inputId: envelope.commandId },
        },
      }),
    });
    const server = setup(fake.backend);
    const client = await attachedClient(server);
    server.pendingTurns.set("req-running", { zcodeSid: ZSID, cancelled: false });

    const responsePromise = client.request("session/prompt", {
      sessionId: SESSION,
      prompt: [
        { type: "text", text: "  follow " },
        { type: "text", text: " up  " },
      ],
      idempotencyKey: "running-input-identity",
    });
    await vi.waitFor(() => expect(fake.v4Commands).toHaveLength(1));
    expect(fake.v4Commands[0]!.payload.text).toBe("follow \n up");

    server.noteTurnStarted(ZSID, {
      turnId: "background",
      messageId: "msg_background",
      inputId: "background-input",
      input: "follow \n up",
      inputSource: "background_task",
    });
    server.noteTurnStarted(ZSID, {
      turnId: "other-user-turn",
      messageId: "msg_other_user",
      inputId: "other-user-input",
      input: "follow \n up",
      inputSource: "user_prompt",
    });
    let settled = false;
    void responsePromise.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    server.noteTurnStarted(ZSID, {
      turnId: "prompt",
      messageId: "msg_follow_up",
      inputId: fake.v4Commands[0]!.commandId as string,
      input: "follow \n up",
      inputSource: "user_prompt",
    });
    const response = await responsePromise;
    expect(response.result).toMatchObject({
      messageId: "msg_follow_up",
      _meta: { zcode: { delivery: "started" } },
    });
    expect(lookupPromptKey(ZSID, "running-input-identity")).toBe("msg_follow_up");
  });

  it("times out unmatched turn inputs and removes its waiter set", async () => {
    vi.useFakeTimers();
    try {
      const fake = fakeBackend({
        v4: (type, _payload, envelope) => ({
          result: {
            commandId: envelope.commandId,
            status: "accepted",
            result: { type: "inputAccepted", delivery: "startNow", inputId: envelope.commandId },
          },
        }),
      });
      const server = setup(fake.backend);
      const client = await attachedClient(server);
      server.pendingTurns.set("req-running", { zcodeSid: ZSID, cancelled: false });

      const responsePromise = client.request("session/prompt", {
        sessionId: SESSION,
        prompt: [{ type: "text", text: "follow-up" }],
      });
      await vi.waitFor(() => expect(fake.v4Commands).toHaveLength(1));
      server.noteTurnStarted(ZSID, {
        turnId: "mismatch",
        messageId: "msg_mismatch",
        input: "different prompt",
      });
      server.noteTurnStarted(ZSID, { turnId: "unverified", messageId: "msg_unverified" });
      await vi.advanceTimersByTimeAsync(10_000);

      const response = await responsePromise;
      expect(response.error).toBeUndefined();
      expect(response.result?.messageId).toBe(`uprompt_${fake.v4Commands[0]!.commandId}`);
      expect(response.result?.messageId).not.toBe("msg_unverified");
      expect(response.result?.messageId).not.toBe("msg_mismatch");
      const waiters = (server as unknown as { turnStartedWaiters: Map<string, Set<unknown>> })
        .turnStartedWaiters;
      expect(waiters.has(ZSID)).toBe(false);

      const cancelled = server.waitForTurnStarted(
        ZSID,
        10_000,
        (info) => info.input === "expected",
      );
      server.noteTurnStarted(ZSID, { turnId: "cancel-mismatch", input: "other" });
      cancelled.cancel();
      await expect(cancelled.promise).resolves.toBeNull();
      expect(waiters.has(ZSID)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("queues through the v4 command and answers with a provisional id", async () => {
    const fake = fakeBackend({
      v4: (type, _payload, envelope) => ({
        result: {
          commandId: envelope.commandId,
          status: "accepted",
          result: { type: "inputAccepted", delivery: "queue", inputId: envelope.commandId },
        },
      }),
    });
    const server = setup(fake.backend);
    const client = await attachedClient(server);
    server.pendingTurns.set("req-running", { zcodeSid: ZSID, cancelled: false });

    const response = await client.request("session/prompt", {
      sessionId: SESSION,
      prompt: [{ type: "text", text: "follow-up" }],
      _meta: { zcode: { requestedDelivery: "queue" } },
    });
    expect(response.error).toBeUndefined();
    expect(fake.v4Commands[0]).toMatchObject({
      type: "sendText",
      payload: { text: "follow-up", requestedDelivery: "queue" },
    });
    expect(response.result).toMatchObject({
      messageId: `uprompt_${fake.v4Commands[0]!.commandId}`,
      _meta: {
        zcode: { delivery: "queued", queueItemId: `queue_${fake.v4Commands[0]!.commandId}` },
      },
    });
    expect(fake.calls).not.toContain("session/send");
  });

  it("carries upstream's rejection reason to the client (held queue without a disposition)", async () => {
    const fake = fakeBackend({
      v4: (_type, _payload, envelope) => ({
        result: {
          commandId: envelope.commandId,
          status: "failed",
          reasonCode: "heldQueueDispositionRequired",
          message: "held queue requires heldQueueDisposition",
        },
      }),
    });
    const server = setup(fake.backend);
    const client = await attachedClient(server);
    server.pendingTurns.set("req-running", { zcodeSid: ZSID, cancelled: false });

    const response = await client.request("session/prompt", {
      sessionId: SESSION,
      prompt: [{ type: "text", text: "held input" }],
    });
    expect(response.error).toMatchObject({
      code: -32603,
      data: { type: "zcode_command_rejected", reasonCode: "heldQueueDispositionRequired" },
    });
  });

  it("refuses an input with images instead of dropping them on the text-only v4 path", async () => {
    const fake = fakeBackend();
    const server = setup(fake.backend);
    const client = await attachedClient(server);
    server.pendingTurns.set("req-running", { zcodeSid: ZSID, cancelled: false });

    const response = await client.request("session/prompt", {
      sessionId: SESSION,
      prompt: [
        { type: "text", text: "look at this" },
        { type: "image", data: "aGk=", mimeType: "image/png" },
      ],
    });
    expect(response.error).toMatchObject({
      code: -32603,
      data: { type: "zcode_prompt_failed", reasonCode: "attachmentsNotQueued" },
    });
    // Nothing reached the backend: no stripped text went out either.
    expect(fake.v4Commands).toHaveLength(0);
    expect(fake.calls).not.toContain("session/send");
  });
});

describe("v2 session/prompt on a paused queue", () => {
  it("runs the shared pipeline with the v4 send and answers with the started turn's message id", async () => {
    const fake = fakeBackend({
      v4: (_type, _payload, envelope, push) => {
        push(plainTurn(fake.ev, "queued reply", "send now"));
        return {
          result: {
            commandId: envelope.commandId,
            status: "accepted",
            result: { type: "inputAccepted", delivery: "startNow", inputId: envelope.commandId },
          },
        };
      },
    });
    const server = setup(fake.backend);
    const client = await attachedClient(server);
    // The tracker learned a paused, non-empty queue from the v4 topic.
    ingestV4Frame({
      kind: "complete",
      frame: {
        topic: `conversation/${ZSID}`,
        payload: {
          kind: "snapshot",
          snapshot: {
            sessionId: ZSID,
            logEpoch: "e1",
            revision: 7,
            queue: { items: [{ queueItemId: "queue_a" }], autoDrain: false },
          },
        },
      },
    });

    const response = await client.request("session/prompt", {
      sessionId: SESSION,
      prompt: [{ type: "text", text: "send now" }],
      _meta: { zcode: { heldQueueDisposition: "keepQueueAndSend" } },
    });
    expect(response.error).toBeUndefined();
    expect(response.result).toMatchObject({
      messageId: "msg_1",
      _meta: { zcode: { delivery: "started" } },
    });
    expect(fake.v4Commands[0]!.payload).toMatchObject({
      text: "send now",
      heldQueueDisposition: "keepQueueAndSend",
    });
    expect(fake.calls).not.toContain("session/send");
    await vi.waitFor(() => {
      const states = client
        .sessionUpdates(SESSION)
        .filter((p) => p.update.sessionUpdate === "state_update");
      expect(states.at(-1)?.update).toMatchObject({ state: "idle" });
    });
  });
});

describe("v2 backend-owned turns", () => {
  it("runs a turn no loop owns through the full turn path instead of text forwarding", async () => {
    const fake = fakeBackend();
    const server = setup(fake.backend);
    const client = await attachedClient(server);
    await server.ensureBackgroundListener(ZSID);

    // A background task's notification turn starts while nothing is registered.
    fake.push([fake.ev("turn.started", "N1", { inputSource: "background_task" })]);
    await vi.waitFor(() =>
      expect([...server.pendingTurns.values()].some((t) => t.zcodeSid === ZSID)).toBe(true),
    );
    // BackgroundTaskListener + SessionTitleListener (2) plus the synchronously
    // attached orphan EventStreamListener (3) before the rest of the turn streams.
    await vi.waitFor(() => expect(fake.listenerCount()).toBe(3));
    fake.push([
      fake.ev("model.streaming", "N1", {
        kind: "text_delta",
        delta: "task done",
        assistantMessageId: "m_n",
      }),
      fake.ev("turn.completed", "N1", { resultType: "success" }),
    ]);
    await vi.waitFor(() =>
      expect(
        client
          .sessionUpdates(SESSION)
          .some((p) => p.update.sessionUpdate === "agent_message_chunk"),
      ).toBe(true),
    );
    await vi.waitFor(() =>
      expect([...server.pendingTurns.values()].some((t) => t.zcodeSid === ZSID)).toBe(false),
    );
    const kinds = client.updateKinds(SESSION);
    expect(kinds[0]).toBe("state_update");
    expect(client.sessionUpdates(SESSION)[0]?.update).toMatchObject({ state: "running" });
    // The idle snapshot closes the turn (the empty suggestions withdrawal may follow).
    const lastState = client
      .sessionUpdates(SESSION)
      .filter((p) => p.update.sessionUpdate === "state_update")
      .at(-1)?.update;
    expect(lastState).toMatchObject({ state: "idle" });
    // The withdrawal follows the idle snapshot — a tick later: the offer waits
    // out the detached compaction check the chain's finally armed, and the
    // turn deregisters before either lands.
    await vi.waitFor(() => {
      const settled = client.updateKinds(SESSION);
      expect(settled.indexOf("prompt_suggestions_update")).toBeGreaterThan(
        settled.lastIndexOf("state_update"),
      );
    });
    // Exactly one copy of the reply reached the client.
    expect(
      client.sessionUpdates(SESSION).filter((p) => JSON.stringify(p.update).includes("task done")),
    ).toHaveLength(1);
  });

  it("ends an adopted turn with its own usage and clocks on the idle snapshot", async () => {
    const fake = fakeBackend();
    const server = setup(fake.backend);
    const client = await attachedClient(server);
    await server.ensureBackgroundListener(ZSID);
    // The previous turn's clocks must not survive into this turn's snapshot
    // (observed live: a queued turn reporting its predecessor's 4s).
    noteV2TurnClocks(server, SESSION, {
      usage: { totalTokens: 99, inputTokens: 90, outputTokens: 9 },
      turnMs: 4414,
      llmMs: 4072,
    });

    fake.push([fake.ev("turn.started", "N1", { inputSource: "background_task" })]);
    await vi.waitFor(() => expect(fake.listenerCount()).toBe(3));
    fake.push([
      fake.ev("model.streaming", "N1", {
        kind: "text_delta",
        delta: "task done",
        assistantMessageId: "m_n",
      }),
      fake.ev("turn.completed", "N1", {
        resultType: "success",
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      }),
    ]);
    await vi.waitFor(() =>
      expect([...server.pendingTurns.values()].some((t) => t.zcodeSid === ZSID)).toBe(false),
    );
    const idle = client
      .sessionUpdates(SESSION)
      .filter((p) => p.update.sessionUpdate === "state_update")
      .find((p) => p.update.state === "idle")?.update;
    expect(idle).toMatchObject({
      state: "idle",
      stopReason: "end_turn",
    });
    expect(idle).not.toHaveProperty("usage");
    const idleIndex = client.sessionUpdates(SESSION).findIndex((p) => p.update === idle);
    const tokens = client
      .sessionUpdates(SESSION)
      .slice(0, idleIndex)
      .filter((p) => p.update.sessionUpdate === "token_usage");
    expect(tokens).toHaveLength(1);
    expect(tokens[0]?.update.usage).toEqual({
      totalTokens: 15,
      inputTokens: 10,
      outputTokens: 5,
    });
    const meta = (idle as { _meta?: { zcode?: Record<string, unknown> } })._meta?.zcode ?? {};
    expect(meta.turnMs).toBeTypeOf("number");
    expect(meta.turnMs).not.toBe(4414);
    expect(meta.llmMs).not.toBe(4072);
  });

  it("arms the detached auto-compact when an adopted turn ends — but not on a failed one", async () => {
    // On the V2 face most turns are backend-owned (queued prompts drained
    // after the last turn, background-task notification turns, `startNow`
    // preemptions). Until 2026-12-02 this path armed no compaction at all.
    vi.stubEnv("ZCODE_ACP_AUTO_COMPACT_THRESHOLD", "100000");
    const fake = fakeBackend();
    const origReq = fake.backend.request.bind(fake.backend);
    fake.backend.request = (async (id: number, method: string, params: Record<string, unknown>) =>
      method === "session/read"
        ? {
            result: {
              projection: { status: "idle", contextUsed: 250_000, contextWindow: 1_000_000 },
              settings: {},
            },
          }
        : origReq(id, method, params)) as typeof fake.backend.request;
    const server = setup(fake.backend);
    const client = await attachedClient(server);
    await server.ensureBackgroundListener(ZSID);

    const notifications = (turn: string) => [
      fake.ev("model.streaming", turn, {
        kind: "text_delta",
        delta: "task done",
        assistantMessageId: "m_n",
      }),
      fake.ev("turn.completed", turn, { resultType: "success" }),
    ];

    // A background-task notification turn ends normally: the context read
    // happens after the turn's idle transition and finds the threshold met.
    fake.push([fake.ev("turn.started", "N1", { inputSource: "background_task" })]);
    await vi.waitFor(() => expect(fake.listenerCount()).toBe(3));
    fake.push(notifications("N1"));
    await vi.waitFor(() => expect(fake.calls).toContain("session/compact"));
    await vi.waitFor(() => expect(server.autoCompactInFlight.has(ZSID)).toBe(false));
    const compactions = () => fake.calls.filter((m) => m === "session/compact").length;
    expect(compactions()).toBe(1);

    // A turn that FAILS arms nothing (same rule as the prompt pipeline) and
    // emits a visible error notice carrying the failure reason before idle.
    fake.push([fake.ev("turn.started", "N2", { inputSource: "background_task" })]);
    await vi.waitFor(() => expect(fake.listenerCount()).toBe(3));
    fake.push([
      fake.ev("model.streaming", "N2", {
        kind: "text_delta",
        delta: "half",
        assistantMessageId: "m_n2",
      }),
      fake.ev("turn.failed", "N2", { error: { message: "boom" } }),
    ]);
    await vi.waitFor(() =>
      expect([...server.pendingTurns.values()].some((t) => t.zcodeSid === ZSID)).toBe(false),
    );
    const notices = client
      .sessionUpdates(SESSION)
      .filter((p) => p.update.sessionUpdate === "notice");
    expect(notices.at(-1)?.update).toMatchObject({
      sessionUpdate: "notice",
      severity: "error",
      title: expect.stringContaining("boom"),
    });
    // Give a wrongly-armed compaction time to reach the wire.
    await new Promise((r) => setTimeout(r, 150));
    expect(compactions()).toBe(1);
  });

  it("adopts a live backend-owned turn synchronously without a blocking session/subscribe RPC", async () => {
    const fake = fakeBackend();
    const origReq = fake.backend.request.bind(fake.backend);
    let subscribeAfterAttach = 0;
    let blockSubscribe = false;
    fake.backend.request = (async (id, method, params, timeoutMs) => {
      if (method === "session/subscribe" && blockSubscribe) {
        subscribeAfterAttach++;
        return { error: { code: -32000, message: "timeout" } };
      }
      return origReq(id, method, params, timeoutMs);
    }) as typeof fake.backend.request;

    const server = setup(fake.backend);
    const client = await attachedClient(server);
    await server.ensureBackgroundListener(ZSID);
    blockSubscribe = true;

    // A rewind/queued turn starts while session/subscribe would time out on a
    // saturated large session — the live listener already rides the active stream.
    fake.push([fake.ev("turn.started", "R1", {})]);
    // Listener is registered synchronously on the same backend, so immediate
    // streaming events land without waiting on any subscribe round trip.
    fake.push([
      fake.ev("model.streaming", "R1", {
        kind: "text_delta",
        delta: "rewound reply",
        assistantMessageId: "m_r1",
      }),
      fake.ev("turn.completed", "R1", { resultType: "success" }),
    ]);

    await vi.waitFor(() =>
      expect(
        client
          .sessionUpdates(SESSION)
          .some((p) => p.update.sessionUpdate === "agent_message_chunk"),
      ).toBe(true),
    );
    await vi.waitFor(() =>
      expect([...server.pendingTurns.values()].some((t) => t.zcodeSid === ZSID)).toBe(false),
    );
    expect(subscribeAfterAttach).toBe(0);
    expect(
      client
        .sessionUpdates(SESSION)
        .filter((p) => p.update.sessionUpdate === "state_update")
        .at(-1)?.update,
    ).toMatchObject({ state: "idle", stopReason: "end_turn" });
  });

  it("keeps the session busy and skips queue drain nudge when adoption fails before turn end", async () => {
    const fake = fakeBackend({
      v4: (type) => ({ result: { status: "accepted", type } }),
    });
    const server = setup(fake.backend);
    const client = await attachedClient(server);
    await server.ensureBackgroundListener(ZSID);
    // Seed a queued auto-drain item in v4 state: a failed adopt must NOT nudge
    // it while the backend turn is still running.
    ingestV4Frame({
      frame: {
        topic: `conversation/${ZSID}`,
        payload: {
          kind: "snapshot",
          revision: 5,
          snapshot: {
            logEpoch: "ep1",
            queue: { items: [{ id: "q1", text: "queued" }], autoDrain: true },
          },
        },
      },
    });
    // Force the fallback adopt path to fail before entering runEventTurn.
    const origReq = fake.backend.request.bind(fake.backend);
    fake.backend.request = (async (id, method, params, timeoutMs) => {
      if (method === "session/subscribe") {
        return { error: { code: -32000, message: "timeout" } };
      }
      return origReq(id, method, params, timeoutMs);
    }) as typeof fake.backend.request;
    server.backend = null;
    server.ensureBackend = async () => fake.backend;

    const btl = server.backgroundListeners.get(ZSID)!;
    btl.handleEvent(fake.ev("turn.started", "F1", {}));

    await vi.waitFor(() => expect(server.foreignActiveTurns.get(ZSID)).toBe("F1"));
    await new Promise((r) => setTimeout(r, 30));
    expect(
      client
        .sessionUpdates(SESSION)
        .filter((p) => p.update.sessionUpdate === "state_update")
        .some((p) => p.update.state === "idle"),
    ).toBe(false);
    expect(fake.v4Commands.some((c) => c.type === "setAutoDrain")).toBe(false);
  });

  it("routes a V2 prompt through v4 sendText instead of legacy session/send while v4 control reports running", async () => {
    const fake = fakeBackend({
      v4: (type, _payload, env) =>
        type === "sendText"
          ? {
              result: {
                commandId: env.commandId,
                status: "accepted",
                result: { type: "inputAccepted", delivery: "queue", inputId: "in_live" },
              },
            }
          : { result: { status: "accepted" } },
    });
    const server = setup(fake.backend);
    const client = await attachedClient(server);
    ingestV4Frame({
      frame: {
        topic: `conversation/${ZSID}`,
        payload: {
          kind: "snapshot",
          revision: 9,
          snapshot: {
            logEpoch: "ep1",
            control: { phase: "running", canStop: true, stopState: "stoppable" },
            inputRouting: { mode: "enqueue" },
          },
        },
      },
    });

    const resp = await client.request("session/prompt", {
      sessionId: SESSION,
      prompt: [{ type: "text", text: "follow up" }],
    });
    expect(resp.result).toMatchObject({
      _meta: { zcode: { delivery: "queued", queueItemId: "queue_in_live" } },
    });
    expect(fake.calls).not.toContain("session/send");
    expect(fake.v4Commands.some((c) => c.type === "sendText")).toBe(true);

    // Backend respawn drops the dead backend's stale v4 control state.
    server.resetBackendGeneration();
    expect(isV4ForegroundActive(ZSID)).toBe(false);
  });

  it("settles idle with stopReason error when an adopted turn ends with turn.failed (never wedges running)", async () => {
    const fake = fakeBackend();
    const server = setup(fake.backend);
    const client = await attachedClient(server);
    await server.ensureBackgroundListener(ZSID);

    fake.push([fake.ev("turn.started", "E1", {})]);
    fake.push([
      fake.ev("turn.failed", "E1", {
        error: { message: "provider exploded", code: "500" },
      }),
    ]);

    await vi.waitFor(() =>
      expect([...server.pendingTurns.values()].some((t) => t.zcodeSid === ZSID)).toBe(false),
    );
    expect(server.foreignActiveTurns.has(ZSID)).toBe(false);
    const lastState = client
      .sessionUpdates(SESSION)
      .filter((p) => p.update.sessionUpdate === "state_update")
      .at(-1)?.update;
    expect(lastState).toMatchObject({
      state: "idle",
      stopReason: "error",
    });
  });

  it("defers the v4 queue drain nudge until detached auto-compact settles (no race with autoCompactInFlight)", async () => {
    vi.stubEnv("ZCODE_ACP_AUTO_COMPACT_THRESHOLD", "100000");
    let releaseRead!: () => void;
    const readGate = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    const fake = fakeBackend({
      v4: (type) => ({ result: { status: "accepted", type } }),
    });
    const server = setup(fake.backend);
    const origReq = fake.backend.request.bind(fake.backend);
    fake.backend.request = (async (id, method, params, timeoutMs) => {
      if (method === "session/read" && server.autoCompactInFlight.has(ZSID)) {
        // Hold auto-compact's own threshold check so autoCompactInFlight stays
        // raised across the turn's finally block (reproduces the below-threshold
        // race where nudgeV4QueueDrain fired before session/read returned).
        await readGate;
        return {
          result: {
            projection: { status: "idle", contextUsed: 50_000, contextWindow: 1_000_000 },
            settings: {},
          },
        };
      }
      return origReq(id, method, params, timeoutMs);
    }) as typeof fake.backend.request;

    const client = await attachedClient(server);
    await server.ensureBackgroundListener(ZSID);

    // Turn 1 starts idle (legacy session/send); while it runs, the user queues
    // a follow-up item in upstream's v4 queue, then Turn 1 completes.
    const promptDone = client.request("session/prompt", {
      sessionId: SESSION,
      prompt: [{ type: "text", text: "first" }],
    });
    await vi.waitFor(() => expect(fake.calls).toContain("session/send"));
    fake.push([fake.ev("turn.started", "T1", { messageId: "m_u1", input: "first" })]);
    await promptDone;
    ingestV4Frame({
      frame: {
        topic: `conversation/${ZSID}`,
        payload: {
          kind: "snapshot",
          revision: 12,
          snapshot: {
            logEpoch: "ep1",
            queue: { items: [{ queueItemId: "q1", text: "queued follow-up" }], autoDrain: true },
          },
        },
      },
    });
    fake.push([
      fake.ev("model.streaming", "T1", {
        kind: "text_delta",
        delta: "done",
        assistantMessageId: "m_a1",
      }),
      fake.ev("turn.completed", "T1", { resultType: "success" }),
    ]);
    await vi.waitFor(() => expect(server.autoCompactInFlight.has(ZSID)).toBe(true));

    // While autoCompactInFlight is active, the drain nudge MUST NOT fire.
    await new Promise((r) => setTimeout(r, 40));
    expect(fake.v4Commands.some((c) => c.type === "setAutoDrain")).toBe(false);

    // Once the below-threshold check settles, autoCompactInFlight clears and
    // the drain nudge fires cleanly.
    releaseRead();
    await vi.waitFor(() => expect(server.autoCompactInFlight.has(ZSID)).toBe(false));
    await vi.waitFor(() =>
      expect(fake.v4Commands.some((c) => c.type === "setAutoDrain")).toBe(true),
    );
  });

  it("nudges the queue drain on a cancel despite the tracker still reading the turn as running", async () => {
    // Upstream publishes no phase change for a stop-terminated turn: the
    // tracker's control.phase stays "running" long after the stop pair killed
    // the generation, so the settle-time nudge must bypass that guard alone or
    // the queued item strands forever (observed live 2026-12-11, three probe
    // runs).
    let ev!: ReturnType<typeof fakeBackend>["ev"];
    // The turn starts and never completes on its own; the cancel must end it.
    const fake = fakeBackend({
      onSend: () => [
        ev("turn.started", "T1", {
          messageId: "msg_1",
          input: "first",
          foregroundExecutionId: "fx_1",
        }),
      ],
      v4: (type) => ({ result: { status: "accepted", type } }),
    });
    ev = fake.ev;
    const server = setup(fake.backend);
    const client = await attachedClient(server);
    await server.ensureBackgroundListener(ZSID);

    const response = await client.request("session/prompt", {
      sessionId: SESSION,
      prompt: [{ type: "text", text: "first" }],
    });
    expect(response.result).toMatchObject({ messageId: "msg_1" });
    // The queue arms with a follow-up while the turn runs, and the tracker
    // reports a foreground phase — as at a real cancel, where the phase patch
    // never arrives.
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
    await client.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: SESSION } });
    await vi.waitFor(() =>
      expect([...server.pendingTurns.values()].some((t) => t.zcodeSid === ZSID)).toBe(false),
    );
    await vi.waitFor(() =>
      expect(fake.v4Commands.some((c) => c.type === "setAutoDrain")).toBe(true),
    );
  });

  it("still skips the queue drain for a natural end while the tracker reads a foreground phase", async () => {
    vi.stubEnv("ZCODE_ACP_AUTO_COMPACT_THRESHOLD", "100000");
    const fake = fakeBackend({
      v4: (type) => ({ result: { status: "accepted", type } }),
    });
    const server = setup(fake.backend);
    const client = await attachedClient(server);
    await server.ensureBackgroundListener(ZSID);

    const promptDone = client.request("session/prompt", {
      sessionId: SESSION,
      prompt: [{ type: "text", text: "first" }],
    });
    await vi.waitFor(() => expect(fake.calls).toContain("session/send"));
    fake.push([fake.ev("turn.started", "T1", { messageId: "m_u1", input: "first" })]);
    await promptDone;
    // A live turn keeps the foreground phase and a queued item armed: only the
    // cancel bypass reads past that guard.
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
    fake.push([
      fake.ev("model.streaming", "T1", {
        kind: "text_delta",
        delta: "done",
        assistantMessageId: "m_a1",
      }),
      fake.ev("turn.completed", "T1", { resultType: "success" }),
    ]);
    await vi.waitFor(() =>
      expect([...server.pendingTurns.values()].some((t) => t.zcodeSid === ZSID)).toBe(false),
    );
    await new Promise((r) => setTimeout(r, 40));
    expect(fake.v4Commands.some((c) => c.type === "setAutoDrain")).toBe(false);
  });

  it("adopts a real queued user turn (with messageId) even while autoCompactInFlight is set, but still skips compact's internal turn", async () => {
    const fake = fakeBackend();
    const server = setup(fake.backend);
    const client = await attachedClient(server);
    await server.ensureBackgroundListener(ZSID);
    server.autoCompactInFlight.add(ZSID);

    // Compaction's own internal turn (model-only, no messageId) is ignored.
    fake.push([
      fake.ev("turn.started", "C1", {
        input: "/compact",
        inputVisibility: "model-only",
      }),
    ]);
    await new Promise((r) => setTimeout(r, 20));
    expect([...server.pendingTurns.values()].some((t) => t.zcodeSid === ZSID)).toBe(false);
    expect(server.foreignActiveTurns.has(ZSID)).toBe(false);

    // Background-task notification turns also carry inputVisibility="model-only"
    // upstream and MUST still be adopted even while autoCompactInFlight is set.
    fake.push([
      fake.ev("turn.started", "BG1", {
        inputSource: "background_task",
        inputVisibility: "model-only",
      }),
      fake.ev("model.streaming", "BG1", {
        kind: "text_delta",
        delta: "bg done",
        assistantMessageId: "m_bg_a1",
      }),
      fake.ev("turn.completed", "BG1", { resultType: "success" }),
    ]);
    await vi.waitFor(() =>
      expect(
        client
          .sessionUpdates(SESSION)
          .some(
            (p) =>
              p.update.sessionUpdate === "agent_message_chunk" &&
              (p.update.content as { text?: string } | undefined)?.text === "bg done",
          ),
      ).toBe(true),
    );
    await vi.waitFor(() =>
      expect([...server.pendingTurns.values()].some((t) => t.zcodeSid === ZSID)).toBe(false),
    );

    // A real user turn promoted upstream while autoCompactInFlight is still
    // raised carries `messageId` and MUST be adopted and streamed to V2 clients.
    fake.push([
      fake.ev("turn.started", "Q1", {
        messageId: "m_queued_1",
        input: "queued prompt",
      }),
      fake.ev("model.streaming", "Q1", {
        kind: "text_delta",
        delta: "queued reply",
        assistantMessageId: "m_queued_a1",
      }),
      fake.ev("turn.completed", "Q1", { resultType: "success" }),
    ]);

    await vi.waitFor(() =>
      expect(
        client
          .sessionUpdates(SESSION)
          .some(
            (p) => p.update.sessionUpdate === "user_message" && p.update.messageId === "m_queued_1",
          ),
      ).toBe(true),
    );
    await vi.waitFor(() =>
      expect(
        client
          .sessionUpdates(SESSION)
          .some(
            (p) =>
              p.update.sessionUpdate === "agent_message_chunk" &&
              (p.update.content as { text?: string } | undefined)?.text === "queued reply",
          ),
      ).toBe(true),
    );
    server.autoCompactInFlight.delete(ZSID);
  });

  it("nudges the v4 queue after a manual /compact settles", async () => {
    const fake = fakeBackend({
      v4: (type) => ({ result: { status: "accepted", type } }),
    });
    const server = setup(fake.backend);
    await attachedClient(server);
    ingestV4Frame({
      frame: {
        topic: `conversation/${ZSID}`,
        payload: {
          kind: "snapshot",
          revision: 15,
          snapshot: {
            logEpoch: "ep1",
            queue: { items: [{ queueItemId: "q_after_compact", text: "next" }], autoDrain: true },
          },
        },
      },
    });

    await compact(server, { sessionId: SESSION }, server.clients.broadcast());

    await vi.waitFor(() =>
      expect(fake.v4Commands.some((c) => c.type === "setAutoDrain")).toBe(true),
    );
  });

  it("hands off a chained turn.started that arrived during runOneTurn's completion diff instead of dropping it", async () => {
    let releaseDiffRead!: () => void;
    const diffGate = new Promise<void>((resolve) => {
      releaseDiffRead = resolve;
    });
    let diffBlocked = false;
    const fake = fakeBackend();
    const origReq = fake.backend.request.bind(fake.backend);
    fake.backend.request = (async (id, method, params, timeoutMs) => {
      if (method === "session/messages" && diffBlocked) {
        diffBlocked = false;
        await diffGate;
      }
      return origReq(id, method, params, timeoutMs);
    }) as typeof fake.backend.request;

    const server = setup(fake.backend);
    const client = await attachedClient(server);
    await server.ensureBackgroundListener(ZSID);

    const promptDone = client.request("session/prompt", {
      sessionId: SESSION,
      prompt: [{ type: "text", text: "first" }],
    });
    await vi.waitFor(() => expect(fake.calls).toContain("session/send"));
    diffBlocked = true;
    fake.push([
      fake.ev("turn.started", "T1", { messageId: "m_u1", input: "first" }),
      fake.ev("model.streaming", "T1", {
        kind: "text_delta",
        delta: "first reply",
        assistantMessageId: "m_a1",
      }),
      fake.ev("turn.completed", "T1", { resultType: "success" }),
    ]);
    await promptDone;
    // Wait until runEventTurn is paused inside the completion-diff session/messages
    // read (turn.primaryDone is still false, so BackgroundTaskListener's adoptForV2
    // sees the turn as owned and skips it).
    await vi.waitFor(() => expect(diffBlocked).toBe(false));

    fake.push([
      fake.ev("turn.started", "T2", { messageId: "m_u2", input: "second queued" }),
      fake.ev("model.streaming", "T2", {
        kind: "text_delta",
        delta: "second reply",
        assistantMessageId: "m_a2",
      }),
      fake.ev("turn.completed", "T2", { resultType: "success" }),
    ]);
    releaseDiffRead();

    await vi.waitFor(() =>
      expect(
        client
          .sessionUpdates(SESSION)
          .some((p) => p.update.sessionUpdate === "user_message" && p.update.messageId === "m_u2"),
      ).toBe(true),
    );
    await vi.waitFor(() =>
      expect(
        client
          .sessionUpdates(SESSION)
          .some(
            (p) =>
              p.update.sessionUpdate === "agent_message_chunk" &&
              (p.update.content as { text?: string } | undefined)?.text === "second reply",
          ),
      ).toBe(true),
    );
  });

  it("a background_task turn that armed forwarding during the completion diff is not rendered twice by the hand-off", async () => {
    // Same window as above, but the chained turn is a finished subagent's
    // notification turn: with no held prompt the BackgroundTaskListener arms
    // its text forwarding at that turn.started and forwards every delta. The
    // orphan loop the finally hands the turn to must not dispatch them again
    // — live clients saw each chunk twice (text stuttering mid-sentence).
    let releaseDiffRead!: () => void;
    const diffGate = new Promise<void>((resolve) => {
      releaseDiffRead = resolve;
    });
    let diffBlocked = false;
    const fake = fakeBackend();
    const origReq = fake.backend.request.bind(fake.backend);
    fake.backend.request = (async (id, method, params, timeoutMs) => {
      if (method === "session/messages" && diffBlocked) {
        diffBlocked = false;
        await diffGate;
      }
      return origReq(id, method, params, timeoutMs);
    }) as typeof fake.backend.request;

    const server = setup(fake.backend);
    const client = await attachedClient(server);
    await server.ensureBackgroundListener(ZSID);

    const promptDone = client.request("session/prompt", {
      sessionId: SESSION,
      prompt: [{ type: "text", text: "first" }],
    });
    await vi.waitFor(() => expect(fake.calls).toContain("session/send"));
    diffBlocked = true;
    fake.push([
      fake.ev("turn.started", "T1", { messageId: "m_u1", input: "first" }),
      fake.ev("model.streaming", "T1", {
        kind: "text_delta",
        delta: "first reply",
        assistantMessageId: "m_a1",
      }),
      fake.ev("turn.completed", "T1", { resultType: "success" }),
    ]);
    await promptDone;
    await vi.waitFor(() => expect(diffBlocked).toBe(false));

    // The notification turn starts while the loop is still inside its
    // completion diff, and streams while the hand-off is being decided.
    const chunksOf = (text: string) =>
      client
        .sessionUpdates(SESSION)
        .filter(
          (p) =>
            p.update.sessionUpdate === "agent_message_chunk" &&
            (p.update.content as { text?: string } | undefined)?.text === text,
        ).length;
    fake.push([
      fake.ev("turn.started", "T2", { inputSource: "background_task" }),
      fake.ev("model.streaming", "T2", {
        kind: "text_delta",
        delta: "bg part 1 ",
        assistantMessageId: "m_a2",
      }),
    ]);
    releaseDiffRead();
    // Let the prompt's finally decide the hand-off before the turn goes on.
    await new Promise((resolve) => setTimeout(resolve, 200));
    fake.push([
      fake.ev("model.streaming", "T2", {
        kind: "text_delta",
        delta: "part 2",
        assistantMessageId: "m_a2",
      }),
      fake.ev("turn.completed", "T2", { resultType: "success" }),
    ]);
    await vi.waitFor(() =>
      expect([...server.pendingTurns.values()].some((t) => t.zcodeSid === ZSID)).toBe(false),
    );
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(chunksOf("bg part 1 ")).toBe(1);
    expect(chunksOf("part 2")).toBe(1);
  });

  it("a held chain keeps a notification turn that starts during an adopted member's completion diff to one loop", async () => {
    // Observed live 2026-12-24: the prompt held for subagent work, adopted one
    // notification turn, and the NEXT notification turn started 18 ms after
    // that member's turn.completed — while the loop was still inside its
    // completion diff. adoptForV2 read the loop as "on its way out" (the
    // earlier hold had set primaryDone, the adoption had cleared holding)
    // and handed the turn to an orphan loop; the prompt loop then re-armed
    // its hold and adopted the same turn at its own filter. Two loops
    // streamed one turn, and every delta reached the clients twice.
    let releaseDiffRead!: () => void;
    const diffGate = new Promise<void>((resolve) => {
      releaseDiffRead = resolve;
    });
    let diffBlocked = false;
    const fake = fakeBackend({
      onSend: () => [
        fake.ev("turn.started", "T1", { messageId: "m_u1", input: "first" }),
        fake.ev("model.streaming", "T1", {
          kind: "text_delta",
          delta: "first reply",
          assistantMessageId: "m_a1",
        }),
        fake.ev("session.updated", undefined, {
          taskId: "bg1",
          taskKind: "subagent",
          status: "running",
          description: "research",
        }),
        fake.ev("turn.completed", "T1", { resultType: "success" }),
      ],
    });
    const origReq = fake.backend.request.bind(fake.backend);
    fake.backend.request = (async (id, method, params, timeoutMs) => {
      if (method === "session/messages" && diffBlocked) {
        diffBlocked = false;
        await diffGate;
      }
      return origReq(id, method, params, timeoutMs);
    }) as typeof fake.backend.request;

    const server = setup(fake.backend);
    const client = await attachedClient(server);
    client.autoAnswer = () => ({ outcome: { outcome: "selected", optionId: "allow_once" } });
    await server.ensureBackgroundListener(ZSID);
    const chunksOf = (text: string) =>
      client
        .sessionUpdates(SESSION)
        .filter(
          (p) =>
            p.update.sessionUpdate === "agent_message_chunk" &&
            (p.update.content as { text?: string } | undefined)?.text === text,
        ).length;
    const loops = () => [...server.pendingTurns.values()].filter((t) => t.zcodeSid === ZSID);
    const delta = (turnId: string, text: string, messageId: string) =>
      fake.ev("model.streaming", turnId, {
        kind: "text_delta",
        delta: text,
        assistantMessageId: messageId,
      });

    const promptDone = client.request("session/prompt", {
      sessionId: SESSION,
      prompt: [{ type: "text", text: "first" }],
    });
    // V2 answers at insertion; the turn itself reports through state_update.
    await promptDone;
    // Own turn done, subagent bg1 outstanding: the prompt holds.
    await vi.waitFor(() =>
      expect(loops().some((t) => t.holding === true && t.primaryDone === true)).toBe(true),
    );

    // The first notification turn starts while the prompt holds: adopted there.
    fake.push([fake.ev("turn.started", "N1", { inputSource: "background_task" })]);
    await vi.waitFor(() => expect(loops().some((t) => t.holding === false)).toBe(true));
    expect(loops()).toHaveLength(1);

    // N1 ends and the loop sits down in its completion diff.
    diffBlocked = true;
    fake.push([
      delta("N1", "n1 reply", "m_n1"),
      fake.ev("turn.completed", "N1", { resultType: "success" }),
    ]);
    await vi.waitFor(() => expect(chunksOf("n1 reply")).toBe(1));
    await vi.waitFor(() => expect(diffBlocked).toBe(false));

    // The next notification turn starts inside that window, with a tool call
    // of its own.
    fake.push([
      fake.ev("turn.started", "N2", { inputSource: "background_task" }),
      fake.ev("tool.updated", "N2", { kind: "scheduled", toolCallId: "c_n2", toolName: "Read" }),
      delta("N2", "n2 a", "m_n2"),
    ]);
    releaseDiffRead();
    await vi.waitFor(() => expect(chunksOf("n2 a")).toBeGreaterThan(0));
    await new Promise((resolve) => setTimeout(resolve, 300));

    fake.push([
      fake.ev("tool.updated", "N2", {
        kind: "result",
        toolCallId: "c_n2",
        toolName: "Read",
        result: "ok",
      }),
      delta("N2", "n2 b", "m_n2"),
      fake.ev("turn.completed", "N2", { resultType: "success" }),
      fake.ev("session.updated", undefined, {
        taskId: "bg1",
        taskKind: "subagent",
        status: "completed",
      }),
    ]);
    // The chain ends after the hold's 2s grace.
    await vi.waitFor(() => expect(loops()).toHaveLength(0), { timeout: 6_000 });
    await new Promise((resolve) => setTimeout(resolve, 200));

    for (const text of ["first reply", "n1 reply", "n2 a", "n2 b"]) {
      expect(chunksOf(text), `chunk "${text}"`).toBe(1);
    }
    // One loop, and the full turn path: had the listener armed its text
    // forwarding at that turn.started, the hold filter would have left the
    // turn to it — text only, no tool card.
    const card = client
      .sessionUpdates(SESSION)
      .map((p) => p.update)
      .filter((update) => update.toolCallId === "c_n2");
    expect(card.length, "the window turn's tool card").toBeGreaterThan(0);
    expect(card.filter((update) => update.status === "completed")).toHaveLength(1);
  }, 15_000);

  it("a held chain steps aside when an orphan loop was handed the turn it meant to adopt", async () => {
    // The reading adoptForV2 takes of the roster can be stale by the time the
    // loop's completion diff returns: no subagent work was outstanding when
    // the next turn started (so the turn went to an orphan loop), and a
    // subagent was sighted again inside the window. The chain is the orphan's
    // from that turn on — the prompt loop ends instead of re-arming its hold
    // beside it and streaming the same turn a second time.
    let releaseDiffRead!: () => void;
    const diffGate = new Promise<void>((resolve) => {
      releaseDiffRead = resolve;
    });
    let diffBlocked = false;
    const fake = fakeBackend({
      onSend: () => [
        fake.ev("turn.started", "T1", { messageId: "m_u1", input: "first" }),
        fake.ev("model.streaming", "T1", {
          kind: "text_delta",
          delta: "first reply",
          assistantMessageId: "m_a1",
        }),
        fake.ev("session.updated", undefined, {
          taskId: "bg1",
          taskKind: "subagent",
          status: "running",
          description: "research",
        }),
        fake.ev("turn.completed", "T1", { resultType: "success" }),
      ],
    });
    const origReq = fake.backend.request.bind(fake.backend);
    fake.backend.request = (async (id, method, params, timeoutMs) => {
      if (method === "session/messages" && diffBlocked) {
        diffBlocked = false;
        await diffGate;
      }
      return origReq(id, method, params, timeoutMs);
    }) as typeof fake.backend.request;

    const server = setup(fake.backend);
    const client = await attachedClient(server);
    await server.ensureBackgroundListener(ZSID);
    const chunksOf = (text: string) =>
      client
        .sessionUpdates(SESSION)
        .filter(
          (p) =>
            p.update.sessionUpdate === "agent_message_chunk" &&
            (p.update.content as { text?: string } | undefined)?.text === text,
        ).length;
    const loops = () => [...server.pendingTurns.values()].filter((t) => t.zcodeSid === ZSID);
    const delta = (turnId: string, text: string, messageId: string) =>
      fake.ev("model.streaming", turnId, {
        kind: "text_delta",
        delta: text,
        assistantMessageId: messageId,
      });
    const task = (taskId: string, status: string) =>
      fake.ev("session.updated", undefined, { taskId, taskKind: "subagent", status });

    await client.request("session/prompt", {
      sessionId: SESSION,
      prompt: [{ type: "text", text: "first" }],
    });
    await vi.waitFor(() =>
      expect(loops().some((t) => t.holding === true && t.primaryDone === true)).toBe(true),
    );
    fake.push([fake.ev("turn.started", "N1", { inputSource: "background_task" })]);
    await vi.waitFor(() => expect(loops().some((t) => t.holding === false)).toBe(true));

    diffBlocked = true;
    fake.push([
      delta("N1", "n1 reply", "m_n1"),
      fake.ev("turn.completed", "N1", { resultType: "success" }),
    ]);
    await vi.waitFor(() => expect(chunksOf("n1 reply")).toBe(1));
    await vi.waitFor(() => expect(diffBlocked).toBe(false));

    // Nothing outstanding when the next turn starts: it goes to an orphan
    // loop. Then a subagent is sighted again before the diff returns.
    fake.push([task("bg1", "completed")]);
    await new Promise((resolve) => setImmediate(resolve));
    fake.push([fake.ev("turn.started", "N2", { inputSource: "background_task" })]);
    await vi.waitFor(() => expect(loops().some((t) => t.adoptNextTurn === true)).toBe(true));
    fake.push([task("bg2", "running"), delta("N2", "n2 a", "m_n2")]);
    releaseDiffRead();

    await vi.waitFor(
      () => expect(loops().every((t) => t.adoptNextTurn === true)).toBe(true),
      "the prompt loop must not hold beside the orphan",
    );
    fake.push([
      delta("N2", "n2 b", "m_n2"),
      fake.ev("turn.completed", "N2", { resultType: "success" }),
      task("bg2", "completed"),
    ]);
    await vi.waitFor(() => expect(loops()).toHaveLength(0), { timeout: 6_000 });
    await new Promise((resolve) => setTimeout(resolve, 200));

    for (const text of ["first reply", "n1 reply", "n2 a", "n2 b"]) {
      expect(chunksOf(text), `chunk "${text}"`).toBe(1);
    }
  }, 15_000);

  it("a notification turn that starts while an adopted member is still running is rendered once", async () => {
    // The member's terminal never reached the loop (lost on the stream), so
    // it reads "done with its first turn, not holding" exactly like a chain
    // loop between two members — but it DROPS the new turn's events (its
    // translator defers background turns). Only the loop's own
    // `betweenMembers` mark tells the two states apart: read as "about to
    // re-hold", the turn got neither the forwarding nor an orphan loop.
    const fake = fakeBackend({
      onSend: () => [
        fake.ev("turn.started", "T1", { messageId: "m_u1", input: "first" }),
        fake.ev("model.streaming", "T1", {
          kind: "text_delta",
          delta: "first reply",
          assistantMessageId: "m_a1",
        }),
        fake.ev("session.updated", undefined, {
          taskId: "bg1",
          taskKind: "subagent",
          status: "running",
          description: "research",
        }),
        fake.ev("turn.completed", "T1", { resultType: "success" }),
      ],
    });
    const server = setup(fake.backend);
    const client = await attachedClient(server);
    await server.ensureBackgroundListener(ZSID);
    const chunksOf = (text: string) =>
      client
        .sessionUpdates(SESSION)
        .filter(
          (p) =>
            p.update.sessionUpdate === "agent_message_chunk" &&
            (p.update.content as { text?: string } | undefined)?.text === text,
        ).length;
    const loops = () => [...server.pendingTurns.values()].filter((t) => t.zcodeSid === ZSID);
    const delta = (turnId: string, text: string, messageId: string) =>
      fake.ev("model.streaming", turnId, {
        kind: "text_delta",
        delta: text,
        assistantMessageId: messageId,
      });

    await client.request("session/prompt", {
      sessionId: SESSION,
      prompt: [{ type: "text", text: "first" }],
    });
    await vi.waitFor(() =>
      expect(loops().some((t) => t.holding === true && t.primaryDone === true)).toBe(true),
    );
    // The first notification turn is adopted and runs.
    fake.push([
      fake.ev("turn.started", "N1", { inputSource: "background_task" }),
      delta("N1", "n1 reply", "m_n1"),
    ]);
    await vi.waitFor(() => expect(chunksOf("n1 reply")).toBe(1));
    expect(loops().some((t) => t.betweenMembers === true)).toBe(false);

    // The next one starts before N1's terminal ever arrives.
    fake.push([
      fake.ev("turn.started", "N2", { inputSource: "background_task" }),
      delta("N2", "n2 a", "m_n2"),
    ]);
    await vi.waitFor(() => expect(chunksOf("n2 a")).toBe(1));

    // The prompt loop never gets N1's terminal, so the chain is stopped here.
    await client.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: SESSION } });
    fake.push([fake.ev("turn.completed", "N2", { resultType: "success" })]);
    await vi.waitFor(() => expect(loops()).toHaveLength(0), { timeout: 6_000 });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(chunksOf("n1 reply")).toBe(1);
    expect(chunksOf("n2 a")).toBe(1);
  }, 15_000);

  /**
   * The next prompt is queued behind a running one (the v4 command alone
   * carries it) and ESC ends that turn: the queued turn then begins as a
   * backend-owned one. A stopped prompt never runs its completion diff, so
   * its messages stay after the differ's anchor.
   */
  async function stoppedPromptThenBackendTurn(second: {
    streamed: boolean;
    reply: string;
  }): Promise<{ chunksOf: (text: string) => number; client: TestClient }> {
    let ev!: ReturnType<typeof fakeBackend>["ev"];
    const store: ZcodeMessage[] = [];
    const fake = fakeBackend({
      onSend: () => [
        ev("turn.started", "T1", { messageId: "m_u1", input: "first" }),
        ev("model.streaming", "T1", {
          kind: "text_delta",
          delta: "first reply",
          assistantMessageId: "m_a1",
        }),
      ],
      messages: () => store.slice(),
      v4: (type, _payload, env) =>
        type === "sendText"
          ? {
              result: {
                commandId: env.commandId,
                status: "accepted",
                result: { type: "inputAccepted", delivery: "queue", inputId: "in_2" },
              },
            }
          : { result: { status: "accepted" } },
    });
    ev = fake.ev;
    const server = setup(fake.backend);
    const client = await attachedClient(server);
    await server.ensureBackgroundListener(ZSID);
    const msg = (id: string, role: string, text: string): ZcodeMessage =>
      ({ info: { id, role }, parts: [{ type: "text", text }] }) as ZcodeMessage;
    const chunksOf = (text: string) =>
      client
        .sessionUpdates(SESSION)
        .filter(
          (p) =>
            p.update.sessionUpdate === "agent_message_chunk" &&
            (p.update.content as { text?: string } | undefined)?.text === text,
        ).length;

    const first = client.request("session/prompt", {
      sessionId: SESSION,
      prompt: [{ type: "text", text: "first" }],
    });
    await vi.waitFor(() => expect(chunksOf("first reply")).toBe(1));
    store.push(msg("m_u1", "user", "first"), msg("m_a1", "assistant", "first reply"));
    const queued = client.request("session/prompt", {
      sessionId: SESSION,
      prompt: [{ type: "text", text: "second" }],
    });
    await vi.waitFor(() => expect(fake.v4Commands.some((c) => c.type === "sendText")).toBe(true));
    await client.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: SESSION } });
    await vi.waitFor(() =>
      expect([...server.pendingTurns.values()].some((t) => t.zcodeSid === ZSID)).toBe(false),
    );
    await first;
    store.push(msg("m_u2", "user", "second"), msg("m_a2", "assistant", second.reply));
    fake.push([
      fake.ev("turn.completed", "T1", {
        resultType: "cancelled",
        usage: { inputTokens: 7, outputTokens: 3 },
      }),
      fake.ev("turn.started", "T2", { messageId: "m_u2", input: "second" }),
      ...(second.streamed
        ? [
            fake.ev("model.streaming", "T2", {
              kind: "text_delta",
              delta: second.reply,
              assistantMessageId: "m_a2",
            }),
          ]
        : []),
      fake.ev("turn.completed", "T2", {
        resultType: "success",
        usage: { inputTokens: 11, outputTokens: 4 },
      }),
    ]);
    await queued;
    await vi.waitFor(() =>
      expect([...server.pendingTurns.values()].some((t) => t.zcodeSid === ZSID)).toBe(false),
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    return { chunksOf, client };
  }

  it("does not replay a stopped prompt's reply at the end of the backend-owned turn after it", async () => {
    // The adopted turn's completion diff read the stopped turn's messages
    // after the anchor and re-sent its reply under its own (observed live
    // 2026-12-11).
    const { chunksOf } = await stoppedPromptThenBackendTurn({
      streamed: true,
      reply: "second reply",
    });
    expect(chunksOf("first reply")).toBe(1);
    expect(chunksOf("second reply")).toBe(1);
  });

  it("still replays the backend-owned turn's own reply that never streamed", async () => {
    // The baseline stops before the adopted turn's own messages.
    const { chunksOf } = await stoppedPromptThenBackendTurn({
      streamed: false,
      reply: "second reply",
    });
    expect(chunksOf("first reply")).toBe(1);
    expect(chunksOf("second reply")).toBe(1);
  });

  it("reports the stopped turn's tokens to the session total alone, and the next turn's as its own", async () => {
    // The stopped turn's terminal reaches no turn loop: the background
    // listener reports it, to the session total ALONE — it belongs to no
    // foreground work a client is adding up. The next turn's reaches the
    // listener AND the loop that adopts it — the ledger keeps that to the
    // loop's one report, its `token_usage` included.
    const { client } = await stoppedPromptThenBackendTurn({
      streamed: true,
      reply: "second reply",
    });
    const tokens = client
      .sessionUpdates(SESSION)
      .filter((p) => p.update.sessionUpdate === "token_usage")
      .map((p) => (p.update.usage as { totalTokens: number }).totalTokens);
    expect(tokens).toEqual([15]);
    const cumulative = client
      .sessionUpdates(SESSION)
      .filter(
        (p) => p.update.sessionUpdate === "usage_update" && p.update.cumulativeUsage !== undefined,
      )
      .map((p) => (p.update.cumulativeUsage as { totalTokens: number }).totalTokens);
    expect(cumulative).toEqual([10, 25]);
  });
});

describe("v2 session/close", () => {
  it("rechecks holders after the force-settle window before retiring", async () => {
    const fake = fakeBackend();
    const server = setup(fake.backend);
    const first = await attachedClient(server);
    await connectV2(server);
    const firstHandle = server.clients.v2Handles()[0]!;
    const secondHandle = server.clients.v2Handles()[1]!;
    const forget = vi.spyOn(server.v2, "forget");
    server.markSessionActive(SESSION);
    server.pendingTurns.set("running", { zcodeSid: ZSID, cancelled: false });
    setForceSettleMsForTests(150);

    const closing = first.request("session/close", { sessionId: SESSION });
    await new Promise((resolve) => setTimeout(resolve, 20));
    // A resume is held under the id its client quoted — here the backend's —
    // before the bridge maps that spelling to the conversation.
    expect(server.sessionAliases(SESSION)).not.toContain(ZSID);
    const resume = server.clients.beginV2Resume(secondHandle, ZSID, {
      matchesSession: (sid) => sid === ZSID,
      parentOf: () => undefined,
      replay: false,
    });
    expect(resume).not.toBeNull();

    const response = await closing;
    expect(response.result).toEqual({});
    expect(server.clients.holdersOf([SESSION, ZSID])).toEqual([secondHandle]);
    expect(fake.sends).not.toContain("session/close");
    expect(server.sessionSummaries.has(SESSION)).toBe(true);
    expect(isClosedSessionId(SESSION)).toBe(false);
    expect(isClosedSessionId(ZSID)).toBe(false);
    expect(firstHandle.closed.has(SESSION)).toBe(true);
    expect(forget).not.toHaveBeenCalled();
    await resume!.finish();
  });

  it("keeps explicit remote force close unconditional while a holder attaches", async () => {
    const fake = fakeBackend();
    const server = setup(fake.backend);
    await attachedClient(server);
    await connectV2(server);
    const secondHandle = server.clients.v2Handles()[1]!;
    server.markSessionActive(SESSION);
    server.pendingTurns.set("running", { zcodeSid: ZSID, cancelled: false });
    setForceSettleMsForTests(150);

    const closing = retireSession(server, SESSION, { force: true });
    await new Promise((resolve) => setTimeout(resolve, 20));
    secondHandle.attached.add(SESSION);

    const outcome = await closing;
    expect(outcome).toMatchObject({ aliases: expect.arrayContaining([SESSION]) });
    expect(fake.sends).toContain("session/close");
    expect(server.sessionSummaries.has(SESSION)).toBe(false);
    expect(server.discoveryRetiredAt.has(SESSION)).toBe(true);
    expect(isClosedSessionId(SESSION)).toBe(true);
  });

  it("stops the work only when no other connection holds the conversation", async () => {
    const fake = fakeBackend();
    const server = setup(fake.backend);
    const first = await attachedClient(server);
    const second = await connectV2(server);
    server.clients.v2Handles()[1]!.attached.add(SESSION);

    server.markSessionActive(SESSION);
    const whileHeld = await first.request("session/close", { sessionId: SESSION });
    expect(whileHeld.result).toEqual({});
    const last = await second.request("session/close", { sessionId: SESSION });
    expect(last.result).toMatchObject({ _meta: { zcode: { retired: true } } });
    expect(server.clients.holdersOf([SESSION])).toHaveLength(0);
  });
});

describe("projection", () => {
  it("maps V1 updates onto their V2 forms", () => {
    expect(
      projectUpdate({ sessionUpdate: "current_mode_update", currentModeId: "build" }),
    ).toBeNull();
    expect(
      projectUpdate({
        sessionUpdate: "tool_call",
        toolCallId: "c1",
        name: "edit",
        title: "Edit",
        kind: "edit",
        status: "pending",
        _meta: { claudeCode: { toolName: "Edit" } },
        content: [{ type: "diff", path: "/tmp/a.ts", oldText: "x", newText: "y" }],
      }),
    ).toMatchObject({
      sessionUpdate: "tool_call_update",
      name: "edit",
      content: [
        {
          type: "diff",
          changes: [{ operation: "modify", path: "/tmp/a.ts" }],
          patch: {
            format: "git_patch",
            text: [
              "diff --git /tmp/a.ts /tmp/a.ts",
              "--- /tmp/a.ts",
              "+++ /tmp/a.ts",
              "@@ -1,1 +1,1 @@",
              "-x",
              "+y",
              "",
            ].join("\n"),
          },
        },
      ],
    });
    expect(projectUpdate({ sessionUpdate: "plan", entries: [] })).toEqual({
      sessionUpdate: "plan_removed",
      planId: "plan",
    });
    expect(
      projectUpdate({
        sessionUpdate: "plan",
        entries: [{ content: "a", priority: "high", status: "pending" }],
      }),
    ).toMatchObject({
      sessionUpdate: "plan_update",
      plan: { type: "items", entries: [{ content: "a" }] },
    });
    expect(
      projectUpdate({
        sessionUpdate: "config_option_update",
        configOptions: [
          { id: "mode", name: "Mode", type: "select", currentValue: "build", options: [] },
        ],
      }),
    ).toMatchObject({ configOptions: [{ configId: "mode", category: "mode" }] });
    expect(
      projectUpdate({
        sessionUpdate: "available_commands_update",
        availableCommands: [{ name: "compact", description: "d" }],
      }),
    ).toMatchObject({ availableCommands: [{ type: "command", name: "compact" }] });
    expect(
      projectUpdate({
        sessionUpdate: "agent_message_chunk",
        messageId: "m",
        content: { type: "text", text: "t" },
      }),
    ).toMatchObject({ sessionUpdate: "agent_message_chunk" });
  });

  it("renders a whole-file patch", () => {
    expect(wholeFilePatch("/p", "a\nb", "a\nc")).toContain("@@ -1,2 +1,2 @@");
  });

  it("renders a hunk's patch where the backend reported it", () => {
    // A new file: the old side is /dev/null at line 0.
    expect(
      projectToolCallContent({
        type: "diff",
        path: "/p/new.ts",
        oldText: null,
        newText: "a\nb",
        oldStart: 0,
        newStart: 1,
      }),
    ).toMatchObject({
      type: "diff",
      changes: [{ operation: "add", path: "/p/new.ts" }],
      patch: {
        text: [
          "diff --git /p/new.ts /p/new.ts",
          "--- /dev/null",
          "+++ /p/new.ts",
          "@@ -0,0 +1,2 @@",
          "+a",
          "+b",
          "",
        ].join("\n"),
      },
    });
    // An insertion into an existing file after its third line, a trailing
    // newline counted as the end of a line and never as an empty one.
    const inserted = projectToolCallContent({
      type: "diff",
      path: "/p/a.ts",
      oldText: null,
      newText: "x\n",
      oldStart: 3,
      newStart: 4,
    }) as { changes: unknown; patch: { text: string } };
    expect(inserted.changes).toEqual([{ operation: "modify", path: "/p/a.ts" }]);
    expect(inserted.patch.text).toBe(
      [
        "diff --git /p/a.ts /p/a.ts",
        "--- /p/a.ts",
        "+++ /p/a.ts",
        "@@ -3,0 +4,1 @@",
        "+x",
        "",
      ].join("\n"),
    );
  });

  it("completes a permission request with title, subject and option kinds", () => {
    const mapped = projectRequest("session/request_permission", {
      sessionId: "s",
      toolCall: { toolCallId: "c1", name: "Bash", title: "Run rm" },
      options: [
        { optionId: "allow_once", name: "Allow" },
        { optionId: "reject", name: "No" },
      ],
    }) as Record<string, unknown>;
    expect(mapped.title).toBe("Run rm");
    expect(mapped.subject).toEqual({
      type: "tool_call",
      toolCall: { toolCallId: "c1", name: "Bash", title: "Run rm" },
    });
    expect(mapped.options).toEqual([
      { optionId: "allow_once", name: "Allow", kind: "allow_once" },
      { optionId: "reject", name: "No", kind: "reject_once" },
    ]);
    expect(projectRequest("elicitation/create", { mode: "form" })).toEqual({ mode: "form" });
  });

  it.each([
    { label: "omitted", name: undefined },
    { label: "explicit", name: "bash" },
    { label: "null", name: null },
  ])("never derives name from _meta.claudeCode.toolName ($label)", ({ name }) => {
    // Background-task updates hardcode "Bash"; promoting it would rename a "bash" card.
    const update = projectUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "c_lower",
      status: "completed",
      ...(name === undefined ? {} : { name }),
      _meta: { claudeCode: { toolName: "Bash" } },
    });
    expect(update).not.toBeNull();
    if (name === undefined) expect("name" in update!).toBe(false);
    else expect(update!.name).toBe(name);
  });
});

describe("state store", () => {
  it("derives the phase from the engine's facts", () => {
    const server = new ZcodeAcpServer();
    server.registerSession(SESSION, ZSID);
    const store = new V2StateStore();
    store.get(server, SESSION);
    expect(store.phaseOf(server, SESSION)).toBe("idle");

    server.pendingTurns.set("r1", { zcodeSid: ZSID, cancelled: false });
    expect(store.phaseOf(server, SESSION)).toBe("running");
    server.pendingTurns.get("r1")!.face = "v2";
    server.pendingTurns.get("r1")!.holding = true;
    expect(store.phaseOf(server, SESSION)).toBe("idle");
    server.pendingTurns.get("r1")!.holding = false;
    server.pendingTurns.delete("r1");
    server.foreignActiveTurns.set(ZSID, "turn_x");
    expect(store.phaseOf(server, SESSION)).toBe("running");
    server.foreignActiveTurns.delete(ZSID);

    (server as unknown as { _activeInteractions: Set<unknown> })._activeInteractions = new Set([
      { settled: false, params: { sessionId: SESSION } },
    ]);
    expect(store.phaseOf(server, SESSION)).toBe("requires_action");
    expect(store.snapshot(server, SESSION)).toMatchObject({ state: "requires_action" });
  });

  it("carries the stop reason and usage of the last completed work on the idle snapshot", () => {
    const server = new ZcodeAcpServer();
    server.registerSession(SESSION, ZSID);
    const store = new V2StateStore();
    const state = store.get(server, SESSION);
    state.stop = { stopReason: "cancelled" };
    expect(store.snapshot(server, SESSION)).toMatchObject({
      state: "idle",
      stopReason: "cancelled",
    });
    state.stop = { stopReason: "error", error: { message: "boom" } };
    state.usage = { totalTokens: 3, inputTokens: 2, outputTokens: 1 };
    expect(store.snapshot(server, SESSION)).toMatchObject({
      stopReason: "error",
      error: { message: "boom" },
    });
    expect(store.snapshot(server, SESSION)).not.toHaveProperty("usage");
  });

  it("merges v4 conversation frames into the session state", () => {
    ingestV4Frame({
      frame: {
        topic: `conversation/${ZSID}`,
        payload: {
          kind: "snapshot",
          snapshot: {
            sessionId: ZSID,
            logEpoch: "e1",
            revision: 4,
            queue: { items: [], autoDrain: true },
            config: { followupMode: "queue" },
          },
        },
      },
    });
    ingestV4Frame({
      frame: {
        topic: `conversation/${ZSID}`,
        payload: {
          kind: "deltas",
          deltas: [
            {
              op: "state.updated",
              patch: {
                queue: { items: [{ queueItemId: "q1" }], autoDrain: false },
                inputRouting: { mode: "choice" },
                revision: 9,
              },
            },
          ],
        },
      },
    });
    const state = conversationOf(ZSID)!;
    expect(state.queue).toEqual({ items: [{ queueItemId: "q1" }], autoDrain: false });
    expect(state.inputRouting).toEqual({ mode: "choice" });
    expect(state.revision).toBe(9);
    expect(state.config).toMatchObject({ followupMode: "queue" });
    expect(hasQueuedInput(ZSID)).toBe(true);
    expect(revisionSource(ZSID)()).toEqual({ revision: 9, logEpoch: "e1" });
  });
});

describe("v2 form routing", () => {
  it.each([true, false])(
    "uses the V2 connection's advertised form capability (%s)",
    async (form) => {
      const server = new ZcodeAcpServer();
      const client = await connectV2(server, form ? { elicitation: { form: {} } } : {});
      const [handle] = server.clients.snapshot();
      server.clients.attach(handle!, "acp_1");
      client.autoAnswer = (method) =>
        method === "elicitation/create"
          ? { action: "accept", content: { q_0: "TS" } }
          : { outcome: { outcome: "selected", optionId: "TS" } };

      const result = await handleAskUserQuestion(server, server.clients.broadcast(), "acp_1", {
        requestId: "ask",
        sessionId: "zs1",
        toolCallId: "call_1",
        questions: [{ question: "Language?", options: [{ label: "TS" }, { label: "JS" }] }],
      });
      expect(result).toMatchObject({
        action: "accept",
        content: { answers: { "Language?": "TS" } },
      });
      expect(client.asked.map((entry) => entry.method)).toEqual([
        form ? "elicitation/create" : "session/request_permission",
      ]);
    },
  );

  it("re-sends a live form after its V2 transport closes", async () => {
    const server = new ZcodeAcpServer();
    const original = await connectV2(server);
    const [first] = server.clients.snapshot();
    server.clients.attach(first!, "acp_1");
    const result = handleAskUserQuestion(server, server.clients.broadcast(), "acp_1", {
      requestId: "ask",
      sessionId: "zs1",
      toolCallId: "call_1",
      questions: [{ question: "Language?", options: [{ label: "TS" }] }],
    });
    await vi.waitFor(() => expect(original.asked).toHaveLength(1));
    original.close();
    await vi.waitFor(() => expect(server.clients.size).toBe(0));

    const next = await connectV2(server);
    const [handle] = server.clients.snapshot();
    server.clients.attach(handle!, "acp_1");
    next.autoAnswer = () => ({ action: "accept", content: { q_0: "TS" } });
    resendPendingInteractions(server, handle!, "acp_1");

    expect(await result).toMatchObject({
      action: "accept",
      content: { answers: { "Language?": "TS" } },
    });
    expect(next.asked).toMatchObject([{ method: "elicitation/create" }]);
  });
});

describe("a legacy (V1) client beside V2 clients", () => {
  // The committed pre-V2 app's handshake: no clientInfo, V1 capability spelling.
  const LEGACY_APP_INITIALIZE = {
    protocolVersion: 1,
    clientCapabilities: { elicitation: { form: true } },
  };

  /** A V1 connection holding the test session, as a `session/load` leaves it. */
  async function legacyHolder(server: ZcodeAcpServer): Promise<TestClient> {
    const client = connect(faces(server));
    const response = await client.request("initialize", LEGACY_APP_INITIALIZE);
    expect(response.result).toMatchObject({ protocolVersion: 1 });
    const cx = server.clients.snapshot().find((c) => faceOf(c) === "v1")!;
    server.clients.attach(cx, SESSION);
    return client;
  }

  it("reads a V2-driven turn in V1 spelling only, the V2 client in V2 spelling only", async () => {
    const fake = fakeBackend({ onSend: () => plainTurn(fake.ev) });
    const server = setup(fake.backend);
    const v2Client = await attachedClient(server);
    const legacy = await legacyHolder(server);

    const response = await v2Client.request("session/prompt", {
      sessionId: SESSION,
      prompt: [{ type: "text", text: "hello" }],
    });
    expect(response.error).toBeUndefined();

    // The legacy wire: text chunks only — no private turn-state pair on V1.
    await vi.waitFor(() => expect(legacy.updateKinds(SESSION)).toContain("agent_message_chunk"));
    expect(legacy.notifications("$/zcode/turnState")).toHaveLength(0);
    expect(legacy.notifications("_zcode/turnState")).toHaveLength(0);
    // Never the V2 projections.
    expect(legacy.updateKinds(SESSION)).not.toContain("state_update");
    expect(legacy.updateKinds(SESSION)).not.toContain("cursor_update");
    // And the V2 client reads the state snapshots alone.
    expect(v2Client.notifications("$/zcode/turnState")).toHaveLength(0);
    expect(v2Client.notifications("_zcode/turnState")).toHaveLength(0);
    expect(v2Client.updateKinds(SESSION)).toContain("state_update");
  });

  it("keeps the conversation alive when a V2 holder closes while a legacy client still holds it", async () => {
    const fake = fakeBackend();
    const server = setup(fake.backend);
    const v2Client = await attachedClient(server);
    await legacyHolder(server);

    server.markSessionActive(SESSION);
    const closed = await v2Client.request("session/close", { sessionId: SESSION });
    expect(closed.result).toEqual({});
    expect(server.clients.holdersOf([SESSION])).toHaveLength(1);
  });
});

describe("v2 turn status line", () => {
  it("arrives as a notice, no capability needed, never as message text", async () => {
    const server = setup(fakeBackend().backend);
    const client = await attachedClient(server);

    await dispatchEvent(
      server,
      server.clients.broadcast(),
      SESSION,
      { kind: "TurnInfo", resultType: "error_max_turns" },
      "m1",
    );

    await vi.waitFor(() => expect(client.updateKinds(SESSION)).toContain("notice"));
    expect(client.updateKinds(SESSION)).not.toContain("agent_message_chunk");
  });

  it("reaches every kind of connection in its own form, once", async () => {
    const server = setup(fakeBackend().backend);
    const client = await attachedClient(server);
    // A V1 connection over the wire, initialized with the given capabilities.
    const v1Connection = async (clientCapabilities: Record<string, unknown>) => {
      const v1 = connect(faces(server));
      const response = await v1.request("initialize", { protocolVersion: 1, clientCapabilities });
      expect(response.result).toMatchObject({ protocolVersion: 1 });
      return v1;
    };
    const advertising = await v1Connection({ session: { notices: {} } });
    const plain = await v1Connection({});

    await dispatchEvent(
      server,
      server.clients.broadcast(),
      SESSION,
      { kind: "TurnInfo", resultType: "error_max_turns" },
      "m2",
    );

    await vi.waitFor(() => expect(plain.sessionUpdates(SESSION)).toHaveLength(1));
    // V2 needs no capability for a notice; a V1 connection needs `session.notices`.
    expect(client.updateKinds(SESSION)).toContain("notice");
    expect(client.updateKinds(SESSION)).not.toContain("agent_message_chunk");
    expect(advertising.updateKinds(SESSION)).toEqual(["notice"]);
    expect(plain.sessionUpdates(SESSION)).toEqual([
      expect.objectContaining({
        update: expect.objectContaining({
          sessionUpdate: "agent_message_chunk",
          messageId: "turninfo_m2",
        }),
      }),
    ]);
  });
});

/**
 * The live turn rate (ADR-0037, 2026-12-11 amendment): a running snapshot
 * carries the turn's estimated rate, the idle one the figure it ended with.
 * The cadence is shortened through its test seam; the clock itself is real,
 * so each turn streams for just over the second a reading needs.
 */
describe("v2 live turn rate", () => {
  const metaOf = (update: unknown): Record<string, unknown> =>
    (update as { _meta?: { zcode?: Record<string, unknown> } })._meta?.zcode ?? {};

  let ev!: ReturnType<typeof fakeBackend>["ev"];
  let client: TestClient;
  let fake: ReturnType<typeof fakeBackend>;
  let server: ZcodeAcpServer;

  const states = () =>
    client
      .sessionUpdates(SESSION)
      .map((p) => p.update)
      .filter((u) => u.sessionUpdate === "state_update");
  const running = () => states().filter((u) => u.state === "running");

  /** A prompt whose backend turn streams two frames and then stays open. */
  async function streamingTurn(turnId: string): Promise<void> {
    await client.request("session/prompt", {
      sessionId: SESSION,
      prompt: [{ type: "text", text: "hello" }],
    });
    fake.push([
      ev("model.streaming", turnId, {
        kind: "text_delta",
        delta: "hello",
        assistantMessageId: `m_${turnId}`,
      }),
    ]);
    fake.push([
      ev("model.streaming", turnId, {
        kind: "text_delta",
        delta: " world",
        assistantMessageId: `m_${turnId}`,
      }),
    ]);
    // Two frames start the clock; a reading needs TURN_RATE_MIN_CLOCK_MS of it.
    await vi.waitFor(() => expect(metaOf(running().at(-1)).tps).toBeTypeOf("number"), {
      timeout: 3_000,
    });
  }

  beforeEach(async () => {
    setTurnRateIntervalMsForTests(50);
    let n = 0;
    fake = fakeBackend({
      onSend: () => [
        ev("turn.started", `T${++n}`, {
          messageId: `msg_${n}`,
          foregroundExecutionId: `fx_${n}`,
        }),
      ],
    });
    ev = fake.ev;
    server = setup(fake.backend);
    client = await attachedClient(server);
  });

  afterEach(() => {
    setTurnRateIntervalMsForTests(null);
  });

  it("publishes the rate while the turn runs and the figure it ended with", async () => {
    await streamingTurn("T1");
    const live = metaOf(running().at(-1));
    // 11 chars at 0.25 tokens — 2.75 — over the second and a bit of clock.
    expect(live.tps as number).toBeGreaterThan(0);
    expect(live.tps as number).toBeLessThan(4);
    // A running snapshot carries the rate alone, not the idle clocks.
    expect(live).not.toHaveProperty("llmMs");

    fake.push([
      ev("turn.completed", "T1", {
        resultType: "success",
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      }),
    ]);
    await vi.waitFor(() =>
      expect(states().filter((u) => u.state === "idle").length).toBeGreaterThan(0),
    );
    const idle = metaOf(
      states()
        .filter((u) => u.state === "idle")
        .at(-1),
    );
    // The final figure: the bridge's division of the reported tokens by the clock.
    expect(idle.llmMs).toBeTypeOf("number");
    expect(idle.tps).toBe(Math.round(50_000 / (idle.llmMs as number)) / 10);
  });

  it("opens a turn on no rate, and a cancelled one leaves none for the next", async () => {
    await streamingTurn("T1");
    await client.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: SESSION } });
    await vi.waitFor(() =>
      expect([...server.pendingTurns.values()].some((t) => t.zcodeSid === ZSID)).toBe(false),
    );
    const cancelled = states()
      .filter((u) => u.state === "idle")
      .at(-1);
    expect(cancelled).toMatchObject({ state: "idle", stopReason: "cancelled" });
    expect(metaOf(cancelled)).not.toHaveProperty("tps");

    // The next turn opens on no rate at all — not the cancelled one's last
    // live figure, which would read as this turn's own speed.
    const before = running().length;
    await client.request("session/prompt", {
      sessionId: SESSION,
      prompt: [{ type: "text", text: "again" }],
    });
    await vi.waitFor(() => expect(running().length).toBeGreaterThan(before));
    await new Promise((resolve) => setTimeout(resolve, 150));
    for (const snapshot of running().slice(before)) {
      expect(metaOf(snapshot)).not.toHaveProperty("tps");
    }
  });
});

describe("the V1 face's official surface", () => {
  it("V1 initialize declares neither rewind nor turnState, keeping fs and pending background work", async () => {
    const server = new ZcodeAcpServer();
    const client = connect(faces(server));
    const response = await client.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
    });
    const capabilities = (response.result as { agentCapabilities: Record<string, unknown> })
      .agentCapabilities;
    const zcode = (capabilities._meta as { zcode?: Record<string, unknown> }).zcode ?? {};
    expect(zcode).toMatchObject({
      fs: true,
      pendingBackgroundWork: "_zcode/pendingBackgroundWork",
    });
    expect(zcode).not.toHaveProperty("rewind");
    expect(zcode).not.toHaveProperty("turnState");
  });

  it("V1 session/prompt answers with the stopReason and usage alone, no private delivery or figures", async () => {
    const fake = fakeBackend({ onSend: () => plainTurn(fake.ev) });
    const server = setup(fake.backend);
    const client = connect(faces(server));
    const initialized = await client.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
    });
    expect(initialized.result).toMatchObject({ protocolVersion: 1 });
    // A V1 client holds the session through session/load's attachment path.
    server.clients.attach(
      server.clients.snapshot().find((c) => faceOf(c) === "v1")!,
      SESSION,
    );

    const response = await client.request("session/prompt", {
      sessionId: SESSION,
      prompt: [{ type: "text", text: "hello" }],
    });
    expect(response.error).toBeUndefined();
    expect(response.result).toMatchObject({
      stopReason: "end_turn",
      usage: { totalTokens: 15, inputTokens: 10, outputTokens: 5 },
    });
    expect(response.result).not.toHaveProperty("_meta");
  });

  it("delivers _zcode/session_closed to V2 connections alone", async () => {
    const server = setup(fakeBackend().backend);
    const v2Client = await connectV2(server);
    const v1Client = connect(faces(server));
    await v1Client.request("initialize", { protocolVersion: 1, clientCapabilities: {} });

    await announceSessionClosed(server, {
      aliases: [SESSION],
      terminate: { terminate: false },
    });

    await vi.waitFor(() =>
      expect(v2Client.notifications("_zcode/session_closed")).toMatchObject([
        { params: { sessionId: SESSION } },
      ]),
    );
    expect(v1Client.notifications("_zcode/session_closed")).toHaveLength(0);
    expect(v1Client.notifications("$/zcode/session_closed")).toHaveLength(0);
  });
});
