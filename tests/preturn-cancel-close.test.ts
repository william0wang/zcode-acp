/**
 * Regression tests for pre-registration prompt cancellation and close.
 *
 * `runPrompt` awaits backend setup, attachment staging, lazy materialization, initial menu read,
 * background listener re-arm, slash interception, auto-compact idle wait, and
 * `withPreemptLock` before inserting into `server.pendingTurns`. A `cancel` or
 * final `close` during any of those awaits must cancel the flight before it
 * registers, marks the session active, emits a running snapshot, or sends
 * `session/send`.
 */

import { existsSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ZcodeBackend } from "../src/backend/client.js";
import type { ZcodeEvent } from "../src/backend/types.js";
import { isClosedSessionId } from "../src/closed-sessions.js";
import * as promptContent from "../src/handlers/prompt-content.js";
import { cancel, prompt, withPreemptLock } from "../src/handlers/session.js";
import {
  lookupLazySession,
  recordMaterializedSession,
  rememberLazySession,
} from "../src/lazy-sessions.js";
import { retireSession } from "../src/remote/session-close-endpoint.js";
import { ZcodeAcpServer } from "../src/server.js";
import { zcodeHomeDir } from "../src/utils.js";
import { lookupPromptKey } from "../src/v2/prompt-keys.js";
import { ingestV4Frame, resetV4TrackerForTests } from "../src/v2/queue.js";
import { connect, connectV2, faces, type TestClient } from "./v2-helpers.js";

vi.mock("../src/config/initial-model-catalog.js", () => ({
  probeInitialModelCatalog: vi.fn(async () => null),
}));

const ZSID = "zs_preturn";
const HISTORY_SID = "zs_history";

function hold() {
  let release!: () => void;
  const untilReleased = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { untilReleased, release };
}

function fakeBackend(
  opts: {
    onCreate?: () => Promise<void>;
    onResume?: (sid: string) => Promise<void>;
    listedSid?: string | string[];
    onProbe?: () => Promise<"ready" | "unloaded">;
    model?: { providerId: string; modelId: string };
    onMessages?: () => Promise<void>;
    onSubscribe?: (topic: unknown) => Promise<void>;
    onSend?: (content: string, sid: string) => ZcodeEvent[];
  } = {},
) {
  const calls: string[] = [];
  const sends: string[] = [];
  const log: ZcodeEvent[] = [];
  const listeners: Array<{ handleEvent: (e: ZcodeEvent) => void }> = [];
  let seq = 0;
  let turnNum = 0;
  const push = (events: ZcodeEvent[]): void => {
    for (const e of events) {
      log.push(e);
      for (const l of [...listeners]) l.handleEvent(e);
    }
  };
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
  const nextTurn = (input = "hello"): ZcodeEvent[] => {
    const id = `T${++turnNum}`;
    return [
      ev("turn.started", id, {
        messageId: `msg_${turnNum}`,
        input,
        foregroundExecutionId: `fx_${turnNum}`,
      }),
      ev("model.streaming", id, {
        kind: "text_delta",
        delta: "ok",
        assistantMessageId: `m_${turnNum}`,
      }),
      ev("turn.completed", id, {
        resultType: "success",
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      }),
    ];
  };
  const backend = {
    isDead: false,
    request: async (_id: number, method: string, params: Record<string, unknown> = {}) => {
      calls.push(method);
      switch (method) {
        case "session/create":
          await opts.onCreate?.();
          return {
            result: {
              session: { sessionId: ZSID },
              ...(opts.model ? { settings: { model: { available: [{ ref: opts.model }] } } } : {}),
            },
          };
        case "session/list":
          return {
            result: {
              sessions: [opts.listedSid ?? HISTORY_SID].flat().map((sessionId) => ({
                sessionId,
                workspace: { workspacePath: process.cwd() },
              })),
            },
          };
        case "session/resume":
          if (opts.onResume) await opts.onResume(String(params.sessionId));
          if (!opts.model) return { result: {} };
          return {
            result: {
              session: { sessionId: params.sessionId },
              settings: { model: { current: opts.model, available: [{ ref: opts.model }] } },
            },
          };
        case "session/setThoughtLevel":
        case "session/setModel":
          return { result: {} };
        case "session/lifecycle/getState":
          return { result: { state: (await opts.onProbe?.()) ?? "unloaded" } };
        case "session/subscribe":
          return {
            result: {
              eventSeq: seq,
              ...(params.afterSeq !== undefined
                ? { events: log.filter((e) => e.seq > (params.afterSeq as number)) }
                : {}),
            },
          };
        case "session/read":
          return {
            result: {
              projection: { status: "idle", contextUsed: 0 },
              settings: opts.model ? { model: { current: opts.model } } : {},
            },
          };
        case "session/messages":
          if (opts.onMessages) await opts.onMessages();
          return { result: { messages: [] } };
        case "session/subagents":
          return { error: { code: -32601, message: "Method not found" } };
        case "session/send": {
          const events = opts.onSend
            ? opts.onSend(String(params.content ?? ""), String(params.sessionId))
            : nextTurn(String(params.content ?? ""));
          push(events);
          return { result: { accepted: true } };
        }
        case "v4/conversation/subscribe":
          if (opts.onSubscribe) await opts.onSubscribe(params.topic);
          return { result: { ack: { subscriptionId: "sub_1", mode: "snapshot" } } };
        default:
          return { error: { message: `unhandled ${method}` } };
      }
    },
    send: (method: string) => sends.push(method),
    pollServerRequests: () => [],
    requeueServerRequests: () => undefined,
    sendReply: () => undefined,
    registerEventListener: (_sid: string, l: { handleEvent: (e: ZcodeEvent) => void }) => {
      listeners.push(l);
    },
    unregisterEventListener: (_sid: string, l: { handleEvent: (e: ZcodeEvent) => void }) => {
      const idx = listeners.indexOf(l);
      if (idx >= 0) listeners.splice(idx, 1);
    },
  } as unknown as ZcodeBackend;
  return { backend, calls, sends, ev, nextTurn, push };
}

function answer(client: TestClient, id: number): Promise<Record<string, unknown>> {
  return vi.waitFor(
    () => {
      const msg = client.received.find((m) => m.id === id);
      expect(msg).toBeDefined();
      return msg!;
    },
    { timeout: 5_000 },
  );
}

function postPrompt(client: TestClient, sessionId: string, id: number, key: string) {
  return client.send({
    jsonrpc: "2.0",
    id,
    method: "session/prompt",
    params: { sessionId, idempotencyKey: key, prompt: [{ type: "text", text: key }] },
  });
}

function postFile(client: TestClient, sessionId: string, id: number, idempotencyKey?: string) {
  return client.send({
    jsonrpc: "2.0",
    id,
    method: "session/prompt",
    params: {
      sessionId,
      idempotencyKey,
      prompt: [
        { type: "text", text: "with file" },
        {
          type: "resource",
          resource: {
            uri: "file:///tmp/sample.bin",
            mimeType: "application/octet-stream",
            blob: Buffer.from("staged-payload").toString("base64"),
          },
        },
      ],
    },
  });
}

function pauseFileStaging() {
  const staging = hold();
  let file = "";
  const convert = promptContent.convertPromptContent;
  vi.spyOn(promptContent, "convertPromptContent").mockImplementationOnce(async (...args) => {
    const result = await convert(...args);
    file = result.attachments[0]?.localPath ?? "";
    await staging.untilReleased;
    return result;
  });
  return {
    release: staging.release,
    async waitForFile() {
      await vi.waitFor(() => expect(existsSync(file)).toBe(true));
      return file;
    },
  };
}

function publishSnapshot(topic: unknown) {
  const snapshot = {
    logEpoch: "epoch",
    revision: 1,
    config: { mode: "guarded", planEnabled: false },
  };
  ingestV4Frame({ frame: { topic, payload: { kind: "snapshot", snapshot } } });
}

/** Each client selects the alias as written by another bridge at that instant. */
function overlappingResumes(keepRunning = false, waitForSubscribe?: Promise<void>) {
  const alias = "overlap";
  vi.stubEnv("ZCODE_HOME", path.join(zcodeHomeDir(), alias));
  const server = new ZcodeAcpServer({ serveMode: true });
  const gates = new Map<string, ReturnType<typeof hold>>();
  const rejected = new Set<string>();
  const onResume = vi.fn(async (sid: string) => {
    await gates.get(sid)?.untilReleased;
    if (rejected.has(sid)) throw new Error("session busy");
  });
  const fake = fakeBackend({
    listedSid: [ZSID, HISTORY_SID],
    model: { providerId: "custom:live", modelId: "actual" },
    onProbe: async () => "ready",
    onResume,
    onSend: keepRunning ? (text) => fake.nextTurn(text).slice(0, 1) : undefined,
    onSubscribe: async (topic) => {
      if (waitForSubscribe) await waitForSubscribe;
      publishSnapshot(topic);
    },
  });
  server.backend = fake.backend;
  server.registerSession(ZSID, ZSID);
  server.markBackendLoaded(ZSID);
  const start = async (target: string, id: number, existing?: TestClient) => {
    const client = existing ?? (await connectV2(server));
    await recordMaterializedSession(alias, target, process.cwd());
    const gate = hold();
    gates.set(target, gate);
    onResume.mockClear();
    await client.send({
      jsonrpc: "2.0",
      id,
      method: "session/resume",
      params: { sessionId: alias, cwd: process.cwd(), mcpServers: [] },
    });
    await vi.waitFor(() => expect(onResume).toHaveBeenCalledWith(target));
    expect(server.resolveSid(alias)).toBeUndefined();
    return {
      client,
      fail: async () => {
        rejected.add(target);
        gate.release();
        expect((await answer(client, id)).error).toBeDefined();
      },
      finish: async (supersededBy?: string) => {
        if (supersededBy) expect(server.resolveSid(alias)).toBe(supersededBy);
        gate.release();
        const reply = await answer(client, id);
        if (supersededBy) {
          expect(reply.error).toEqual({
            code: -32002,
            message: `session changed during resume: ${alias}`,
            data: { sessionId: alias },
          });
          expect(server.resolveSid(alias)).toBe(supersededBy);
          expect(server.resolveAcpSid(supersededBy)).toBe(alias);
        } else {
          expect(reply.error).toBeUndefined();
        }
      },
    };
  };
  const dispose = () => {
    for (const gate of gates.values()) gate.release();
    server.dispose();
  };
  return { alias, server, fake, start, dispose };
}

function pauseWorkspaceCheck(backend: ZcodeBackend, sid: string, fail = false) {
  const gate = hold();
  let paused = false;
  const request = backend.request.bind(backend);
  vi.spyOn(backend, "request").mockImplementation(async (...args) => {
    if (
      !paused &&
      args[1] === "session/list" &&
      (args[2]?.sessionIds as string[] | undefined)?.[0] === sid
    ) {
      paused = true;
      await gate.untilReleased;
      if (fail) return { id: args[0], error: { message: "timeout" } };
    }
    return request(...args);
  });
  return { release: gate.release, wait: () => vi.waitFor(() => expect(paused).toBe(true)) };
}

function pauseRegistration(server: ZcodeAcpServer, sid = ZSID) {
  const gate = hold();
  const lock = withPreemptLock(server, sid, () => gate.untilReleased);
  return {
    release: gate.release,
    wait: () =>
      vi.waitFor(() => {
        expect(server.preemptLocks.get(sid)).toBeDefined();
        expect(server.preemptLocks.get(sid)).not.toBe(lock);
      }),
  };
}

async function cancelFromWindow(client: TestClient, sessionId: string, face = "V2") {
  await client.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
  await client.request(face === "V1" ? "session/list" : "_zcode/ping", {});
}

/** Keep the first turn on ZSID running until its owner stops or completes it. */
function twoConversations(name: string, onResume?: (sid: string) => Promise<void>) {
  vi.stubEnv("ZCODE_HOME", path.join(zcodeHomeDir(), name));
  const server = new ZcodeAcpServer({ serveMode: true });
  let rest: ZcodeEvent[] | undefined;
  const fake = fakeBackend({
    listedSid: [ZSID, HISTORY_SID],
    model: { providerId: "custom:live", modelId: "actual" },
    onResume,
    onProbe: async () => "ready",
    onSubscribe: async (topic) => publishSnapshot(topic),
    onSend: (text, sid) => {
      const events = fake.nextTurn(text).map((event) => ({ ...event, sessionId: sid }));
      if (sid !== ZSID || rest) return events;
      rest = events.slice(1);
      return events.slice(0, 1);
    },
  });
  server.backend = fake.backend;
  const resume = async (client: TestClient, sessionId: string) => {
    const reply = await client.request("session/resume", {
      sessionId,
      cwd: process.cwd(),
      mcpServers: [],
    });
    expect(reply.error).toBeUndefined();
  };
  return { server, fake, resume, finishTurn: () => fake.push(rest!) };
}

function pauseInitialMenu(server: ZcodeAcpServer, fake = fakeBackend()) {
  const orig = fake.backend.request.bind(fake.backend);
  const held = hold();
  let paused = false;
  fake.backend.request = async (id, method, params) => {
    if (
      method === "session/read" &&
      !paused &&
      server.backendLoadedSessions.size > 0 &&
      server.pendingTurns.size === 0
    ) {
      paused = true;
      await held.untilReleased;
    }
    return orig(id, method, params);
  };
  server.backend = fake.backend;
  return { fake, held, waitForMenu: () => vi.waitFor(() => expect(paused).toBe(true)) };
}

function pauseListener(server: ZcodeAcpServer) {
  const entered = hold();
  const held = hold();
  const original = server.ensureBackgroundListener.bind(server);
  vi.spyOn(server, "ensureBackgroundListener").mockImplementationOnce(async (sid) => {
    entered.release();
    await held.untilReleased;
    return original(sid);
  });
  return { entered: entered.untilReleased, release: held.release };
}

async function connectV1(server: ZcodeAcpServer): Promise<TestClient> {
  const client = connect(faces(server));
  const res = await client.request("initialize", {
    protocolVersion: 1,
    clientInfo: { name: "test-v1", version: "1.0.0" },
  });
  expect(res.result).toMatchObject({ protocolVersion: 1 });
  return client;
}

function stagingFiles(): string[] {
  const dir = path.join(zcodeHomeDir(), "v2", "acp-attachments");
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

beforeEach(() => {
  vi.stubEnv("ZCODE_ACP_PIN_DEFAULT_MODEL", "0");
  resetV4TrackerForTests();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("pre-registration prompt cancel and close", () => {
  it.each(["cancel", "close"] as const)(
    "V2 %s while initial session/read menu read is paused aborts before send",
    async (action) => {
      const server = new ZcodeAcpServer();
      const { fake, held, waitForMenu } = pauseInitialMenu(server);
      const client = await connectV2(server);
      try {
        const { sessionId } = (
          await client.request("session/new", { cwd: process.cwd(), mcpServers: [] })
        ).result as { sessionId: string };
        const key = `first-early-${action}`;
        await client.send({
          jsonrpc: "2.0",
          id: 100,
          method: "session/prompt",
          params: { sessionId, idempotencyKey: key, prompt: [{ type: "text", text: "hello" }] },
        });
        await waitForMenu();

        if (action === "close") {
          await client.request("session/close", { sessionId });
        } else {
          await client.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
        }

        await vi.waitFor(() =>
          expect(fake.sends).toContain(action === "close" ? "session/close" : "session/stop"),
        );
        expect(fake.calls).not.toContain("session/send");
        expect(server.pendingTurns.size).toBe(0);

        held.release();
        const result = await answer(client, 100);
        expect(result.error).toMatchObject({ data: { reasonCode: "cancelledBeforeSend" } });
        expect(lookupPromptKey(ZSID, key)).toBeUndefined();
        expect(fake.calls).not.toContain("session/send");
        expect(server.sessionSummaries.get(sessionId)?.hasActivity).toBeFalsy();
        expect(server.pendingTurns.size).toBe(0);
      } finally {
        held.release();
        server.dispose();
      }
    },
  );

  it("allows a subsequent prompt to send normally after cancelling a paused first prompt", async () => {
    const server = new ZcodeAcpServer();
    const { fake, held, waitForMenu } = pauseInitialMenu(server);
    const client = await connectV2(server);
    try {
      const { sessionId } = (
        await client.request("session/new", { cwd: process.cwd(), mcpServers: [] })
      ).result as { sessionId: string };
      await client.send({
        jsonrpc: "2.0",
        id: 100,
        method: "session/prompt",
        params: { sessionId, idempotencyKey: "k1", prompt: [{ type: "text", text: "first" }] },
      });
      await waitForMenu();
      await client.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
      await vi.waitFor(() => expect(fake.sends).toContain("session/stop"));
      held.release();
      const first = await answer(client, 100);
      expect(first.error).toMatchObject({ data: { reasonCode: "cancelledBeforeSend" } });
      expect(fake.calls.filter((m) => m === "session/send")).toHaveLength(0);

      const second = await client.request("session/prompt", {
        sessionId,
        idempotencyKey: "k2",
        prompt: [{ type: "text", text: "second" }],
      });
      expect(second.result).toMatchObject({
        messageId: "msg_1",
        _meta: { zcode: { delivery: "started" } },
      });
      expect(fake.calls.filter((m) => m === "session/send")).toHaveLength(1);
    } finally {
      held.release();
      server.dispose();
    }
  });

  it.each(["cancel", "close"])(
    "V1 %s before registration cancels the prompt and discards staged files",
    async (action) => {
      const server = new ZcodeAcpServer();
      const { fake, held, waitForMenu } = pauseInitialMenu(server);
      const client = await connectV1(server);
      try {
        const { sessionId } = (
          await client.request("session/new", { cwd: process.cwd(), mcpServers: [] })
        ).result as { sessionId: string };
        await postFile(client, sessionId, 200);
        await waitForMenu();
        expect(stagingFiles().length).toBeGreaterThan(0);
        expect(server.clients.holdersOf([sessionId])).toHaveLength(1);
        if (action === "close") {
          expect((await client.request("session/close", { sessionId })).result).toEqual({});
          expect(server.clients.holdersOf([sessionId])).toHaveLength(0);
          expect(fake.sends).toEqual(["session/close"]);
        } else {
          await client.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
          await vi.waitFor(() => expect(fake.sends).toContain("session/stop"));
        }
        held.release();

        const res = await answer(client, 200);
        expect(res.result).toEqual({ stopReason: "cancelled" });
        expect(client.notifications("_zcode/session_closed")).toHaveLength(0);
        expect(client.notifications("$/zcode/turnState")).toHaveLength(0);
        expect(fake.calls).not.toContain("session/send");
        expect(server.sessionSummaries.get(sessionId)?.hasActivity).toBeFalsy();
        expect(server.pendingTurns.size).toBe(0);
        await vi.waitFor(() => expect(stagingFiles()).toHaveLength(0));
      } finally {
        held.release();
        server.dispose();
      }
    },
  );

  it.each(["cancel", "close", "switch only", "unchanged", "same lazy placeholder"])(
    "does not move a staged V1 attachment to the conversation adopted by /resume (%s)",
    async (action) => {
      const server = new ZcodeAcpServer();
      const resume = hold();
      let staging: ReturnType<typeof pauseFileStaging> | undefined;
      const fake = fakeBackend({
        model: { providerId: "custom:live", modelId: "actual" },
        onMessages: () => resume.untilReleased,
      });
      const requests = vi.spyOn(fake.backend, "request");
      server.backend = fake.backend;
      const editor = await connectV1(server);
      const peer = await connectV2(server);
      const open = { cwd: process.cwd(), mcpServers: [] };
      let file = "";
      try {
        const { sessionId } = (await peer.request("session/new", open)).result as {
          sessionId: string;
        };
        const materialize = async () => {
          expect(
            (await editor.request("session/resume", { sessionId, ...open })).error,
          ).toBeUndefined();
          expect(server.resolveSid(sessionId)).toBe(ZSID);
        };
        const lazy = action === "same lazy placeholder";
        if (!lazy) await materialize();
        const switchSession = !lazy && action !== "unchanged";
        if (switchSession) {
          // Pause the real /resume at the empty-history check.
          const beforeSwitch = fake.calls.length;
          await peer.send({
            jsonrpc: "2.0",
            id: 204,
            method: "session/prompt",
            params: { sessionId, prompt: [{ type: "text", text: `/resume ${HISTORY_SID}` }] },
          });
          await vi.waitFor(() =>
            expect(fake.calls.slice(beforeSwitch)).toContain("session/messages"),
          );
        }
        staging = pauseFileStaging();
        await postFile(editor, sessionId, 205);
        file = await staging.waitForFile();
        if (lazy) await materialize();
        expect(server.pendingTurns.size).toBe(0);
        expect(server.resolveSid(sessionId)).toBe(ZSID);
        resume.release();
        if (switchSession) {
          expect((await answer(peer, 204)).error).toBeUndefined();
          expect(server.resolveSid(sessionId)).toBe(HISTORY_SID);
        }
        expect((await peer.request("session/close", { sessionId })).result).toEqual({});
        expect(server.clients.holdersOf([sessionId])).toHaveLength(1);
        if (action === "close") {
          expect((await editor.request("session/close", { sessionId })).result).toEqual({});
          expect(server.clients.holdersOf([sessionId])).toHaveLength(0);
          expect(server.isDiscoveryRetired(sessionId)).toBe(true);
        } else if (action === "cancel") {
          await editor.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
          await vi.waitFor(() => expect(fake.sends).toContain("v4/command"));
        }
        const beforeRelease = fake.calls.length;
        staging.release();
        const response = await answer(editor, 205);
        const sends = requests.mock.calls.filter(([, method]) => method === "session/send");
        if (switchSession) {
          expect(response.result).toEqual({ stopReason: "cancelled" });
          expect(fake.calls.slice(beforeRelease)).not.toContain("session/resume");
          expect(sends).toHaveLength(0);
          expect(server.isDiscoveryRetired(sessionId)).toBe(action === "close");
          await vi.waitFor(() => expect(existsSync(file)).toBe(false));
        } else {
          expect(response.result).toMatchObject({ stopReason: "end_turn" });
          expect(sends).toHaveLength(1);
          expect(sends[0][2]).toMatchObject({
            sessionId: ZSID,
            attachments: [{ localPath: file }],
          });
          expect(existsSync(file)).toBe(true);
        }
      } finally {
        resume.release();
        staging?.release();
        if (file) rmSync(file, { force: true });
        server.dispose();
      }
    },
  );

  it.each([
    ["V1", "menu", "during"],
    ["V2", "menu", "failed"],
    ["V2", "refreshed menu", "failed"],
    ["V1", "menu", "plain"],
    ["V2", "menu", "force"],
    ["V1", "menu", "plain after switch"],
    ["V2", "menu", "force after switch"],
    ["V2", "menu", "no cancel"],
    ["V1", "staging", "failed"],
    ["V2", "staging", "during"],
    ["V1", "staging", "published"],
    ["V2", "staging", "published"],
    ["V2", "staging", "peer on new binding"],
    ["V1", "staging", "reopened"],
    ["V2", "staging", "reopened"],
    ["V2", "staging", "no cancel"],
  ])("remembers a stop across /resume and restoration (%s, %s, %s)", async (face, step, action) => {
    vi.stubEnv("ZCODE_HOME", path.join(zcodeHomeDir(), face + step + action));
    const server = new ZcodeAcpServer();
    const switching = hold();
    let started = false;
    const publish =
      action.endsWith("after switch") ||
      ["published", "peer on new binding", "reopened"].includes(action);
    const fake = fakeBackend({
      listedSid: [ZSID, HISTORY_SID],
      model: { providerId: "custom:live", modelId: "actual" },
      onProbe: async () => "ready",
      onSubscribe: async (topic) => publishSnapshot(topic),
      onResume: async (sid) => {
        if (sid !== HISTORY_SID) return;
        started = true;
        await switching.untilReleased;
        if (!publish) throw new Error("session busy");
      },
    });
    server.backend = fake.backend;
    const requests = vi.spyOn(fake.backend, "request");
    const sender = await (face === "V1" ? connectV1(server) : connectV2(server));
    const peer = await connectV1(server);
    const open = { cwd: process.cwd(), mcpServers: [] };
    let staging: ReturnType<typeof pauseFileStaging> | undefined;
    let menu: ReturnType<typeof pauseInitialMenu> | undefined;
    try {
      const { sessionId } = (await sender.request("session/new", open)).result as {
        sessionId: string;
      };
      const restore = async (client: TestClient) => {
        const reply = await client.request("session/resume", { sessionId, ...open });
        expect(reply.error).toBeUndefined();
        expect(server.resolveSid(sessionId)).toBe(ZSID);
      };
      if (step === "staging") {
        await restore(sender);
        staging = pauseFileStaging();
      } else menu = pauseInitialMenu(server, fake);
      await postFile(sender, sessionId, 274, face === "V2" ? "saved" : undefined);
      if (staging) await staging.waitForFile();
      else await menu!.waitForMenu();
      await vi.waitFor(() => expect(lookupLazySession(sessionId)?.zcodeSid).toBe(ZSID));
      if (step === "refreshed menu") await restore(sender);
      if (menu) await restore(peer);
      expect(stagingFiles()).toHaveLength(1);
      if (action === "reopened") {
        // A separate window keeps the original input. Reopening the same
        // spelling on another target must not inherit that pending input.
        const holder = await connectV1(server);
        expect(
          (await holder.request("session/resume", { sessionId: ZSID, ...open })).error,
        ).toBeUndefined();
        expect((await sender.request("session/close", { sessionId })).error).toBeUndefined();
        expect(server.clients.holdersOf([ZSID])).toHaveLength(1);
      }
      const adopt = (sid: string) =>
        peer.request("session/prompt", {
          sessionId,
          prompt: [{ type: "text", text: "/resume " + sid }],
        });
      const change = adopt(HISTORY_SID);
      await vi.waitFor(() => expect(started).toBe(true));
      expect(server.resolveSid(sessionId)).toBeUndefined();
      expect(server.pendingTurns.size).toBe(0);
      if (action === "during") await cancelFromWindow(sender, sessionId, face);
      switching.release();
      expect((await change).error).toBeUndefined();
      expect(server.resolveSid(sessionId)).toBe(publish ? HISTORY_SID : undefined);
      if (action === "failed" || action === "published")
        await cancelFromWindow(sender, sessionId, face);
      if (action === "peer on new binding") await cancelFromWindow(peer, sessionId, "V1");
      if (action === "reopened") {
        expect(
          (await sender.request("session/resume", { sessionId, ...open })).error,
        ).toBeUndefined();
        expect(server.resolveSid(sessionId)).toBe(HISTORY_SID);
        await cancelFromWindow(sender, sessionId, face);
      }
      if (action.startsWith("plain") || action.startsWith("force")) {
        const force = action.startsWith("force");
        const outcome = await retireSession(server, sessionId, { force });
        expect(outcome).toMatchObject(
          force ? { aliases: expect.arrayContaining([sessionId]) } : { error: "running" },
        );
        expect(server.isDiscoveryRetired(sessionId)).toBe(force);
      }
      if (publish) expect((await adopt(ZSID)).error).toBeUndefined();
      else await restore(peer);
      expect(server.resolveSid(sessionId)).toBe(ZSID);
      expect(fake.calls).not.toContain("session/send");
      menu?.held.release();
      staging?.release();
      const reply = await answer(sender, 274);
      const send =
        action.startsWith("plain") ||
        ["no cancel", "peer on new binding", "reopened"].includes(action);
      const sent = requests.mock.calls.filter(([, method]) => method === "session/send");
      expect(sent).toHaveLength(Number(send));
      if (send)
        expect(sent[0][2]).toMatchObject({ sessionId: ZSID, attachments: [expect.anything()] });
      else await vi.waitFor(() => expect(stagingFiles()).toEqual([]));
      if (face === "V1")
        expect(reply.result).toMatchObject({ stopReason: send ? "end_turn" : "cancelled" });
      else {
        if (send) expect(reply.result).toMatchObject({ messageId: "msg_1" });
        else expect(reply.error).toMatchObject({ data: { reasonCode: "cancelledBeforeSend" } });
        expect(lookupPromptKey(ZSID, "saved")).toBe(send ? "msg_1" : undefined);
      }
    } finally {
      switching.release();
      menu?.held.release();
      staging?.release();
      server.dispose();
    }
  });

  it.each(["V1", "V2"])(
    "force close still cancels the %s attachment from before /resume after a turn settles",
    async (face) => {
      vi.stubEnv("ZCODE_HOME", path.join(zcodeHomeDir(), "settle-" + face));
      const server = new ZcodeAcpServer();
      const messages = hold();
      let reading = false;
      const fake = fakeBackend({
        listedSid: [ZSID, HISTORY_SID],
        model: { providerId: "custom:live", modelId: "actual" },
        onProbe: async () => "ready",
        onSubscribe: async (topic) => publishSnapshot(topic),
        onMessages: async () => {
          if (!server.pendingTurns.size) return;
          reading = true;
          await messages.untilReleased;
        },
      });
      const menu = pauseInitialMenu(server, fake);
      const sender = await (face === "V1" ? connectV1(server) : connectV2(server));
      const peer = await connectV1(server);
      const open = { cwd: process.cwd(), mcpServers: [] };
      try {
        const { sessionId } = (await sender.request("session/new", open)).result as {
          sessionId: string;
        };
        await postFile(sender, sessionId, 275, face === "V2" ? "original" : undefined);
        await menu.waitForMenu();
        await vi.waitFor(() => expect(lookupLazySession(sessionId)?.zcodeSid).toBe(ZSID));
        expect(stagingFiles()).toHaveLength(1);
        expect(
          (await peer.request("session/resume", { sessionId, ...open })).error,
        ).toBeUndefined();
        const adopt = async (sid: string) => {
          const reply = await peer.request("session/prompt", {
            sessionId,
            prompt: [{ type: "text", text: "/resume " + sid }],
          });
          expect(reply.error).toBeUndefined();
          expect(server.resolveSid(sessionId)).toBe(sid);
        };
        await adopt(HISTORY_SID);
        await postPrompt(peer, sessionId, 276, "registered");
        await vi.waitFor(() => expect(reading).toBe(true));
        expect([...server.pendingTurns.values()]).toMatchObject([{ zcodeSid: HISTORY_SID }]);
        expect(await retireSession(server, sessionId, { force: false })).toEqual({
          error: "running",
        });
        const closing = retireSession(server, sessionId, { force: true });
        await vi.waitFor(() => expect(fake.sends).toContain("session/stop"));
        messages.release();
        expect((await answer(peer, 276)).result).toMatchObject({ stopReason: "cancelled" });
        expect(await closing).toMatchObject({ aliases: expect.arrayContaining([sessionId]) });
        expect(server.isDiscoveryRetired(sessionId)).toBe(true);

        await adopt(ZSID);
        menu.held.release();
        const reply = await answer(sender, 275);
        expect(fake.calls).not.toContain("session/send");
        if (face === "V1") expect(reply.result).toMatchObject({ stopReason: "cancelled" });
        else expect(reply.error).toMatchObject({ data: { reasonCode: "cancelledBeforeSend" } });
        expect(lookupPromptKey(ZSID, "original")).toBeUndefined();
        await vi.waitFor(() => expect(stagingFiles()).toEqual([]));
      } finally {
        messages.release();
        menu.held.release();
        server.dispose();
      }
    },
  );

  it("force close distinguishes inputs on a rebound alias before and during settlement", async () => {
    const server = new ZcodeAcpServer();
    const fake = fakeBackend({ onSubscribe: async (topic) => publishSnapshot(topic) });
    server.backend = fake.backend;
    const client = await connectV2(server);
    const alias = "during-settlement";
    server.registerSession(alias, ZSID);
    server.markBackendLoaded(alias);
    const staging = pauseFileStaging();
    let lock: ReturnType<typeof pauseRegistration> | undefined;
    try {
      await postFile(client, alias, 277, "before-close");
      const file = await staging.waitForFile();
      server.registerSession(alias, HISTORY_SID);
      server.pendingTurns.set("settling", { zcodeSid: HISTORY_SID, cancelled: false });
      const closing = retireSession(server, alias, { force: true });
      expect(server.pendingTurns.get("settling")?.cancelled).toBe(true);
      // The lock on HISTORY_SID cannot prevent the old input from sending on ZSID.
      server.registerSession(alias, ZSID);
      server.markBackendLoaded(alias);
      staging.release();
      const first = await answer(client, 277);
      expect(first.error).toMatchObject({ data: { reasonCode: "cancelledBeforeSend" } });
      expect(lookupPromptKey(ZSID, "before-close")).toBeUndefined();
      await vi.waitFor(() => expect(existsSync(file)).toBe(false));

      lock = pauseRegistration(server);
      await postPrompt(client, alias, 278, "after-close");
      await lock.wait();
      server.pendingTurns.delete("settling");
      expect(await closing).toMatchObject({ aliases: [HISTORY_SID] });
      expect(server.isDiscoveryRetired(alias)).toBe(false);
      lock.release();
      expect((await answer(client, 278)).result).toMatchObject({ messageId: "msg_1" });
      expect(fake.calls.filter((m) => m === "session/send")).toHaveLength(1);
      expect(lookupPromptKey(ZSID, "after-close")).toBe("msg_1");
    } finally {
      server.pendingTurns.delete("settling");
      lock?.release();
      staging.release();
      server.dispose();
    }
  });

  it.each([
    ["V1", false, "close"],
    ["V2", true, "close"],
    ["V1", true, "force"],
    ["V1", true, "restore"],
    ["V2", false, "restore"],
    ["V1", false, "switch"],
    ["V2", true, "switch"],
    ["V1", true, "changed on disk"],
    ["V1", true, "raw held"],
    ["V2", true, "raw final"],
    ["V1", true, "cold alias shadows raw"],
    ["V2", true, "cold alias shadows raw"],
    ["V1", true, "unknown"],
    ["V1", true, "foreign"],
  ] as const)(
    "stages a cold %s alias (materialized=%s) across %s",
    async (face, materialized, action) => {
      const sessionId = `cold-${face}-${materialized}-${action}`;
      const cwd = action === "foreign" ? path.dirname(process.cwd()) : process.cwd();
      if (action !== "unknown") {
        await rememberLazySession(sessionId, cwd);
        if (materialized) await recordMaterializedSession(sessionId, ZSID, cwd);
      }
      const server = new ZcodeAcpServer({ serveMode: action === "foreign" });
      if (action === "cold alias shadows raw") server.registerSession("different", sessionId);
      const fake = fakeBackend({ model: { providerId: "custom:live", modelId: "actual" } });
      server.backend = fake.backend;
      const client = face === "V1" ? await connectV1(server) : await connectV2(server);
      const staging = pauseFileStaging();
      let file = "";
      try {
        await postFile(client, sessionId, 207);
        file = await staging.waitForFile();
        expect(server.resolveSid(sessionId)).toBeUndefined();
        expect(server.pendingSessions.has(sessionId)).toBe(false);
        if (action === "restore" || action === "switch") {
          const peer = await connectV1(server);
          const resumed = await peer.request("session/resume", { sessionId, cwd, mcpServers: [] });
          expect(resumed.error).toBeUndefined();
          expect(server.resolveSid(sessionId)).toBe(ZSID);
          if (action === "switch") {
            await peer.request("session/prompt", {
              sessionId,
              prompt: [{ type: "text", text: `/resume ${HISTORY_SID}` }],
            });
            expect(server.resolveSid(sessionId)).toBe(HISTORY_SID);
          }
        } else if (action === "changed on disk") {
          await recordMaterializedSession(sessionId, HISTORY_SID, cwd);
        } else if (action === "raw held" || action === "raw final") {
          const peer = await connectV1(server);
          const resumed = await peer.request("session/resume", {
            sessionId: ZSID,
            cwd,
            mcpServers: [],
          });
          expect(resumed.error).toBeUndefined();
          if (action === "raw final") {
            await client.request("session/close", { sessionId });
            expect(fake.sends).not.toContain("session/close");
          }
          await peer.request("session/close", { sessionId: ZSID });
          expect(fake.sends.includes("session/close")).toBe(action === "raw final");
        } else {
          if (action === "cold alias shadows raw") await cancel(server, { sessionId });
          if (action === "close") {
            expect((await client.request("session/close", { sessionId })).result).toEqual({});
          } else {
            expect(await retireSession(server, sessionId, { force: true })).toEqual({
              error: "unknown",
            });
          }
          expect(server.isDiscoveryRetired(sessionId)).toBe(false);
          expect(isClosedSessionId(sessionId)).toBe(false);
          expect(fake.sends).toEqual([]);
        }
        staging.release();
        const response = await answer(client, 207);
        if (action === "restore" || action === "raw held") {
          expect(fake.calls.filter((m) => m === "session/send")).toHaveLength(1);
          expect(fake.calls.filter((m) => m === "session/create")).toHaveLength(
            materialized ? 0 : 1,
          );
          expect(response.result).toMatchObject(
            face === "V1" ? { stopReason: "end_turn" } : { messageId: "msg_1" },
          );
        } else {
          expect(fake.calls).not.toContain("session/send");
          if (action !== "switch" && action !== "raw final") {
            expect(fake.calls).not.toContain("session/resume");
            expect(fake.calls).not.toContain("session/create");
          }
          if (action === "unknown" || action === "foreign") expect(response.error).toBeDefined();
          else
            expect(response.result).toEqual(
              face === "V1" ? { stopReason: "cancelled" } : { messageId: expect.any(String) },
            );
          await vi.waitFor(() => expect(existsSync(file)).toBe(false));
        }
      } finally {
        staging.release();
        if (file) rmSync(file, { force: true });
        server.dispose();
      }
    },
  );

  it.each([
    ["V1", "cancel"],
    ["V2", "cancel before mapping"],
    ["V2", "close both"],
    ["V1", "close raw first"],
    ["V1", "keep raw holder"],
    ["V2", "keep alias holder"],
    ["V2", "cancel other"],
  ] as const)(
    "matches a staged %s input while a peer resumes the raw id (%s)",
    async (face, action) => {
      const sessionId = `staging-${action}`;
      vi.stubEnv("ZCODE_HOME", path.join(zcodeHomeDir(), sessionId));
      const raw = action === "cancel other" ? HISTORY_SID : ZSID;
      await recordMaterializedSession(sessionId, ZSID, process.cwd());
      const server = new ZcodeAcpServer();
      const resume = hold();
      const fake = fakeBackend({
        model: { providerId: "custom:live", modelId: "actual" },
        onResume: () => resume.untilReleased,
        onProbe: async () => "ready",
      });
      server.backend = fake.backend;
      const client = face === "V1" ? await connectV1(server) : await connectV2(server);
      const peer = await connectV2(server);
      const staging = pauseFileStaging();
      const close = async (c: TestClient, id: string) => {
        expect((await c.request("session/close", { sessionId: id })).result).toEqual({});
      };
      const stop = () =>
        peer.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: raw } });
      let file = "";
      try {
        await postFile(client, sessionId, 212);
        file = await staging.waitForFile();
        await peer.send({
          jsonrpc: "2.0",
          id: 213,
          method: "session/resume",
          params: { sessionId: raw, cwd: process.cwd(), mcpServers: [] },
        });
        await vi.waitFor(() => expect(fake.calls).toContain("session/resume"));
        const holders = () => server.clients.holdersOf([sessionId, raw]).length;
        expect(holders()).toBe(2);
        if (action === "cancel before mapping") {
          await stop();
          await peer.request("_zcode/ping", {});
        } else if (action === "keep alias holder" || action === "close raw first") {
          await close(peer, raw);
          expect(holders()).toBe(1);
          if (action === "close raw first") await close(client, sessionId);
        } else if (action === "keep raw holder" || action === "close both") {
          await close(client, sessionId);
          expect(holders()).toBe(1);
          if (action === "close both") await close(peer, raw);
        }
        if (action === "close both" || action === "close raw first") expect(holders()).toBe(0);
        for (const id of [sessionId, raw]) {
          expect(server.resolveSid(id)).toBeUndefined();
          expect(server.isDiscoveryRetired(id)).toBe(false);
          expect(isClosedSessionId(id)).toBe(false);
        }
        expect(fake.sends).toEqual([]);
        resume.release();
        expect((await answer(peer, 213)).error).toBeUndefined();
        expect(server.resolveSid(raw)).toBe(raw);
        if (action === "cancel" || action === "cancel other") {
          await stop();
          await vi.waitFor(() => expect(fake.sends).toEqual(["session/stop", "v4/command"]));
        }
        staging.release();
        const response = await answer(client, 212);
        const send =
          action === "keep raw holder" ||
          action === "keep alias holder" ||
          action === "cancel other";
        expect(fake.calls.filter((m) => m === "session/send")).toHaveLength(send ? 1 : 0);
        if (send) {
          expect(response.result).toMatchObject(
            face === "V1" ? { stopReason: "end_turn" } : { messageId: "msg_1" },
          );
        } else {
          expect(response.result).toEqual(
            face === "V1" ? { stopReason: "cancelled" } : { messageId: expect.any(String) },
          );
          await vi.waitFor(() => expect(existsSync(file)).toBe(false));
        }
      } finally {
        resume.release();
        staging.release();
        if (file) rmSync(file, { force: true });
        server.dispose();
      }
    },
  );

  it.each(["raw first", "alias first", "keep alias", "alias changed"])(
    "matches both waiting inputs on the last close (%s)",
    async (order) => {
      const alias = `two-inputs-${order}`;
      vi.stubEnv("ZCODE_HOME", path.join(zcodeHomeDir(), alias));
      await recordMaterializedSession(alias, ZSID, process.cwd());
      const server = new ZcodeAcpServer();
      const fake = fakeBackend({ onProbe: async () => "ready" });
      server.backend = fake.backend;
      server.registerSession(ZSID, ZSID);
      server.markBackendLoaded(ZSID);
      const raw = await connectV2(server);
      const peer = await connectV1(server);
      const rawFile = pauseFileStaging();
      let peerFile: ReturnType<typeof pauseFileStaging> | undefined;
      const files: string[] = [];
      try {
        await postFile(raw, ZSID, 215, alias);
        files.push(await rawFile.waitForFile());
        peerFile = pauseFileStaging();
        await postFile(peer, alias, 216);
        files.push(await peerFile.waitForFile());
        expect(server.resolveSid(alias)).toBeUndefined();
        const holders = () => server.clients.holdersOf([alias, ZSID]).length;
        expect(holders()).toBe(2);
        if (order === "alias changed")
          await recordMaterializedSession(alias, HISTORY_SID, process.cwd());
        const closeAlias = () => peer.request("session/close", { sessionId: alias });
        if (order === "alias first") await closeAlias();
        await raw.request("session/close", { sessionId: ZSID });
        if (order === "raw first") await closeAlias();
        const held = order === "keep alias";
        const retireRaw = order === "alias first" || order === "alias changed";
        expect(holders()).toBe(held || order === "alias changed" ? 1 : 0);
        expect(fake.sends).toEqual(retireRaw ? ["session/close"] : []);
        expect(isClosedSessionId(alias)).toBe(false);
        expect(isClosedSessionId(ZSID)).toBe(retireRaw);
        rawFile.release();
        const first = await answer(raw, 215);
        if (held) expect(first.result).toMatchObject({ messageId: "msg_1" });
        else expect(first.error).toMatchObject({ data: { reasonCode: "cancelledBeforeSend" } });
        expect(lookupPromptKey(ZSID, alias)).toBe(held ? "msg_1" : undefined);
        peerFile.release();
        expect((await answer(peer, 216)).result).toMatchObject({
          stopReason: held ? "end_turn" : "cancelled",
        });
        expect(fake.calls.filter((m) => m === "session/send")).toHaveLength(held ? 2 : 0);
        if (!held) await vi.waitFor(() => expect(files.filter(existsSync)).toEqual([]));
      } finally {
        rawFile.release();
        peerFile?.release();
        for (const file of files) rmSync(file, { force: true });
        server.dispose();
      }
    },
  );

  it.each(["held", "both close", "other target", "failed"])(
    "counts the view restoring a serve alias only while it holds this target (%s)",
    async (phase) => {
      const alias = `restoring-${phase}`;
      vi.stubEnv("ZCODE_HOME", path.join(zcodeHomeDir(), alias));
      const target = phase === "other target" ? HISTORY_SID : ZSID;
      await recordMaterializedSession(alias, target, process.cwd());
      const server = new ZcodeAcpServer({ serveMode: true });
      const resume = hold();
      const fake = fakeBackend({
        listedSid: target,
        model: { providerId: "custom:live", modelId: "actual" },
        onResume: async () => {
          await resume.untilReleased;
          if (phase === "failed") throw new Error("session not found");
        },
      });
      server.backend = fake.backend;
      server.registerSession(ZSID, ZSID);
      server.markBackendLoaded(ZSID);
      const client = await connectV1(server);
      const peer = await connectV2(server);
      const staging = pauseFileStaging();
      let file = "";
      try {
        await postFile(client, ZSID, 217);
        file = await staging.waitForFile();
        await peer.send({
          jsonrpc: "2.0",
          id: 218,
          method: "session/resume",
          params: { sessionId: alias, cwd: process.cwd(), mcpServers: [] },
        });
        await vi.waitFor(() => expect(fake.calls).toContain("session/resume"));
        expect(server.resolveSid(alias)).toBeUndefined();
        expect(server.clients.holdersOf([alias, ZSID])).toHaveLength(2);
        if (phase === "failed") {
          resume.release();
          expect((await answer(peer, 218)).error).toBeDefined();
          expect(server.clients.holdersOf([alias])).toHaveLength(0);
          await cancel(server, { sessionId: alias });
        } else {
          await client.request("session/close", { sessionId: ZSID });
          expect(server.clients.holdersOf([alias])).toHaveLength(1);
          if (phase === "both close") await peer.request("session/close", { sessionId: alias });
        }
        expect(fake.sends).toEqual(phase === "other target" ? ["session/close"] : []);
        expect(server.isDiscoveryRetired(ZSID)).toBe(phase === "other target");
        expect(isClosedSessionId(alias)).toBe(false);
        resume.release();
        if (phase !== "failed") expect((await answer(peer, 218)).error).toBeUndefined();
        staging.release();
        const send = phase === "held" || phase === "failed";
        expect((await answer(client, 217)).result).toMatchObject({
          stopReason: send ? "end_turn" : "cancelled",
        });
        expect(fake.calls.filter((m) => m === "session/send")).toHaveLength(send ? 1 : 0);
      } finally {
        resume.release();
        staging.release();
        if (file) rmSync(file, { force: true });
        server.dispose();
      }
    },
  );

  it.each([
    ["raw", "cancel", false],
    ["raw", "force", false],
    ["writer", "close", false],
    ["old", "cancel", true],
    ["old", "close", true],
    ["raw", "close", true],
    ["raw", "cancel between publications", false],
    ["writer", "cancel between publications", false],
  ] as const)(
    "separates a new input from an older resume of the same alias (%s %s)",
    async (caller, action, send) => {
      const { alias, server, fake, start, dispose } = overlappingResumes();
      const raw = await connectV2(server);
      const writer = await connectV1(server);
      const stage = pauseFileStaging();
      let file = "";
      try {
        const old = await start(HISTORY_SID, 224);
        await recordMaterializedSession(alias, ZSID, process.cwd());
        await postFile(writer, alias, 225);
        file = await stage.waitForFile();
        const client = { raw, writer, old: old.client }[caller];
        const params = { sessionId: caller === "raw" ? ZSID : alias };
        const next = action === "cancel between publications" ? await start(ZSID, 229) : undefined;
        if (next) {
          await old.finish();
          expect(server.resolveSid(alias)).toBe(HISTORY_SID);
        }
        if (action === "force") {
          expect(await retireSession(server, ZSID, { force: true })).toMatchObject({
            aliases: [ZSID],
          });
        } else if (action === "close") {
          expect((await client.request("session/close", params)).result).toEqual({});
        } else {
          await client.send({ jsonrpc: "2.0", method: "session/cancel", params });
          await client.request(client === writer ? "session/list" : "_zcode/ping", {});
          expect(fake.sends).toEqual(caller === "raw" ? ["session/stop", "v4/command"] : []);
        }
        if (next) {
          await next.finish();
          expect(server.resolveSid(alias)).toBe(ZSID);
        }
        expect(server.isDiscoveryRetired(ZSID)).toBe(action === "force");
        stage.release();
        expect((await answer(writer, 225)).result).toMatchObject({
          stopReason: send ? "end_turn" : "cancelled",
        });
        expect(fake.calls.filter((m) => m === "session/send")).toHaveLength(send ? 1 : 0);
        if (!send) await vi.waitFor(() => expect(existsSync(file)).toBe(false));
        if (!next) await old.finish(send ? ZSID : undefined);
      } finally {
        stage.release();
        if (file) rmSync(file, { force: true });
        dispose();
      }
    },
  );

  it.each([
    ["neither", "never"],
    ["neither", "before"],
    ["neither", "after"],
    ["first", "before"],
    ["second", "never"],
    ["second", "after"],
  ])(
    "checks the owner of each overlapping resume (%s published, first alias closed %s raw close)",
    async (published, leave) => {
      const { alias, server, fake, start, dispose } = overlappingResumes();
      const raw = await connectV1(server);
      const stage = pauseFileStaging();
      let file = "";
      try {
        await postFile(raw, ZSID, 226);
        file = await stage.waitForFile();
        const first = await start(ZSID, 227);
        const second = await start(HISTORY_SID, 228);
        if (published === "first") await first.finish();
        if (published === "second") await second.finish();
        const closeAlias = () => first.client.request("session/close", { sessionId: alias });
        if (leave === "before") await closeAlias();
        await raw.request("session/close", { sessionId: ZSID });
        if (leave === "after") await closeAlias();
        // The second connection still holds the alias, but only for HISTORY_SID.
        const retire = leave === "before";
        expect(server.isDiscoveryRetired(ZSID)).toBe(retire);
        expect(server.isDiscoveryRetired(HISTORY_SID)).toBe(false);
        expect(fake.sends).toEqual(retire ? ["session/close"] : []);
        stage.release();
        const send = leave === "never";
        expect((await answer(raw, 226)).result).toMatchObject({
          stopReason: send ? "end_turn" : "cancelled",
        });
        expect(fake.calls.filter((m) => m === "session/send")).toHaveLength(send ? 1 : 0);
        if (published !== "first")
          await first.finish(published === "second" ? HISTORY_SID : undefined);
        if (published !== "second") await second.finish();
      } finally {
        stage.release();
        if (file) rmSync(file, { force: true });
        dispose();
      }
    },
  );

  it.each([
    ["cancel", true],
    ["cancel", false],
    ["final close", true],
    ["final close", false],
    ["peer close", true],
    ["peer close", false],
  ] as const)(
    "uses the reopened alias while its closed resume is pending (%s, same connection: %s)",
    async (action, reuse) => {
      const { alias, server, fake, start, dispose } = overlappingResumes();
      const params = { sessionId: alias };
      const holders = () => server.clients.holdersOf([alias]).length;
      const stage = pauseFileStaging();
      let file = "";
      try {
        const old = await start(HISTORY_SID, 230);
        expect((await old.client.request("session/close", params)).result).toEqual({});
        expect(holders()).toBe(0);
        const peer = await start(ZSID, 231);
        await peer.finish();
        if (action === "final close") await peer.client.request("session/close", params);

        const writer = reuse ? old.client : await connectV2(server);
        const key = `reopen-${action}-${reuse}`;
        await postFile(writer, alias, 232, key);
        file = await stage.waitForFile();
        expect(server.resolveSid(alias)).toBe(ZSID);
        expect(holders()).toBe(action === "final close" ? 1 : 2);
        if (action === "cancel") {
          await writer.send({ jsonrpc: "2.0", method: "session/cancel", params });
          await writer.request("_zcode/ping", {});
        } else if (action === "final close") {
          expect((await writer.request("session/close", params)).result).toMatchObject({
            _meta: { zcode: { retired: true } },
          });
        } else {
          expect((await peer.client.request("session/close", params)).result).toEqual({});
          expect(server.isDiscoveryRetired(alias)).toBe(false);
          expect(fake.sends).toEqual([]);
        }
        const remaining = action === "cancel" ? 2 : action === "peer close" ? 1 : 0;
        expect(holders()).toBe(remaining);
        expect(old.client.received.some((msg) => msg.id === 230)).toBe(false);
        stage.release();
        const input = await answer(writer, 232);
        const send = action === "peer close";
        expect(fake.calls.filter((m) => m === "session/send")).toHaveLength(send ? 1 : 0);
        expect(lookupPromptKey(ZSID, key)).toBe(send ? "msg_1" : undefined);
        if (send) expect(input.result).toMatchObject({ messageId: "msg_1" });
        else {
          expect(input.error).toMatchObject({ data: { reasonCode: "cancelledBeforeSend" } });
          await vi.waitFor(() => expect(existsSync(file)).toBe(false));
        }
        await old.finish(ZSID);
        expect(holders()).toBe(remaining);
      } finally {
        stage.release();
        if (file) rmSync(file, { force: true });
        dispose();
      }
    },
  );

  it.each(["cancel", "close"])(
    "targets the new attachment during menu setup despite an older resume on the same connection (%s)",
    async (action) => {
      vi.stubEnv("ZCODE_HOME", path.join(zcodeHomeDir(), `menu-${action}`));
      const { alias, server, fake, start, dispose } = overlappingResumes();
      const { held, waitForMenu } = pauseInitialMenu(server, fake);
      const params = { sessionId: alias };
      try {
        const old = await start(HISTORY_SID, 233);
        await recordMaterializedSession(alias, ZSID, process.cwd());
        await postFile(old.client, alias, 234);
        await waitForMenu();
        expect(server.resolveSid(alias)).toBe(ZSID);
        expect(stagingFiles()).toHaveLength(1);
        expect(server.pendingTurns.size).toBe(0);
        if (action === "cancel") {
          await old.client.send({ jsonrpc: "2.0", method: "session/cancel", params });
          await old.client.request("_zcode/ping", {});
        } else {
          await old.client.request("session/close", params);
          expect(server.clients.holdersOf([alias])).toHaveLength(0);
        }
        held.release();
        await answer(old.client, 234);
        expect(fake.calls).not.toContain("session/send");
        await vi.waitFor(() => expect(stagingFiles()).toEqual([]));
        expect(server.isDiscoveryRetired(alias)).toBe(action === "close");
        await old.finish(ZSID);
      } finally {
        held.release();
        dispose();
      }
    },
  );

  it.each([
    ["waiting", "cancel"],
    ["waiting", "final close"],
    ["waiting", "peer close"],
    ["running", "cancel"],
    ["running", "peer close"],
  ])(
    "keeps the new prompt's owner despite an older resume on the same connection (%s, %s)",
    async (phase, action) => {
      const running = phase === "running";
      const { alias, server, fake, start, dispose } = overlappingResumes(running);
      const params = { sessionId: alias };
      const gate = hold();
      const key = `owner-${phase}-${action}`;
      try {
        const old = await start(HISTORY_SID, 235);
        const peer = await start(ZSID, 236);
        await peer.finish();
        if (action === "final close") await peer.client.request("session/close", params);
        const lock = running ? undefined : withPreemptLock(server, ZSID, () => gate.untilReleased);
        await postPrompt(old.client, alias, 237, key);
        if (running) {
          expect((await answer(old.client, 237)).result).toMatchObject({ messageId: "msg_1" });
          expect(server.pendingTurns.size).toBe(1);
        } else {
          await vi.waitFor(() => {
            expect(server.preemptLocks.get(ZSID)).toBeDefined();
            expect(server.preemptLocks.get(ZSID)).not.toBe(lock);
          });
        }
        expect(old.client.received.some((msg) => msg.id === 235)).toBe(false);
        const cancelOwner = async () => {
          await old.client.send({ jsonrpc: "2.0", method: "session/cancel", params });
          await old.client.request("_zcode/ping", {});
        };
        if (action === "cancel") await cancelOwner();
        else {
          const closer = action === "peer close" ? peer.client : old.client;
          await closer.request("session/close", params);
        }
        gate.release();
        if (running) {
          if (action === "peer close") {
            expect(fake.sends).toEqual([]);
            expect(server.pendingTurns.size).toBe(1);
            expect(server.clients.holdersOf([alias])).toHaveLength(1);
            await cancelOwner();
          }
          await vi.waitFor(() => expect(fake.sends).toContain("session/stop"));
        } else {
          const reply = await answer(old.client, 237);
          if (action === "peer close") expect(reply.result).toMatchObject({ messageId: "msg_1" });
          else expect(reply.error).toMatchObject({ data: { reasonCode: "cancelledBeforeSend" } });
        }
        const sent = running || action === "peer close";
        expect(fake.calls.filter((m) => m === "session/send")).toHaveLength(sent ? 1 : 0);
        expect(lookupPromptKey(ZSID, key)).toBe(sent ? "msg_1" : undefined);
        expect(server.isDiscoveryRetired(alias)).toBe(action === "final close");
        await old.finish(ZSID);
        expect(server.clients.holdersOf([alias])).toHaveLength(
          action === "cancel" ? 2 : action === "peer close" ? 1 : 0,
        );
      } finally {
        gate.release();
        dispose();
      }
    },
  );

  it.each([
    ["running", "blank"],
    ["running", "timeout"],
    ["waiting", "blank"],
    ["waiting", "timeout"],
  ])(
    "preserves the recovering holder when a new prompt fails before publication (%s, %s)",
    async (phase, failure) => {
      const running = phase === "running";
      const { alias, server, fake, start, dispose } = overlappingResumes(running);
      const writer = await connectV2(server);
      const gate = hold();
      const key = `held-${phase}-${failure}`;
      try {
        const lock = running ? undefined : withPreemptLock(server, ZSID, () => gate.untilReleased);
        await postPrompt(writer, ZSID, 238, key);
        if (running) {
          expect((await answer(writer, 238)).result).toMatchObject({ messageId: "msg_1" });
          expect(server.pendingTurns.size).toBe(1);
        } else {
          await vi.waitFor(() => {
            expect(server.preemptLocks.get(ZSID)).toBeDefined();
            expect(server.preemptLocks.get(ZSID)).not.toBe(lock);
          });
        }
        const old = await start(ZSID, 239);
        if (failure === "blank") {
          const rejected = await old.client.request("session/prompt", {
            sessionId: alias,
            prompt: [{ type: "text", text: "  " }],
          });
          expect(rejected.error).toMatchObject({ code: -32602 });
        } else {
          const request = fake.backend.request.bind(fake.backend);
          const spy = vi.spyOn(fake.backend, "request").mockImplementation(async (...args) => {
            if (args[1] === "session/list") return { id: args[0], error: { message: "timeout" } };
            return request(...args);
          });
          await postFile(old.client, alias, 240);
          expect((await answer(old.client, 240)).error).toMatchObject({
            message: "cannot verify session workspace: timeout",
          });
          spy.mockRestore();
        }
        expect(server.resolveSid(alias)).toBeUndefined();
        await writer.request("session/close", { sessionId: ZSID });
        expect(server.clients.holdersOf([alias])).toHaveLength(1);
        expect(server.clients.holdersOf([ZSID])).toHaveLength(0);
        expect(server.isDiscoveryRetired(ZSID)).toBe(false);
        expect(fake.sends).toEqual([]);
        gate.release();
        if (!running)
          expect((await answer(writer, 238)).result).toMatchObject({ messageId: "msg_1" });
        await old.finish();
        expect(server.resolveSid(alias)).toBe(ZSID);
        expect(fake.calls.filter((m) => m === "session/send")).toHaveLength(1);
        expect(lookupPromptKey(ZSID, key)).toBe("msg_1");
      } finally {
        gate.release();
        if (server.pendingTurns.size) await cancel(server, { sessionId: ZSID });
        dispose();
      }
    },
  );

  it.each([
    ["V2", "raw then alias"],
    ["V1", "raw then alias"],
    ["V2", "alias then raw"],
    ["V2", "keep raw"],
    ["V2", "keep alias"],
  ])(
    "counts the verifying input as the connection's current view over an older resume (%s, %s)",
    async (face, order) => {
      vi.stubEnv("ZCODE_HOME", path.join(zcodeHomeDir(), face + order));
      const { alias, server, fake, start, dispose } = overlappingResumes();
      const raw = await (face === "V1" ? connectV1(server) : connectV2(server));
      const key = face === "V2" ? "raw-key" : undefined;
      const keepRaw = order === "keep raw";
      const keepAlias = order === "keep alias";
      const reply = await raw.request("session/resume", {
        sessionId: ZSID,
        cwd: process.cwd(),
        mcpServers: [],
      });
      expect(reply.error).toBeUndefined();
      const old = await start(HISTORY_SID, 242);
      const verify = pauseWorkspaceCheck(fake.backend, ZSID);
      const lock = keepRaw ? undefined : pauseRegistration(server);
      try {
        await recordMaterializedSession(alias, ZSID, process.cwd());
        if (lock) {
          await postFile(raw, ZSID, 243, key);
          await lock.wait();
        }
        await postFile(old.client, alias, 244);
        await verify.wait();
        expect(server.resolveSid(alias)).toBeUndefined();
        expect(server.clients.holdersOf([ZSID, alias])).toHaveLength(2);
        expect(server.pendingTurns.size).toBe(0);
        const closeAlias = () => old.client.request("session/close", { sessionId: alias });
        if (order === "alias then raw") await closeAlias();
        if (!keepRaw) await raw.request("session/close", { sessionId: ZSID });
        if (keepRaw || order === "raw then alias") await closeAlias();
        expect(server.clients.holdersOf([ZSID, alias])).toHaveLength(keepRaw || keepAlias ? 1 : 0);
        if (lock) {
          lock.release();
          const reply = await answer(raw, 243);
          if (!key) expect(reply.result).toMatchObject({ stopReason: "cancelled" });
          else {
            if (keepAlias) expect(reply.result).toMatchObject({ messageId: "msg_1" });
            else expect(reply.error).toMatchObject({ data: { reasonCode: "cancelledBeforeSend" } });
            expect(lookupPromptKey(ZSID, key)).toBe(keepAlias ? "msg_1" : undefined);
          }
          await vi.waitFor(() => expect(server.pendingTurns.size).toBe(0));
        }
        verify.release();
        expect((await answer(old.client, 244)).error).toBeUndefined();
        expect(fake.calls.filter((m) => m === "session/send")).toHaveLength(
          keepAlias ? 2 : keepRaw ? 1 : 0,
        );
        await old.finish(keepRaw || keepAlias ? ZSID : undefined);
        if (!keepRaw && !keepAlias) await vi.waitFor(() => expect(stagingFiles()).toEqual([]));
      } finally {
        lock?.release();
        verify.release();
        dispose();
      }
    },
  );

  it.each([
    ["waiting", "cancel"],
    ["running", "cancel"],
    ["waiting", "cancel then retry"],
    ["running", "cancel then retry"],
    ["waiting", "peer close"],
    ["running", "peer close"],
  ])(
    "keeps the mapped input in control while its previous workspace check lingers (%s, %s)",
    async (phase, action) => {
      vi.stubEnv("ZCODE_HOME", path.join(zcodeHomeDir(), phase + action));
      const running = phase === "running";
      const { alias, server, fake, start, dispose } = overlappingResumes(running);
      const client = await connectV2(server);
      const peer = await start(ZSID, 245);
      const verify = pauseWorkspaceCheck(fake.backend, HISTORY_SID, true);
      const params = { sessionId: alias };
      const cancelOwner = async () => {
        await client.send({ jsonrpc: "2.0", method: "session/cancel", params });
        await client.request("_zcode/ping", {});
      };
      let lock: ReturnType<typeof pauseRegistration> | undefined;
      try {
        await recordMaterializedSession(alias, HISTORY_SID, process.cwd());
        await postFile(client, alias, 246);
        await verify.wait();
        if (action === "cancel then retry") await cancelOwner();
        await peer.finish();
        expect(server.resolveSid(alias)).toBe(ZSID);
        expect(lookupLazySession(alias)?.zcodeSid).toBe(HISTORY_SID);
        if (!running) lock = pauseRegistration(server);
        await postPrompt(client, alias, 247, "new-key");
        if (lock) await lock.wait();
        else expect((await answer(client, 247)).result).toMatchObject({ messageId: "msg_1" });
        expect(server.clients.holdersOf([alias])).toHaveLength(2);
        const held = action === "peer close";
        if (held) await peer.client.request("session/close", params);
        else await cancelOwner();
        lock?.release();
        if (running) {
          if (held) {
            expect(fake.sends).toEqual([]);
            expect(server.pendingTurns.size).toBe(1);
          } else expect(fake.sends).toContain("session/stop");
        } else {
          const reply = await answer(client, 247);
          if (held) expect(reply.result).toMatchObject({ messageId: "msg_1" });
          else expect(reply.error).toMatchObject({ data: { reasonCode: "cancelledBeforeSend" } });
        }
        const sent = running || held;
        expect(fake.calls.filter((m) => m === "session/send")).toHaveLength(sent ? 1 : 0);
        expect(lookupPromptKey(ZSID, "new-key")).toBe(sent ? "msg_1" : undefined);
        expect(server.isDiscoveryRetired(alias)).toBe(false);
        verify.release();
        expect((await answer(client, 246)).error).toMatchObject({
          message: "cannot verify session workspace: timeout",
        });
        expect(server.resolveSid(alias)).toBe(ZSID);
        if (running && held) await cancelOwner();
        await vi.waitFor(() => expect(server.pendingTurns.size).toBe(0));
      } finally {
        lock?.release();
        verify.release();
        if (server.pendingTurns.size) await cancel(server, { sessionId: ZSID });
        dispose();
      }
    },
  );

  it.each([
    ["V1", "close"],
    ["V2", "close"],
    ["V1", "cancel then close"],
    ["V2", "cancel then close"],
    ["V2", "restore then close"],
    ["V2", "sender closes during subscription"],
    ["V2", "keep third window"],
    ["V2", "cancel only"],
  ])(
    "rechecks the last view after the sender has already closed (%s, %s)",
    async (face, action) => {
      vi.stubEnv("ZCODE_HOME", path.join(zcodeHomeDir(), face + action));
      const subscribe = action === "sender closes during subscription" ? hold() : undefined;
      const { alias, server, fake, start, dispose } = overlappingResumes(
        false,
        subscribe?.untilReleased,
      );
      const sender = await (face === "V1" ? connectV1(server) : connectV2(server));
      const key = face === "V2" ? "raw-key" : undefined;
      const keepThird = action === "keep third window";
      const keepAlias = action === "cancel only";
      const restored = action === "restore then close";
      const lock = pauseRegistration(server);
      const verify = pauseWorkspaceCheck(fake.backend, HISTORY_SID);
      try {
        if (keepThird) {
          const third = await connectV2(server);
          const reply = await third.request("session/resume", {
            sessionId: ZSID,
            cwd: process.cwd(),
            mcpServers: [],
          });
          expect(reply.error).toBeUndefined();
        }
        await postFile(sender, ZSID, 248, key);
        if (subscribe)
          await vi.waitFor(() => expect(fake.calls).toContain("v4/conversation/subscribe"));
        else await lock.wait();
        const last = await start(ZSID, 249);
        await sender.request("session/close", { sessionId: ZSID });
        if (subscribe) {
          subscribe.release();
          await lock.wait();
        }
        expect(server.clients.holdersOf([alias])).toHaveLength(1);
        expect(server.clients.holdersOf([ZSID])).toHaveLength(keepThird ? 1 : 0);
        expect(fake.sends).toEqual([]);

        await recordMaterializedSession(alias, HISTORY_SID, process.cwd());
        await postFile(last.client, alias, 250);
        await verify.wait();
        expect(stagingFiles()).toHaveLength(2);
        if (action === "cancel then close" || keepAlias) await cancelFromWindow(last.client, alias);
        if (restored) await last.finish();
        if (!keepAlias) await last.client.request("session/close", { sessionId: alias });
        const send = keepThird || keepAlias;
        expect(server.clients.holdersOf([alias, ZSID])).toHaveLength(send ? 1 : 0);
        lock.release();
        const response = await answer(sender, 248);
        if (!key) expect(response.result).toMatchObject({ stopReason: "cancelled" });
        else if (send) expect(response.result).toMatchObject({ messageId: "msg_1" });
        else expect(response.error).toMatchObject({ data: { reasonCode: "cancelledBeforeSend" } });
        expect(lookupPromptKey(ZSID, "raw-key")).toBe(send ? "msg_1" : undefined);
        verify.release();
        await answer(last.client, 250);
        if (!restored) await last.finish();
        expect(server.resolveSid(alias)).toBe(ZSID);
        expect(fake.calls.filter((m) => m === "session/send")).toHaveLength(send ? 1 : 0);
        if (!send) await vi.waitFor(() => expect(stagingFiles()).toEqual([]));
      } finally {
        subscribe?.release();
        verify.release();
        lock.release();
        dispose();
      }
    },
  );

  it.each([
    ["waiting", "close during restore"],
    ["running", "close during restore"],
    ["waiting", "close after restore"],
    ["running", "close after restore"],
    ["waiting", "cancel again"],
    ["running", "cancel again"],
  ])(
    "releases a cancelled selection before verification returns (%s, %s)",
    async (phase, action) => {
      vi.stubEnv("ZCODE_HOME", path.join(zcodeHomeDir(), phase + action));
      const running = phase === "running";
      const { alias, server, fake, start, dispose } = overlappingResumes(running);
      const sender = await connectV2(server);
      const during = action === "close during restore";
      const cancelAgain = action === "cancel again";
      const sid = during ? ZSID : alias;
      const verify = pauseWorkspaceCheck(fake.backend, HISTORY_SID);
      const lock = running ? undefined : pauseRegistration(server);
      const submit = async () => {
        await postFile(sender, sid, 251, "live-key");
        if (lock) await lock.wait();
        else expect((await answer(sender, 251)).result).toMatchObject({ messageId: "msg_1" });
      };
      try {
        if (during) await submit();
        const view = await start(ZSID, 252);
        await recordMaterializedSession(alias, HISTORY_SID, process.cwd());
        await postFile(view.client, alias, 253);
        await verify.wait();
        await cancelFromWindow(view.client, alias);
        if (!during) {
          await view.finish();
          const reply = await sender.request("session/resume", {
            sessionId: alias,
            cwd: process.cwd(),
            mcpServers: [],
          });
          expect(reply.error).toBeUndefined();
          expect(server.resolveSid(alias)).toBe(ZSID);
          await submit();
        }
        expect(server.clients.holdersOf([alias, ZSID])).toHaveLength(2);
        expect(fake.sends).toEqual([]);
        if (cancelAgain) await cancelFromWindow(view.client, alias);
        else await sender.request("session/close", { sessionId: sid });
        expect(server.isDiscoveryRetired(sid)).toBe(false);
        if (cancelAgain && running) expect(fake.sends).toContain("session/stop");
        else if (!cancelAgain) expect(fake.sends).toEqual([]);
        lock?.release();
        if (!running) {
          const reply = await answer(sender, 251);
          if (cancelAgain)
            expect(reply.error).toMatchObject({ data: { reasonCode: "cancelledBeforeSend" } });
          else expect(reply.result).toMatchObject({ messageId: "msg_1" });
        }
        verify.release();
        await answer(view.client, 253);
        if (during) await view.finish();
        expect(server.resolveSid(alias)).toBe(ZSID);
        const sent = running || !cancelAgain;
        expect(fake.calls.filter((m) => m === "session/send")).toHaveLength(sent ? 1 : 0);
        expect(lookupPromptKey(ZSID, "live-key")).toBe(sent ? "msg_1" : undefined);
      } finally {
        lock?.release();
        verify.release();
        if (server.pendingTurns.size) await cancel(server, { sessionId: ZSID });
        dispose();
      }
    },
  );

  it.each([
    ["V1", "cancelled"],
    ["V2", "cancelled"],
    ["V1", "timed out"],
    ["V2", "timed out"],
    ["V2", "not submitted"],
    ["V2", "closed"],
  ])(
    "keeps an unpublished alias separate from a running backend after cleanup (%s, %s)",
    async (face, phase) => {
      const { server, fake, resume } = twoConversations(face + phase);
      const owner = await connectV2(server);
      const window = await (face === "V1" ? connectV1(server) : connectV2(server));
      const alias = "owner-alias";
      const timedOut = phase === "timed out";
      const verify =
        phase === "not submitted"
          ? undefined
          : pauseWorkspaceCheck(fake.backend, HISTORY_SID, timedOut);
      try {
        await recordMaterializedSession(alias, ZSID, process.cwd());
        await resume(owner, alias);
        await recordMaterializedSession(ZSID, HISTORY_SID, process.cwd());
        if (verify) {
          await postFile(window, ZSID, 254);
          await verify.wait();
        }
        await postPrompt(owner, alias, 255, "owner");
        expect((await answer(owner, 255)).result).toMatchObject({ messageId: "msg_1" });
        const [turn] = server.pendingTurns.values();
        expect(turn).toMatchObject({ acpSid: alias, zcodeSid: ZSID, cancelled: false });
        if (verify) {
          if (!timedOut) await cancelFromWindow(window, ZSID, face);
          verify.release();
          const first = await answer(window, 254);
          if (timedOut) expect(first.error).toBeDefined();
          else expect(first.error).toBeUndefined();
          await vi.waitFor(() => expect(stagingFiles()).toEqual([]));
          expect(server.clients.holdersOf([ZSID])).toHaveLength(1);
        }
        expect(server.resolveSid(ZSID)).toBeUndefined();
        expect(fake.sends).toEqual([]);
        if (phase === "closed") {
          expect(await retireSession(server, ZSID, { force: true })).toEqual({ error: "unknown" });
          await window.request("session/close", { sessionId: ZSID });
        } else await cancelFromWindow(window, ZSID, face);
        expect(turn!.cancelled).toBe(false);
        expect(fake.sends).toEqual([]);
        expect(server.isDiscoveryRetired(alias)).toBe(false);
        await resume(window, ZSID);
        expect(server.resolveSid(ZSID)).toBe(HISTORY_SID);
        expect(server.resolveSid(alias)).toBe(ZSID);
        await cancelFromWindow(owner, alias);
        expect(turn!.cancelled).toBe(true);
      } finally {
        verify?.release();
        if (server.pendingTurns.size) await cancel(server, { sessionId: alias });
        server.dispose();
      }
    },
  );

  it.each([
    ["V1", "last close"],
    ["V2", "last close"],
    ["V2", "new holder"],
    ["V2", "no running turn"],
  ])(
    "rechecks the previous conversation when detaching a non-owner alias (%s, %s)",
    async (face, action) => {
      const { server, fake, resume } = twoConversations(face + action);
      const sender = await (face === "V1" ? connectV1(server) : connectV2(server));
      const window = await connectV2(server);
      const owner = await connectV2(server);
      const alias = "moving-alias";
      const keep = action === "new holder";
      const live = action !== "no running turn";
      const lock = pauseRegistration(server, HISTORY_SID);
      let verify: ReturnType<typeof pauseWorkspaceCheck> | undefined;
      try {
        await resume(sender, HISTORY_SID);
        await postFile(sender, HISTORY_SID, 256, face === "V2" ? "waiting" : undefined);
        await lock.wait();
        await recordMaterializedSession(alias, HISTORY_SID, process.cwd());
        verify = pauseWorkspaceCheck(fake.backend, HISTORY_SID, true);
        await postFile(window, alias, 257);
        await verify.wait();
        await sender.request("session/close", { sessionId: HISTORY_SID });
        expect(server.clients.holdersOf([HISTORY_SID])).toHaveLength(0);
        expect(server.clients.holdersOf([alias])).toHaveLength(1);
        await recordMaterializedSession(alias, ZSID, process.cwd());
        await resume(window, alias);
        verify.release();
        expect((await answer(window, 257)).error).toBeDefined();
        expect(server.resolveSid(alias)).toBe(ZSID);
        if (keep) await resume(await connectV2(server), HISTORY_SID);
        await resume(owner, ZSID);
        if (live) {
          await postPrompt(owner, ZSID, 258, "owner");
          expect((await answer(owner, 258)).result).toMatchObject({ messageId: "msg_1" });
        }
        const [turn] = server.pendingTurns.values();
        await window.request("session/close", { sessionId: alias });
        expect(server.clients.holdersOf([alias])).toHaveLength(0);
        expect(server.clients.holdersOf([ZSID])).toHaveLength(1);
        if (live) expect(turn).toMatchObject({ acpSid: ZSID, cancelled: false });
        expect(server.isDiscoveryRetired(ZSID)).toBe(false);
        expect(fake.sends).toEqual([]);
        await owner.request("session/close", { sessionId: ZSID });
        if (live) expect(turn!.cancelled).toBe(true);
        expect(server.clients.holdersOf([ZSID, HISTORY_SID, alias])).toHaveLength(keep ? 1 : 0);
        lock.release();
        const response = await answer(sender, 256);
        if (keep) expect(response.result).toMatchObject({ messageId: "msg_2" });
        else if (face === "V1") expect(response.result).toMatchObject({ stopReason: "cancelled" });
        else expect(response.error).toMatchObject({ data: { reasonCode: "cancelledBeforeSend" } });
        expect(lookupPromptKey(HISTORY_SID, "waiting")).toBe(keep ? "msg_2" : undefined);
        expect(fake.calls.filter((m) => m === "session/send")).toHaveLength(
          Number(live) + Number(keep),
        );
        if (!keep) await vi.waitFor(() => expect(stagingFiles()).toEqual([]));
      } finally {
        lock.release();
        verify?.release();
        if (server.pendingTurns.size) await cancel(server, { sessionId: ZSID });
        server.dispose();
      }
    },
  );

  it.each([
    ["waiting", "close"],
    ["running", "close"],
    ["waiting", "cancel"],
    ["running", "cancel"],
    ["waiting", "cancel from another view"],
    ["running", "cancel from another view"],
    ["waiting", "already rebound"],
    ["running", "already rebound"],
  ])(
    "uses the restore target selected before a peer changes the raw id on disk (%s, %s)",
    async (phase, action) => {
      const gate = hold();
      const onResume = vi.fn(async (_sid: string) => {});
      const { server, fake, resume } = twoConversations(phase + action, onResume);
      const owner = await connectV2(server);
      const peer = await connectV2(server);
      const alias = "sender";
      const running = phase === "running";
      const rebound = action === "already rebound";
      const stop = rebound || action === "cancel";
      let lock: ReturnType<typeof pauseRegistration> | undefined;
      try {
        await recordMaterializedSession(alias, ZSID, process.cwd());
        await resume(owner, alias);
        if (!running) lock = pauseRegistration(server);
        await postFile(owner, alias, 260, "file-key");
        if (lock) await lock.wait();
        else expect((await answer(owner, 260)).result).toMatchObject({ messageId: "msg_1" });
        const [turn] = server.pendingTurns.values();

        if (rebound) await recordMaterializedSession(ZSID, HISTORY_SID, process.cwd());
        onResume.mockClear().mockImplementationOnce(() => gate.untilReleased);
        await peer.send({
          jsonrpc: "2.0",
          id: 261,
          method: "session/resume",
          params: { sessionId: ZSID, cwd: process.cwd(), mcpServers: [] },
        });
        const selected = rebound ? HISTORY_SID : ZSID;
        await vi.waitFor(() => expect(onResume).toHaveBeenCalledWith(selected));
        if (!rebound) await recordMaterializedSession(ZSID, HISTORY_SID, process.cwd());
        expect(server.resolveSid(ZSID)).toBeUndefined();
        expect(lookupLazySession(ZSID)?.zcodeSid).toBe(HISTORY_SID);
        expect(server.clients.holdersOf([alias, ZSID])).toHaveLength(2);
        if (action === "cancel from another view") {
          // A third connection only knows the new alias. Rejection of
          // its attachment must not give it the peer's raw selection.
          const other = await connectV2(server);
          const check = pauseWorkspaceCheck(fake.backend, HISTORY_SID, true);
          await postFile(other, ZSID, 264);
          check.release();
          const rejected = await answer(other, 264);
          if (running)
            expect(rejected.error).toMatchObject({ data: { reasonCode: "attachmentsNotQueued" } });
          else
            expect(rejected.error).toMatchObject({
              message: "cannot verify session workspace: timeout",
            });
          expect(server.clients.holdersOf([ZSID])).toHaveLength(2);
          await cancelFromWindow(other, ZSID);
        } else if (action === "cancel") await cancelFromWindow(peer, ZSID);
        else await owner.request("session/close", { sessionId: alias });
        if (running) expect(turn!.cancelled).toBe(stop);
        expect(server.isDiscoveryRetired(alias)).toBe(rebound);
        if (!stop) expect(fake.sends).toEqual([]);
        lock?.release();
        const reply = await answer(owner, 260);
        const sent = running || !stop;
        if (sent) expect(reply.result).toMatchObject({ messageId: "msg_1" });
        else expect(reply.error).toMatchObject({ data: { reasonCode: "cancelledBeforeSend" } });
        expect(fake.calls.filter((m) => m === "session/send")).toHaveLength(Number(sent));
        expect(lookupPromptKey(ZSID, "file-key")).toBe(sent ? "msg_1" : undefined);
        gate.release();
        expect((await answer(peer, 261)).error).toBeUndefined();
        expect(server.resolveSid(ZSID)).toBe(selected);
      } finally {
        gate.release();
        lock?.release();
        if (server.pendingTurns.size) await cancel(server, { sessionId: alias });
        server.dispose();
      }
    },
  );

  it.each([
    ["V1", "raw", "owner first"],
    ["V2", "raw", "owner first"],
    ["V1", "alias", "owner first"],
    ["V2", "alias", "owner first"],
    ["V2", "raw", "release while running"],
    ["V2", "raw", "owner last"],
    ["V2", "raw", "keep sender"],
  ])(
    "checks staged input separately from the registered owner on final detach (%s, %s, %s)",
    async (face, spelling, order) => {
      const { server, fake, resume, finishTurn } = twoConversations(face + spelling + order);
      const sender = await (face === "V1" ? connectV1(server) : connectV2(server));
      const owner = await connectV2(server);
      const alias = "other-view";
      const own = spelling === "raw" ? ZSID : alias;
      const pending = spelling === "raw" ? alias : ZSID;
      const keep = order === "keep sender";
      const ownerLast = order === "owner last";
      const stage = pauseFileStaging();
      let file = "";
      try {
        await recordMaterializedSession(alias, ZSID, process.cwd());
        await resume(sender, pending);
        await resume(owner, own);
        await postFile(sender, pending, 262, face === "V2" ? "file-key" : undefined);
        file = await stage.waitForFile();
        await postPrompt(owner, own, 263, "owner-key");
        expect((await answer(owner, 263)).result).toMatchObject({ messageId: "msg_1" });
        const [turn] = server.pendingTurns.values();
        expect(turn).toMatchObject({ acpSid: own, cancelled: false });
        const closeSender = () => sender.request("session/close", { sessionId: pending });
        if (ownerLast) await closeSender();
        await owner.request("session/close", { sessionId: own });
        if (!ownerLast && !keep) await closeSender();
        expect(server.clients.holdersOf([alias, ZSID])).toHaveLength(keep ? 1 : 0);
        expect(turn!.cancelled).toBe(ownerLast);
        expect(server.isDiscoveryRetired(own)).toBe(ownerLast);
        if (!ownerLast && order !== "release while running") {
          finishTurn();
          await vi.waitFor(() => expect(server.pendingTurns.size).toBe(0));
        }
        stage.release();
        const result = await answer(sender, 262);
        if (keep) expect(result.result).toMatchObject({ messageId: "msg_2" });
        else if (face === "V1") expect(result.result).toMatchObject({ stopReason: "cancelled" });
        else expect(result.error).toMatchObject({ data: { reasonCode: "cancelledBeforeSend" } });
        if (!ownerLast) {
          expect(turn!.cancelled).toBe(false);
          expect(fake.sends).toEqual([]);
        }
        expect(fake.calls.filter((m) => m === "session/send")).toHaveLength(keep ? 2 : 1);
        expect(lookupPromptKey(ZSID, "file-key")).toBe(keep ? "msg_2" : undefined);
        expect(lookupPromptKey(ZSID, "owner-key")).toBe("msg_1");
        if (!keep) await vi.waitFor(() => expect(existsSync(file)).toBe(false));
      } finally {
        stage.release();
        if (file) rmSync(file, { force: true });
        if (server.pendingTurns.size) await cancel(server, { sessionId: own });
        server.dispose();
      }
    },
  );

  it.each([
    ["V1", "failed"],
    ["V2", "failed"],
    ["V1", "superseded"],
    ["V2", "superseded"],
    ["V2", "another holder"],
    ["V2", "reopened after failure"],
    ["V2", "restored"],
  ])("rechecks the last recovering view after the sender closes (%s, %s)", async (face, mode) => {
    vi.stubEnv("ZCODE_HOME", path.join(zcodeHomeDir(), face + mode));
    const { alias, server, fake, start, dispose } = overlappingResumes();
    const sender = await (face === "V1" ? connectV1(server) : connectV2(server));
    const lock = pauseRegistration(server);
    const attach = async () => {
      const peer = await connectV2(server);
      expect(
        (
          await peer.request("session/resume", {
            sessionId: ZSID,
            cwd: process.cwd(),
            mcpServers: [],
          })
        ).error,
      ).toBeUndefined();
    };
    try {
      if (mode === "another holder") await attach();
      await postFile(sender, ZSID, 265, face === "V2" ? "held" : undefined);
      await lock.wait();
      const view = await start(ZSID, 266);
      await sender.request("session/close", { sessionId: ZSID });
      expect(server.clients.holdersOf([alias])).toHaveLength(1);
      if (mode === "superseded") {
        const next = await start(HISTORY_SID, 267);
        await next.finish();
        await view.finish(HISTORY_SID);
        expect(server.clients.holdersOf([alias])).toHaveLength(1);
      } else if (mode === "restored") await view.finish();
      else {
        await view.fail();
        expect(server.clients.holdersOf([alias])).toHaveLength(0);
        if (mode === "reopened after failure") await attach();
      }
      expect(fake.sends).toEqual([]);
      lock.release();
      const reply = await answer(sender, 265);
      const send = mode === "another holder" || mode === "restored";
      if (send) expect(reply.result).toMatchObject({ messageId: "msg_1" });
      else if (face === "V1") expect(reply.result).toMatchObject({ stopReason: "cancelled" });
      else expect(reply.error).toMatchObject({ data: { reasonCode: "cancelledBeforeSend" } });
      expect(lookupPromptKey(ZSID, "held")).toBe(send ? "msg_1" : undefined);
      expect(fake.calls.filter((m) => m === "session/send")).toHaveLength(Number(send));
      if (!send) await vi.waitFor(() => expect(stagingFiles()).toEqual([]));
    } finally {
      lock.release();
      dispose();
    }
  });

  it.each([
    ["V1", "failed"],
    ["V2", "failed"],
    ["V1", "cancelled"],
    ["V2", "cancelled"],
    ["V2", "selected"],
  ])(
    "keeps a pending resume selection local after another view rejects the new alias (%s, %s)",
    async (face, mode) => {
      vi.stubEnv("ZCODE_HOME", path.join(zcodeHomeDir(), face + mode));
      const { alias, server, fake, start, dispose } = overlappingResumes();
      const sender = await connectV2(server);
      const other = await (face === "V1" ? connectV1(server) : connectV2(server));
      const lock = pauseRegistration(server);
      const check = pauseWorkspaceCheck(fake.backend, HISTORY_SID, mode !== "cancelled");
      try {
        await postFile(sender, ZSID, 268, "saved");
        await lock.wait();
        const view = await start(ZSID, 269);
        await recordMaterializedSession(alias, HISTORY_SID, process.cwd());
        await postFile(other, alias, 270);
        await check.wait();
        if (mode === "cancelled") await cancelFromWindow(other, alias, face);
        check.release();
        const attempt = await answer(other, 270);
        if (mode === "cancelled") expect(attempt.error).toBeUndefined();
        else expect(attempt.error).toBeDefined();
        expect(server.resolveSid(alias)).toBeUndefined();
        expect(server.clients.holdersOf([alias])).toHaveLength(2);
        if (mode === "selected") await cancelFromWindow(view.client, alias);
        else await cancelFromWindow(other, alias, face);
        expect(fake.sends).toEqual([]);
        lock.release();
        const response = await answer(sender, 268);
        const send = mode !== "selected";
        if (send) expect(response.result).toMatchObject({ messageId: "msg_1" });
        else expect(response.error).toMatchObject({ data: { reasonCode: "cancelledBeforeSend" } });
        expect(lookupPromptKey(ZSID, "saved")).toBe(send ? "msg_1" : undefined);
        expect(fake.calls.filter((m) => m === "session/send")).toHaveLength(Number(send));
        await view.finish();
        expect(server.resolveSid(alias)).toBe(ZSID);
      } finally {
        check.release();
        lock.release();
        dispose();
      }
    },
  );

  it.each([
    [ZSID, "close"],
    [HISTORY_SID, "close"],
    [HISTORY_SID, "leave open"],
    [ZSID, "close both"],
  ])(
    "checks the attachment's own conversation when a later resume selects another (%s, %s)",
    async (held, mode) => {
      vi.stubEnv("ZCODE_HOME", path.join(zcodeHomeDir(), held + mode));
      const { alias, server, fake, start, dispose } = overlappingResumes();
      const sender = await connectV2(server);
      const peer = await connectV2(server);
      let check: ReturnType<typeof pauseWorkspaceCheck> | undefined;
      try {
        expect(
          (
            await peer.request("session/resume", {
              sessionId: held,
              cwd: process.cwd(),
              mcpServers: [],
            })
          ).error,
        ).toBeUndefined();
        check = pauseWorkspaceCheck(fake.backend, ZSID);
        await recordMaterializedSession(alias, ZSID, process.cwd());
        await postFile(sender, alias, 271);
        await check.wait();
        const view = await start(HISTORY_SID, 272, sender);
        await recordMaterializedSession(alias, ZSID, process.cwd());
        if (mode !== "leave open") await sender.request("session/close", { sessionId: alias });
        if (mode === "close both") await peer.request("session/close", { sessionId: held });
        expect(server.clients.holdersOf([alias])).toHaveLength(Number(mode === "leave open"));
        expect(server.clients.holdersOf([ZSID])).toHaveLength(
          Number(held === ZSID && mode !== "close both"),
        );
        check.release();
        const send = mode === "leave open" || (held === ZSID && mode !== "close both");
        const reply = await answer(sender, 271);
        expect(reply.error).toBeUndefined();
        expect(fake.calls.filter((m) => m === "session/send")).toHaveLength(Number(send));
        if (send) expect(reply.result).toMatchObject({ messageId: "msg_1" });
        else await vi.waitFor(() => expect(stagingFiles()).toEqual([]));
        await view.finish(send ? ZSID : undefined);
        expect(server.resolveSid(alias)).toBe(send ? ZSID : HISTORY_SID);
      } finally {
        check?.release();
        dispose();
      }
    },
  );

  it.each([
    ["V1", "sender"],
    ["V2", "sender"],
    ["V1", "other"],
    ["V2", "other"],
    ["V2", "keep"],
    ["V2", "close"],
  ])(
    "honors the sender's cancel while the stored alias changes and returns (%s, %s)",
    async (face, action) => {
      vi.stubEnv("ZCODE_HOME", path.join(zcodeHomeDir(), face + action));
      const { alias, server, fake, dispose } = overlappingResumes();
      const sender = await (face === "V1" ? connectV1(server) : connectV2(server));
      const peer = await connectV2(server);
      let check: ReturnType<typeof pauseWorkspaceCheck> | undefined;
      try {
        if (action === "keep") {
          const opened = await peer.request("session/resume", {
            sessionId: ZSID,
            cwd: process.cwd(),
            mcpServers: [],
          });
          expect(opened.error).toBeUndefined();
        }
        check = pauseWorkspaceCheck(fake.backend, ZSID);
        await recordMaterializedSession(alias, ZSID, process.cwd());
        await postFile(sender, alias, 273);
        await check.wait();
        await recordMaterializedSession(alias, HISTORY_SID, process.cwd());
        if (action === "sender") await cancelFromWindow(sender, alias, face);
        else if (action === "other") await cancelFromWindow(peer, alias);
        else await sender.request("session/close", { sessionId: alias });
        await recordMaterializedSession(alias, ZSID, process.cwd());
        check.release();
        const reply = await answer(sender, 273);
        const send = action === "other" || action === "keep";
        expect(reply.error).toBeUndefined();
        expect(fake.calls.filter((m) => m === "session/send")).toHaveLength(Number(send));
        if (face === "V1")
          expect(reply.result).toMatchObject({ stopReason: send ? "end_turn" : "cancelled" });
        else if (send) expect(reply.result).toMatchObject({ messageId: "msg_1" });
        if (!send) await vi.waitFor(() => expect(stagingFiles()).toEqual([]));
      } finally {
        check?.release();
        dispose();
      }
    },
  );

  it.each(["applySandboxFlip", "ensureBackend"])(
    "does not stage a file after another bridge rebinds the input during %s",
    async (step) => {
      const alias = `cold-${step}`;
      await recordMaterializedSession(alias, ZSID, process.cwd());
      const server = new ZcodeAcpServer({ serveMode: true });
      const fake = fakeBackend();
      server.backend = fake.backend;
      const client = await connectV1(server);
      const convert = vi.spyOn(promptContent, "convertPromptContent");
      const rebind = () => recordMaterializedSession(alias, HISTORY_SID, process.cwd());
      if (step === "applySandboxFlip")
        vi.spyOn(server, "applySandboxFlip").mockImplementationOnce(rebind);
      else
        vi.spyOn(server, "ensureBackend").mockImplementationOnce(async () => {
          await rebind();
          return fake.backend;
        });
      try {
        await postFile(client, alias, 223);
        expect((await answer(client, 223)).result).toEqual({ stopReason: "cancelled" });
        expect(convert).not.toHaveBeenCalled();
        expect(fake.calls).not.toContain("session/resume");
      } finally {
        server.dispose();
      }
    },
  );

  it.each([
    ["V1", "cancel"],
    ["V2", "close"],
    ["V2", "rebind only"],
    ["V1", "shared reload"],
    ["V1", "after publication"],
    ["V1", "cancel after publication"],
    ["V1", "unchanged"],
  ] as const)(
    "keeps the original %s input bound across a serve reload (%s)",
    async (face, action) => {
      const alias = `serve-reload-${action}`;
      vi.stubEnv("ZCODE_HOME", path.join(zcodeHomeDir(), alias));
      await recordMaterializedSession(alias, ZSID, process.cwd());
      const server = new ZcodeAcpServer({ serveMode: true });
      const listener = action.endsWith("after publication") ? pauseListener(server) : undefined;
      const resume = hold();
      const fake = fakeBackend({
        listedSid: ZSID,
        model: { providerId: "custom:live", modelId: "actual" },
        onResume: () => resume.untilReleased,
      });
      server.backend = fake.backend;
      const client = face === "V1" ? await connectV1(server) : await connectV2(server);
      const peer = action === "shared reload" ? await connectV1(server) : undefined;
      try {
        await postFile(client, alias, 219);
        await vi.waitFor(() => expect(fake.calls).toContain("session/resume"));
        expect(server.resolveSid(alias)).toBeUndefined();
        expect(stagingFiles()).toHaveLength(1);
        if (peer) {
          const joined = vi.spyOn(server.resumeInFlight, "get");
          await peer.send({
            jsonrpc: "2.0",
            id: 220,
            method: "session/resume",
            params: { sessionId: ZSID, cwd: process.cwd(), mcpServers: [] },
          });
          await vi.waitFor(() => expect(joined).toHaveBeenCalledWith(ZSID));
        }
        if (listener) {
          resume.release();
          await listener.entered;
          expect(server.resolveSid(alias)).toBe(ZSID);
        }
        // Another bridge adopts a different conversation before this input registers.
        const changed = action !== "unchanged";
        if (changed) await recordMaterializedSession(alias, HISTORY_SID, process.cwd());
        if (action === "cancel" || action === "cancel after publication") {
          await cancel(server, { sessionId: alias });
          // Restoring the old record cannot undo an explicit cancellation.
          await recordMaterializedSession(alias, ZSID, process.cwd());
        }
        if (action === "close") {
          expect((await client.request("session/close", { sessionId: alias })).result).toEqual({});
          expect(server.clients.holdersOf([alias])).toHaveLength(0);
        }
        listener?.release();
        resume.release();
        const response = await answer(client, 219);
        if (peer) {
          expect((await answer(peer, 220)).error).toBeUndefined();
          expect(server.resolveSid(ZSID)).toBe(ZSID);
        }
        expect(fake.calls.filter((m) => m === "session/resume")).toHaveLength(1);
        expect(fake.calls.filter((m) => m === "session/send")).toHaveLength(changed ? 0 : 1);
        expect(server.resolveSid(alias)).toBe(changed && !listener ? undefined : ZSID);
        expect(fake.sends).toEqual(
          action === "cancel after publication" ? ["session/stop", "v4/command"] : [],
        );
        expect(isClosedSessionId(alias)).toBe(false);
        if (changed) {
          expect(response.result).toEqual(
            face === "V1" ? { stopReason: "cancelled" } : { messageId: expect.any(String) },
          );
          await vi.waitFor(() => expect(stagingFiles()).toEqual([]));
        } else expect(response.result).toMatchObject({ stopReason: "end_turn" });
      } finally {
        listener?.release();
        resume.release();
        server.dispose();
      }
    },
  );

  it.each([
    ["loading", ZSID],
    ["loading", HISTORY_SID],
    ["resume", ZSID],
    ["resume", HISTORY_SID],
  ])(
    "counts the selected view when the alias moves during %s (target %s)",
    async (phase, target) => {
      const alias = `serve-view-${phase}-${target}`;
      vi.stubEnv("ZCODE_HOME", path.join(zcodeHomeDir(), alias));
      const other = target === ZSID ? HISTORY_SID : ZSID;
      await recordMaterializedSession(alias, phase === "loading" ? other : target, process.cwd());
      const server = new ZcodeAcpServer({ serveMode: true });
      const loading = hold();
      const resume = hold();
      const fake = fakeBackend({
        listedSid: target,
        model: { providerId: "custom:live", modelId: "actual" },
        onResume: () => resume.untilReleased,
      });
      server.backend = fake.backend;
      server.registerSession(ZSID, ZSID);
      server.markBackendLoaded(ZSID);
      const client = await connectV1(server);
      const peer = await connectV2(server);
      const staging = pauseFileStaging();
      let file = "";
      try {
        await postFile(client, ZSID, 221);
        file = await staging.waitForFile();
        const handle = server.clients.v2Handles()[0]!;
        const notify = handle.notify.bind(handle);
        const entered = hold();
        vi.spyOn(handle, "notify").mockImplementationOnce(async (...args) => {
          entered.release();
          await loading.untilReleased;
          return notify(...args);
        });
        await peer.send({
          jsonrpc: "2.0",
          id: 222,
          method: "session/resume",
          params: { sessionId: alias, cwd: process.cwd(), mcpServers: [] },
        });
        await entered.untilReleased;
        expect(fake.calls).not.toContain("session/resume");
        if (phase === "loading") await recordMaterializedSession(alias, target, process.cwd());
        loading.release();
        await vi.waitFor(() => expect(fake.calls).toContain("session/resume"));
        if (phase === "resume") await recordMaterializedSession(alias, other, process.cwd());
        expect(server.resolveSid(alias)).toBeUndefined();
        await client.request("session/close", { sessionId: ZSID });
        const held = target === ZSID;
        expect(server.clients.holdersOf([alias])).toHaveLength(1);
        expect(server.isDiscoveryRetired(ZSID)).toBe(!held);
        expect(fake.sends).toEqual(held ? [] : ["session/close"]);
        resume.release();
        expect((await answer(peer, 222)).error).toBeUndefined();
        expect(server.resolveSid(alias)).toBe(target);
        staging.release();
        expect((await answer(client, 221)).result).toMatchObject({
          stopReason: held ? "end_turn" : "cancelled",
        });
        expect(fake.calls.filter((m) => m === "session/send")).toHaveLength(held ? 1 : 0);
      } finally {
        loading.release();
        resume.release();
        staging.release();
        if (file) rmSync(file, { force: true });
        server.dispose();
      }
    },
  );

  it.each([
    ["same target", "live", ZSID],
    ["forward alias", ZSID, HISTORY_SID],
    ["placeholder", ZSID, undefined],
  ] as const)(
    "matches cold input identity when the quoted id is a %s",
    async (kind, id, target) => {
      const sessionId = `staged-${kind}`;
      await recordMaterializedSession(sessionId, ZSID, process.cwd());
      const server = new ZcodeAcpServer();
      const fake = fakeBackend({ onProbe: async () => "ready" });
      server.backend = fake.backend;
      const sent = vi.spyOn(fake.backend, "send");
      const client = await connectV1(server);
      const staging = pauseFileStaging();
      let file = "";
      try {
        server.registerSession("live", ZSID);
        if (kind === "forward alias") server.registerSession(ZSID, HISTORY_SID);
        if (kind === "placeholder") server.pendingSessions.set(ZSID, { cwd: process.cwd() });
        await postFile(client, sessionId, 214);
        file = await staging.waitForFile();
        await cancel(server, { sessionId: id });
        if (target) {
          await vi.waitFor(() => expect(fake.sends).toEqual(["session/stop", "v4/command"]));
          for (const [, params] of sent.mock.calls)
            expect(params).toMatchObject({ sessionId: target });
        } else expect(fake.sends).toEqual([]);
        staging.release();
        const response = await answer(client, 214);
        const cancelled = target === ZSID;
        expect(response.result).toMatchObject({ stopReason: cancelled ? "cancelled" : "end_turn" });
        expect(fake.calls.filter((m) => m === "session/send")).toHaveLength(cancelled ? 0 : 1);
      } finally {
        staging.release();
        if (file) rmSync(file, { force: true });
        server.dispose();
      }
    },
  );

  it.each([
    "ready",
    "unloaded",
    "dispatch",
    "resume",
    "reopen",
    "fresh resume",
    "other holder",
  ] as const)("honors final close during a residency check (%s)", async (phase) => {
    const server = new ZcodeAcpServer();
    const sessionId = `expired-${phase}`;
    const gate = hold();
    let probing = false;
    let dispatching = false;
    const blockResume = phase === "resume" || phase === "fresh resume";
    const reopen = phase === "reopen" || phase === "fresh resume";
    let resumes = 0;
    const fake = fakeBackend({
      onProbe: async () => {
        if (probing) return blockResume ? "unloaded" : "ready";
        probing = true;
        if (!blockResume && phase !== "dispatch") await gate.untilReleased;
        return phase === "ready" ? "ready" : "unloaded";
      },
      onResume: async () => {
        if (++resumes === 1) await gate.untilReleased;
      },
    });
    server.backend = fake.backend;
    server.registerSession(sessionId, ZSID);
    if (phase === "dispatch") {
      const ensure = server.ensureBackend.bind(server);
      vi.spyOn(server, "ensureBackend").mockImplementation(async () => {
        if (server.resumeInFlight.has(ZSID)) {
          dispatching = true;
          await gate.untilReleased;
        }
        return ensure();
      });
    }
    const client = await connectV2(server);
    try {
      await postPrompt(client, sessionId, 208, sessionId);
      if (phase === "dispatch") await vi.waitFor(() => expect(dispatching).toBe(true));
      else
        await vi.waitFor(() =>
          expect(fake.calls).toContain(
            blockResume ? "session/resume" : "session/lifecycle/getState",
          ),
        );
      const held = phase === "other holder";
      if (held) {
        const peer = await connectV1(server);
        server.markBackendLoaded(sessionId);
        expect(
          (
            await peer.request("session/resume", {
              sessionId,
              cwd: process.cwd(),
              mcpServers: [],
            })
          ).error,
        ).toBeUndefined();
      }
      await client.request("session/close", { sessionId });
      expect(server.isDiscoveryRetired(sessionId)).toBe(!held);
      if (reopen) {
        // A later, genuine prompt can clear the retirement before the old probe returns.
        await postPrompt(client, sessionId, 209, `new-request-${phase}`);
        expect((await answer(client, 209)).result).toMatchObject({
          messageId: "msg_1",
          _meta: { zcode: { delivery: "started" } },
        });
        expect(fake.calls.filter((method) => method === "session/send")).toHaveLength(1);
        if (blockResume) expect(resumes).toBe(2);
        await vi.waitFor(() => expect(server.pendingTurns.size).toBe(0));
      }
      const cut = fake.calls.length;
      gate.release();
      const response = await answer(client, 208);
      if (held) {
        expect(response.result).toMatchObject({ messageId: "msg_1" });
        expect(fake.sends).not.toContain("session/close");
      } else {
        expect(response.error).toMatchObject({ data: { reasonCode: "cancelledBeforeSend" } });
        expect(lookupPromptKey(ZSID, sessionId)).toBeUndefined();
        expect(fake.calls.slice(cut)).not.toContain("session/resume");
        expect(fake.calls.slice(cut)).not.toContain("session/send");
        expect(fake.calls.slice(cut)).not.toContain("session/messages");
        expect(server.isBackendSessionLive(sessionId)).toBe(reopen);
        expect(server.isDiscoveryRetired(sessionId)).toBe(!reopen);
      }
    } finally {
      gate.release();
      server.dispose();
    }
  });

  it.each([
    ["V1", "ack", "V2"],
    ["V2", "ack", "none"],
    ["keyed V2", "ack", "V1"],
    ["keyed V2", "history", "V1"],
  ])(
    "continues the prompt after backend reactivation during reload (%s, %s, peer %s)",
    async (face, at, other) => {
      const server = new ZcodeAcpServer();
      const gate = hold();
      const sessionId = "reactivated";
      const fake = fakeBackend({ onResume: () => gate.untilReleased });
      server.backend = fake.backend;
      server.registerSession(sessionId, ZSID);
      const client = face === "V1" ? await connectV1(server) : await connectV2(server);
      const peer =
        other === "V1"
          ? await connectV1(server)
          : other === "V2"
            ? await connectV2(server)
            : undefined;
      const request = fake.backend.request.bind(fake.backend);
      let reactivated = false;
      vi.spyOn(fake.backend, "request").mockImplementation(async (...args) => {
        const reply = await request(...args);
        // The backend reader can see a teardown in the same chunk as the ACK,
        // or later while the shared history read is settling.
        if (args[1] === "session/resume") args[4]?.();
        if (!reactivated && args[1] === (at === "ack" ? "session/resume" : "session/messages")) {
          expect(server.loadedResumeFlights.has(ZSID)).toBe(true);
          for (const state of ["stopping", "unloaded", "starting", "ready"] as const) {
            server.applyLifecycleSnapshot({ sessionId: ZSID, state });
          }
          reactivated = true;
        }
        return reply;
      });
      try {
        const key = face === "keyed V2" ? `reactivated-${at}` : undefined;
        await postFile(client, sessionId, 241, key);
        await vi.waitFor(() => expect(fake.calls).toContain("session/resume"));
        if (peer) {
          await peer.send({
            jsonrpc: "2.0",
            method: "session/resume",
            id: 242,
            params: { sessionId, cwd: process.cwd(), mcpServers: [] },
          });
          await vi.waitFor(() => expect(server.resumeInFlight.get(ZSID)?.waiters).toBe(2));
        }
        gate.release();
        const reply = await answer(client, 241);
        expect(reactivated).toBe(true);
        expect(fake.calls.filter((m) => m === "session/send")).toHaveLength(1);
        expect(reply.result).toMatchObject(
          face === "V1" ? { stopReason: "end_turn" } : { messageId: "msg_1" },
        );
        if (key) expect(lookupPromptKey(ZSID, key)).toBe("msg_1");
        if (peer) expect((await answer(peer, 242)).error).toBeUndefined();
        expect(fake.calls.filter((m) => m === "session/resume")).toHaveLength(1);
        expect(fake.sends).toEqual([]);
        expect(server.resolveSid(sessionId)).toBe(ZSID);
      } finally {
        gate.release();
        server.dispose();
      }
    },
  );

  it("keeps a shared residency reload for the peer after prompt cancellation", async () => {
    const server = new ZcodeAcpServer();
    const gate = hold();
    const fake = fakeBackend({ onResume: () => gate.untilReleased });
    server.backend = fake.backend;
    const sessionId = "shared-resume";
    server.registerSession(sessionId, ZSID);
    const client = await connectV2(server);
    const peer = await connectV1(server);
    try {
      await postPrompt(client, sessionId, 210, "shared-reload-key");
      await vi.waitFor(() => expect(fake.calls).toContain("session/resume"));
      const joined = vi.spyOn(server.resumeInFlight, "get");
      await peer.send({
        jsonrpc: "2.0",
        method: "session/resume",
        id: 211,
        params: { sessionId, cwd: process.cwd(), mcpServers: [] },
      });
      await vi.waitFor(() => expect(joined).toHaveBeenCalledWith(ZSID));
      await cancel(server, { sessionId });
      gate.release();
      expect((await answer(client, 210)).error).toMatchObject({
        data: { reasonCode: "cancelledBeforeSend" },
      });
      expect((await answer(peer, 211)).error).toBeUndefined();
      expect(fake.calls.filter((m) => m === "session/resume")).toHaveLength(1);
      expect(fake.calls).not.toContain("session/send");
      expect(server.isBackendSessionLive(sessionId)).toBe(true);
    } finally {
      gate.release();
      server.dispose();
    }
  });

  it.each(["V2 attach", "keyed V2 attach", "listener setup"])(
    "prevents submission when the alias changes during %s",
    async (phase) => {
      const server = new ZcodeAcpServer();
      const subscribing = hold();
      const listener = phase === "listener setup" ? pauseListener(server) : undefined;
      const fake = fakeBackend({ onSubscribe: () => subscribing.untilReleased });
      server.backend = fake.backend;
      const client = await connectV2(server);
      const sessionId = "moving";
      const key = phase === "V2 attach" ? undefined : phase;
      try {
        server.registerSession(sessionId, listener ? ZSID : HISTORY_SID);
        server.markBackendLoaded(sessionId);
        if (listener) subscribing.release();
        await client.send({
          jsonrpc: "2.0",
          id: 206,
          method: "session/prompt",
          params: { sessionId, idempotencyKey: key, prompt: [{ type: "text", text: "hello" }] },
        });
        if (listener) await listener.entered;
        else await vi.waitFor(() => expect(fake.calls).toContain("v4/conversation/subscribe"));
        server.registerSession(sessionId, listener ? HISTORY_SID : ZSID);
        subscribing.release();
        listener?.release();
        const response = await answer(client, 206);
        expect(fake.calls).not.toContain("session/send");
        if (!key) expect(response.result).toEqual({ messageId: expect.any(String) });
        else {
          expect(response.error).toMatchObject(
            listener ? { data: { reasonCode: "cancelledBeforeSend" } } : { code: -32002 },
          );
          expect(lookupPromptKey(ZSID, key)).toBeUndefined();
          expect(lookupPromptKey(HISTORY_SID, key)).toBeUndefined();
        }
      } finally {
        subscribing.release();
        listener?.release();
        server.dispose();
      }
    },
  );

  it.each([
    ["V1", false],
    ["V1", true],
    ["V2", false],
    ["V2", true],
  ] as const)(
    "keeps a pending V1 prompt until the last mixed holder closes (%s first, close both=%s)",
    async (firstFace, closeBoth) => {
      const server = new ZcodeAcpServer();
      const resume = hold();
      const { fake, held, waitForMenu } = pauseInitialMenu(
        server,
        fakeBackend({ onResume: () => resume.untilReleased }),
      );
      const editor = await connectV1(server);
      const peer = await connectV2(server);
      try {
        const { sessionId } = (
          await editor.request("session/new", { cwd: process.cwd(), mcpServers: [] })
        ).result as { sessionId: string };
        await editor.send({
          jsonrpc: "2.0",
          id: 201,
          method: "session/prompt",
          params: { sessionId, prompt: [{ type: "text", text: "from editor" }] },
        });
        await waitForMenu();
        await peer.send({
          jsonrpc: "2.0",
          id: 202,
          method: "session/resume",
          params: { sessionId: ZSID, cwd: process.cwd(), mcpServers: [] },
        });
        await vi.waitFor(() => expect(fake.calls).toContain("session/resume"));
        const holders = () => server.clients.holdersOf([sessionId, ZSID]);
        expect(holders()).toHaveLength(2);
        expect(server.resolveSid(ZSID)).toBeUndefined();
        const closeV1 = () => editor.request("session/close", { sessionId });
        const closeV2 = () => peer.request("session/close", { sessionId: ZSID });
        const first = firstFace === "V1" ? closeV1 : closeV2;
        expect((await first()).result).toEqual({});
        expect(holders()).toHaveLength(1);
        expect(fake.sends).toEqual([]);
        if (closeBoth && firstFace === "V1") {
          expect((await closeV2()).result).toMatchObject({ _meta: { zcode: { retired: true } } });
        } else if (closeBoth) {
          expect((await closeV1()).result).toEqual({});
        }
        expect(server.isDiscoveryRetired(sessionId)).toBe(closeBoth);
        expect(server.resolveSid(ZSID)).toBeUndefined();
        held.release();
        const result = (await answer(editor, 201)).result;
        expect(result).toMatchObject({ stopReason: closeBoth ? "cancelled" : "end_turn" });
        expect(result).not.toHaveProperty("_meta");
        expect(fake.calls.filter((m) => m === "session/send")).toHaveLength(closeBoth ? 0 : 1);
        expect(fake.sends).toEqual(closeBoth ? ["session/close"] : []);
        resume.release();
        expect((await answer(peer, 202)).error).toBeUndefined();
        expect(holders()).toHaveLength(closeBoth ? 0 : 1);
      } finally {
        held.release();
        resume.release();
        server.dispose();
      }
    },
  );

  it.each([false, true])(
    "honors a V1 resume while a keyed V2 prompt awaits its menu (close both=%s)",
    async (closeBoth) => {
      const server = new ZcodeAcpServer();
      const { fake, held, waitForMenu } = pauseInitialMenu(server);
      const owner = await connectV2(server);
      const editor = await connectV1(server);
      const key = `mixed-key-${closeBoth}`;
      try {
        const { sessionId } = (
          await owner.request("session/new", { cwd: process.cwd(), mcpServers: [] })
        ).result as { sessionId: string };
        await postPrompt(owner, sessionId, 203, key);
        await waitForMenu();
        const opened = await editor.request("session/resume", {
          sessionId,
          cwd: process.cwd(),
          mcpServers: [],
        });
        expect(opened.error).toBeUndefined();
        expect(server.clients.holdersOf([sessionId])).toHaveLength(2);
        expect((await owner.request("session/close", { sessionId })).result).toEqual({});
        expect(server.clients.holdersOf([sessionId])).toHaveLength(1);
        if (closeBoth) {
          expect((await editor.request("session/close", { sessionId: ZSID })).result).toEqual({});
          expect(server.clients.holdersOf([sessionId])).toHaveLength(0);
        }
        held.release();
        const result = await answer(owner, 203);
        if (closeBoth) {
          expect(result.error).toMatchObject({ data: { reasonCode: "cancelledBeforeSend" } });
          expect(lookupPromptKey(ZSID, key)).toBeUndefined();
          expect(fake.calls).not.toContain("session/send");
          expect(fake.sends).toEqual(["session/close"]);
        } else {
          expect(result.result).toMatchObject({ messageId: "msg_1" });
          expect(lookupPromptKey(ZSID, key)).toBe("msg_1");
          expect(fake.calls.filter((m) => m === "session/send")).toHaveLength(1);
          expect(fake.sends).toEqual([]);
        }
      } finally {
        held.release();
        server.dispose();
      }
    },
  );

  it("cancels a lazy session/new prompt while session/create is still in flight", async () => {
    const server = new ZcodeAcpServer();
    const creating = hold();
    let createStarted = false;
    const fake = fakeBackend({
      onCreate: async () => {
        createStarted = true;
        await creating.untilReleased;
      },
    });
    server.backend = fake.backend;
    const client = await connectV2(server);
    try {
      const { sessionId } = (
        await client.request("session/new", { cwd: process.cwd(), mcpServers: [] })
      ).result as { sessionId: string };
      await client.send({
        jsonrpc: "2.0",
        id: 300,
        method: "session/prompt",
        params: { sessionId, idempotencyKey: "lazy-k", prompt: [{ type: "text", text: "hi" }] },
      });
      await vi.waitFor(() => expect(createStarted).toBe(true));
      await client.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
      creating.release();

      const res = await answer(client, 300);
      expect(res.error).toMatchObject({ data: { reasonCode: "cancelledBeforeSend" } });
      expect(fake.calls).not.toContain("session/read");
      expect(fake.calls).not.toContain("session/send");
      expect(server.sessionSummaries.get(sessionId)?.hasActivity).toBeFalsy();
      expect(lookupPromptKey(ZSID, "lazy-k")).toBeUndefined();
    } finally {
      creating.release();
      server.dispose();
    }
  });

  it.each([false, true])(
    "the last holder closes during lazy create (serveMode=%s)",
    async (serveMode) => {
      const server = new ZcodeAcpServer({ serveMode });
      const creating = hold();
      const fake = fakeBackend({ onCreate: () => creating.untilReleased });
      server.backend = fake.backend;
      const client = await connectV2(server);
      try {
        const { sessionId } = (
          await client.request("session/new", { cwd: process.cwd(), mcpServers: [] })
        ).result as { sessionId: string };
        const key = `close-create-${serveMode}`;
        await postPrompt(client, sessionId, 301, key);
        await vi.waitFor(() => expect(fake.calls).toContain("session/create"));
        expect(server.pendingSessions.has(sessionId)).toBe(true);
        expect(await retireSession(server, "unknown", { force: true })).toEqual({
          error: "unknown",
        });
        const plain = await retireSession(server, sessionId, { force: false });
        const closed = await client.request("session/close", { sessionId });
        creating.release();
        const res = await answer(client, 301);
        expect(fake.calls).not.toContain("session/send");
        expect(plain).toEqual({ error: "running" });
        expect(closed.result).toMatchObject({ _meta: { zcode: { retired: true } } });
        expect(res.error).toMatchObject({ data: { reasonCode: "cancelledBeforeSend" } });
        expect(lookupPromptKey(ZSID, key)).toBeUndefined();
        expect(server.isDiscoveryRetired(sessionId)).toBe(true);
        expect(server.sessionSummaries.get(sessionId)?.hasActivity).toBeFalsy();
      } finally {
        creating.release();
        server.dispose();
      }
    },
  );

  it.each(["cancel during create", "cancel during menu read", "close during menu read"])(
    "publishes the real model before a same-key retry after %s",
    async (action) => {
      const server = new ZcodeAcpServer();
      const creating = hold();
      const fake = fakeBackend({
        onCreate: action === "cancel during create" ? () => creating.untilReleased : undefined,
        model: { providerId: "custom:live", modelId: "actual" },
      });
      server.backend = fake.backend;
      const menu = action === "cancel during create" ? undefined : pauseInitialMenu(server, fake);
      const client = await connectV2(server);
      try {
        const { sessionId } = (
          await client.request("session/new", { cwd: process.cwd(), mcpServers: [] })
        ).result as { sessionId: string };
        const key = `retry-menu-${action}`;
        await postPrompt(client, sessionId, 302, key);
        if (menu) await menu.waitForMenu();
        else await vi.waitFor(() => expect(fake.calls).toContain("session/create"));
        if (action === "close during menu read") {
          const closed = await client.request("session/close", { sessionId });
          expect(closed.result).toMatchObject({ _meta: { zcode: { retired: true } } });
        } else {
          await client.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
          await client.request("_zcode/ping", {});
        }
        creating.release();
        menu?.held.release();
        expect((await answer(client, 302)).error).toMatchObject({
          data: { reasonCode: "cancelledBeforeSend" },
        });
        if (!menu) expect(fake.calls).not.toContain("session/read");
        expect(fake.calls).not.toContain("session/send");
        expect(lookupPromptKey(ZSID, key)).toBeUndefined();

        const request = fake.backend.request.bind(fake.backend);
        const previous = client.sessionUpdates(sessionId).length;
        let beforeSend: unknown[] = [];
        fake.backend.request = async (id, method, ...args) => {
          if (method === "session/send")
            beforeSend = client.sessionUpdates(sessionId).slice(previous);
          return request(id, method, ...args);
        };
        await postPrompt(client, sessionId, 303, key);
        expect((await answer(client, 303)).result).toMatchObject({ messageId: "msg_1" });
        if (action === "close during menu read") expect(fake.calls).toContain("session/resume");
        expect(fake.calls.filter((m) => m === "session/send")).toHaveLength(1);
        expect(lookupPromptKey(ZSID, key)).toBe("msg_1");
        expect(beforeSend).toContainEqual({
          sessionId,
          update: expect.objectContaining({
            sessionUpdate: "config_option_update",
            configOptions: expect.arrayContaining([
              expect.objectContaining({ configId: "model", currentValue: "custom:live\\actual" }),
            ]),
          }),
        });
      } finally {
        creating.release();
        menu?.held.release();
        server.dispose();
      }
    },
  );

  it.each(["cancel", "close", "close again"])(
    "V2 %s during conversation attach prevents registration",
    async (action) => {
      const server = new ZcodeAcpServer();
      const subscribing = hold();
      const fake = fakeBackend({ onSubscribe: () => subscribing.untilReleased });
      server.backend = fake.backend;
      const client = await connectV2(server);
      const sessionId = "attach";
      const key = `attach-${action}`;
      try {
        server.registerSession(sessionId, ZSID);
        server.markBackendLoaded(sessionId);
        if (action === "close again") {
          await client.request("session/close", { sessionId });
          expect(server.sessionSummaries.has(sessionId)).toBe(false);
          expect(server.resolveSid(sessionId)).toBe(ZSID);
        }
        await postPrompt(client, sessionId, 304, key);
        await vi.waitFor(() => expect(fake.calls).toContain("v4/conversation/subscribe"));
        let closed: unknown;
        if (action === "cancel") {
          await client.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
          await vi.waitFor(() => expect(fake.sends).toContain("session/stop"));
        } else {
          closed = (await client.request("session/close", { sessionId })).result;
        }
        subscribing.release();
        const res = await answer(client, 304);
        expect(fake.calls).not.toContain("session/send");
        if (action !== "cancel")
          expect(closed).toMatchObject({ _meta: { zcode: { retired: true } } });
        expect(res.error).toMatchObject({ data: { reasonCode: "cancelledBeforeSend" } });
        expect(lookupPromptKey(ZSID, key)).toBeUndefined();
        expect(server.sessionSummaries.get(sessionId)?.hasActivity).toBeFalsy();
      } finally {
        subscribing.release();
        server.dispose();
      }
    },
  );

  it.each(["before mapping", "after mapping", "while the alias is held"])(
    "closes by backend id %s during a real V2 resume",
    async (when) => {
      const server = new ZcodeAcpServer();
      const subscribe = hold();
      const resume = hold();
      const fake = fakeBackend({
        onSubscribe: () => subscribe.untilReleased,
        onResume: () => resume.untilReleased,
      });
      server.backend = fake.backend;
      const owner = await connectV2(server);
      const peer = await connectV2(server);
      const forget = vi.spyOn(server.v2, "forget");
      const key = `raw-close-${when}`;
      try {
        const { sessionId: alias } = (
          await owner.request("session/new", { cwd: process.cwd(), mcpServers: [] })
        ).result as { sessionId: string };
        await postPrompt(owner, alias, 310, `seed-${when}`);
        expect((await answer(owner, 310)).result).toMatchObject({ messageId: "msg_1" });
        await vi.waitFor(() => expect(server.pendingTurns.size).toBe(0));
        fake.calls.length = 0;
        await postPrompt(owner, alias, 311, key);
        await vi.waitFor(() => expect(fake.calls).toContain("v4/conversation/subscribe"));
        await peer.send({
          jsonrpc: "2.0",
          id: 312,
          method: "session/resume",
          params: { sessionId: ZSID, cwd: process.cwd(), mcpServers: [] },
        });
        await vi.waitFor(() => expect(fake.calls).toContain("session/resume"));
        const holders = () => server.clients.holdersOf([alias, ZSID]).length;
        expect(holders()).toBe(2);
        expect(server.resolveSid(ZSID)).toBeUndefined();
        const held = when === "while the alias is held";
        if (!held) {
          expect((await owner.request("session/close", { sessionId: alias })).result).toEqual({});
          expect(holders()).toBe(1);
        }
        if (when === "after mapping") {
          resume.release();
          expect((await answer(peer, 312)).error).toBeUndefined();
          expect(server.resolveSid(ZSID)).toBe(ZSID);
        }
        const closed = await peer.request("session/close", { sessionId: ZSID });
        expect(holders()).toBe(held ? 1 : 0);
        expect(server.pendingTurns.size).toBe(0);
        if (when !== "after mapping") expect(server.resolveSid(ZSID)).toBeUndefined();
        subscribe.release();
        const result = await answer(owner, 311);
        await vi.waitFor(() => expect(server.pendingTurns.size).toBe(0));
        const retired = server.isDiscoveryRetired(alias);
        const loaded = server.isBackendSessionLive(alias);
        resume.release();
        expect((await answer(peer, 312)).error).toBeUndefined();
        expect(holders()).toBe(held ? 1 : 0);
        if (held) {
          expect(closed.result).toEqual({});
          expect(fake.sends).not.toContain("session/close");
          expect(forget).not.toHaveBeenCalled();
          expect(result.result).toMatchObject({ messageId: "msg_2" });
          expect(lookupPromptKey(ZSID, key)).toBe("msg_2");
        } else {
          expect(fake.calls).not.toContain("session/send");
          expect(closed.result).toMatchObject({ _meta: { zcode: { retired: true } } });
          expect(result.error).toMatchObject({ data: { reasonCode: "cancelledBeforeSend" } });
          expect(lookupPromptKey(ZSID, key)).toBeUndefined();
          expect(retired).toBe(true);
          expect(loaded).toBe(false);
          expect(forget).toHaveBeenCalledWith(ZSID);
        }
      } finally {
        resume.release();
        subscribe.release();
        server.dispose();
      }
    },
  );

  it("retires all current aliases of a backend id even when its reverse index is stale", async () => {
    const server = new ZcodeAcpServer();
    const fake = fakeBackend();
    server.backend = fake.backend;
    const client = await connectV2(server);
    try {
      for (const alias of ["one", "two", "moved"]) {
        server.registerSession(alias, ZSID);
        server.markBackendLoaded(alias);
      }
      server.registerSession("moved", "other");
      expect(server.resolveAcpSid(ZSID)).toBe("moved");
      const closed = await client.request("session/close", { sessionId: ZSID });
      expect(closed.result).toMatchObject({ _meta: { zcode: { retired: true } } });
      for (const alias of ["one", "two"]) {
        expect(server.isDiscoveryRetired(alias)).toBe(true);
        expect(server.isBackendSessionLive(alias)).toBe(false);
        expect(isClosedSessionId(alias)).toBe(true);
      }
      expect(server.resolveSid(ZSID)).toBeUndefined();
      expect(server.resolveSid("moved")).toBe("other");
      expect(server.isBackendSessionLive("moved")).toBe(true);
      expect(server.isDiscoveryRetired("moved")).toBe(false);
      server.acpSidByZcodeSid.set("obsolete", "moved");
      expect(await retireSession(server, "obsolete", { force: true })).toEqual({
        error: "unknown",
      });
      await cancel(server, { sessionId: "obsolete" });
      await client.request("_zcode/ping", {});
      expect(fake.sends).toEqual(["session/close"]);
    } finally {
      server.dispose();
    }
  });

  it("uses a forward mapping even when the quoted id also names a different backend", async () => {
    const server = new ZcodeAcpServer();
    const subscribing = hold();
    const fake = fakeBackend({ onSubscribe: () => subscribing.untilReleased });
    server.backend = fake.backend;
    const client = await connectV2(server);
    const send = vi.spyOn(fake.backend, "send");
    try {
      server.registerSession("original", ZSID);
      server.markBackendLoaded("original");
      server.registerSession(ZSID, "new-target");
      await postPrompt(client, "original", 313, "forward-wins");
      await vi.waitFor(() => expect(fake.calls).toContain("v4/conversation/subscribe"));
      const closed = await client.request("session/close", { sessionId: ZSID });
      expect(closed.result).toMatchObject({ _meta: { zcode: { retired: true } } });
      expect(send).toHaveBeenCalledWith("session/close", { sessionId: "new-target" });
      expect(server.resolveSid(ZSID)).toBe("new-target");
      expect(server.isDiscoveryRetired("original")).toBe(false);
      subscribing.release();
      expect((await answer(client, 313)).result).toMatchObject({ messageId: "msg_1" });
    } finally {
      subscribing.release();
      server.dispose();
    }
  });

  it("leaves a new placeholder alone when its id also names the backend being closed", async () => {
    const server = new ZcodeAcpServer();
    const creating = hold();
    const fake = fakeBackend({ onCreate: () => creating.untilReleased });
    server.backend = fake.backend;
    const client = await connectV2(server);
    try {
      const { sessionId } = (
        await client.request("session/new", { cwd: process.cwd(), mcpServers: [] })
      ).result as { sessionId: string };
      server.registerSession("old", sessionId);
      await postPrompt(client, sessionId, 314, "unrelated-placeholder");
      await vi.waitFor(() => expect(fake.calls).toContain("session/create"));
      expect(await retireSession(server, "old", { force: true })).toMatchObject({
        aliases: ["old"],
      });
      creating.release();
      expect((await answer(client, 314)).result).toMatchObject({ messageId: "msg_1" });
    } finally {
      creating.release();
      server.dispose();
    }
  });

  it("rechecks a backend-id holder even if the last alias was rebound during stop", async () => {
    const server = new ZcodeAcpServer();
    const fake = fakeBackend();
    server.backend = fake.backend;
    const client = await connectV2(server);
    await connectV2(server);
    try {
      server.registerSession("moving", ZSID);
      server.notifyTurnActiveSince.set(ZSID, Date.now());
      const closed = client.request("session/close", { sessionId: "moving" });
      await vi.waitFor(() => expect(fake.sends).toContain("v4/command"));
      server.registerSession("moving", "other");
      server.clients.v2Handles()[1]!.attached.add(ZSID);
      server.notifyTurnActiveSince.delete(ZSID);
      expect((await closed).result).toEqual({});
      expect(fake.sends).not.toContain("session/close");
      expect(server.isDiscoveryRetired("moving")).toBe(false);
    } finally {
      server.dispose();
    }
  });

  it.each(["V1", "V2"])(
    "%s detaches only the non-owner alias of a registered prompt on the same connection",
    async (face) => {
      const server = new ZcodeAcpServer();
      const messages = hold();
      const fake = fakeBackend({
        onMessages: async () => {
          if (server.pendingTurns.size) await messages.untilReleased;
        },
      });
      server.backend = fake.backend;
      const client = face === "V1" ? await connectV1(server) : await connectV2(server);
      const owner = "prompt-owner";
      try {
        server.registerSession(owner, ZSID);
        server.markBackendLoaded(owner);
        server.registerSession(ZSID, ZSID);
        server.markBackendLoaded(ZSID);
        const view = await client.request("session/resume", {
          sessionId: ZSID,
          cwd: process.cwd(),
          mcpServers: [],
        });
        expect(view.error).toBeUndefined();
        await postPrompt(client, owner, 301, "live-owner");
        await vi.waitFor(() => expect(server.pendingTurns.size).toBe(1));
        const [turn] = server.pendingTurns.values();
        expect(turn).toMatchObject({ acpSid: owner, zcodeSid: ZSID, cancelled: false });
        expect(server.clients.holdersOf([ZSID])).toHaveLength(1);
        expect(server.clients.holdersOf([owner])).toHaveLength(1);

        const close = (sessionId: string, id: number) =>
          client.send({ jsonrpc: "2.0", id, method: "session/close", params: { sessionId } });
        await close(ZSID, 302);
        await vi.waitFor(() => expect(server.clients.holdersOf([ZSID])).toHaveLength(0));
        expect(server.clients.holdersOf([owner])).toHaveLength(1);
        expect(turn!.cancelled).toBe(false);
        expect(server.isDiscoveryRetired(owner)).toBe(false);
        expect(fake.sends).toEqual([]);
        expect((await answer(client, 302)).result).toEqual({});

        await close(owner, 303);
        await vi.waitFor(() => expect(fake.sends).toContain("session/stop"));
        messages.release();
        expect((await answer(client, 303)).error).toBeUndefined();
        expect(server.clients.holdersOf([owner])).toHaveLength(0);
        expect(turn!.cancelled).toBe(true);
        expect(server.isDiscoveryRetired(owner)).toBe(true);
        expect(fake.sends).toContain("session/close");
        expect(fake.calls).not.toContain("session/send");
        const reply = await answer(client, 301);
        if (face === "V1") expect(reply.result).toMatchObject({ stopReason: "cancelled" });
        else expect(reply.error).toMatchObject({ data: { reasonCode: "cancelledBeforeSend" } });
      } finally {
        messages.release();
        server.dispose();
      }
    },
  );

  it.each(["before", "during"])(
    "keeps a waiting prompt when a peer holds the backend id %s force-settle",
    async (when) => {
      const server = new ZcodeAcpServer();
      const messages = hold();
      const fake = fakeBackend({ onMessages: () => messages.untilReleased });
      server.backend = fake.backend;
      const client = await connectV2(server);
      await connectV2(server);
      const sessionId = "mixed";
      server.registerSession(sessionId, ZSID);
      server.markBackendLoaded(sessionId);
      const listener = pauseListener(server);
      const resume = () =>
        server.clients.beginV2Resume(server.clients.v2Handles()[1]!, ZSID, {
          matchesSession: (sid) => sid === ZSID,
          parentOf: () => undefined,
          replay: false,
        });
      try {
        await postPrompt(client, sessionId, 305, `waiting-${when}`);
        await listener.entered;
        await postPrompt(client, sessionId, 306, `registered-${when}`);
        await vi.waitFor(() => expect(fake.calls).toContain("session/messages"));
        expect(server.pendingTurns.size).toBe(1);
        let peer = when === "before" ? resume() : null;
        await client.send({
          jsonrpc: "2.0",
          id: 307,
          method: "session/close",
          params: { sessionId },
        });
        if (when === "during") {
          await vi.waitFor(() => expect(fake.sends).toContain("v4/command"));
          peer = resume();
        } else {
          await client.request("_zcode/ping", {});
        }
        expect(peer).not.toBeNull();
        messages.release();
        const registered = await answer(client, 306);
        expect((await answer(client, 307)).result).toEqual({});
        await peer!.finish();
        await vi.waitFor(() => expect(server.pendingTurns.size).toBe(0));
        listener.release();
        const waiting = await answer(client, 305);
        expect(fake.sends).not.toContain("session/close");
        expect(waiting.result).toMatchObject({ messageId: when === "before" ? "msg_2" : "msg_1" });
        if (when === "before") {
          expect(registered.result).toMatchObject({ messageId: "msg_1" });
          expect(fake.sends).not.toContain("session/stop");
        } else {
          expect(registered.error).toMatchObject({ data: { reasonCode: "cancelledBeforeSend" } });
        }
      } finally {
        messages.release();
        listener.release();
        server.dispose();
      }
    },
  );

  it.each([false, true])(
    "releases the preempt lock during notification stop (new holder=%s)",
    async (held) => {
      const server = new ZcodeAcpServer();
      const fake = fakeBackend();
      server.backend = fake.backend;
      const client = await connectV2(server);
      const sessionId = "foreign";
      const alias = "foreign-alias";
      if (held) await connectV2(server);
      const key = `waiting-foreign-${held}`;
      server.registerSession(sessionId, ZSID);
      server.registerSession(alias, ZSID);
      server.markBackendLoaded(sessionId);
      const listener = pauseListener(server);
      const locks = vi.spyOn(server.preemptLocks, "set");
      const registered = vi.spyOn(server.pendingTurns, "set");
      try {
        await postPrompt(client, sessionId, 308, key);
        await listener.entered;
        server.notifyTurnActiveSince.set(ZSID, Date.now());
        await client.send({
          jsonrpc: "2.0",
          id: 309,
          method: "session/close",
          params: { sessionId: alias },
        });
        await vi.waitFor(() => expect(fake.sends).toContain("v4/command"));
        listener.release();
        await vi.waitFor(() => expect(locks).toHaveBeenCalled());
        await withPreemptLock(server, ZSID, async () => {});
        expect(fake.sends).not.toContain("session/close");
        expect(registered).not.toHaveBeenCalled();
        if (held) server.clients.v2Handles()[1]!.attached.add(ZSID);
        server.notifyTurnActiveSince.delete(ZSID);
        const closed = await answer(client, 309);
        const res = await answer(client, 308);
        if (held) {
          expect(closed.result).toEqual({});
          expect(fake.sends).toEqual(["session/stop", "v4/command"]);
          expect(res.result).toMatchObject({ messageId: "msg_1" });
          expect(fake.calls.filter((m) => m === "session/send")).toHaveLength(1);
          expect(lookupPromptKey(ZSID, key)).toBe("msg_1");
          return;
        }
        expect(closed.result).toMatchObject({
          _meta: { zcode: { retired: true } },
        });
        expect(fake.sends).toEqual(["session/stop", "v4/command", "session/close"]);
        expect(fake.calls).not.toContain("session/send");
        expect(registered).not.toHaveBeenCalled();
        expect(res.error).toMatchObject({ data: { reasonCode: "cancelledBeforeSend" } });
        expect(lookupPromptKey(ZSID, key)).toBeUndefined();
        expect(server.isDiscoveryRetired(sessionId)).toBe(true);
      } finally {
        listener.release();
        server.dispose();
      }
    },
  );

  it.each(["alias", "backend"] as const)(
    "cross-alias cancel via %s id stops the pre-registration prompt",
    async (target) => {
      const server = new ZcodeAcpServer();
      const { fake, held, waitForMenu } = pauseInitialMenu(server);
      const client = await connectV2(server);
      try {
        const { sessionId: aliasA } = (
          await client.request("session/new", { cwd: process.cwd(), mcpServers: [] })
        ).result as { sessionId: string };
        const aliasB = "sess_alias_b";
        await client.send({
          jsonrpc: "2.0",
          id: 400,
          method: "session/prompt",
          params: {
            sessionId: aliasA,
            idempotencyKey: `x-${target}`,
            prompt: [{ type: "text", text: "hi" }],
          },
        });
        await waitForMenu();
        server.registerSession(aliasB, ZSID);

        await cancel(server, { sessionId: target === "alias" ? aliasB : ZSID });
        await vi.waitFor(() => expect(fake.sends).toContain("session/stop"));
        held.release();

        const res = await answer(client, 400);
        expect(res.error).toMatchObject({ data: { reasonCode: "cancelledBeforeSend" } });
        expect(fake.calls).not.toContain("session/send");
        expect(server.sessionSummaries.get(aliasA)?.hasActivity).toBeFalsy();
      } finally {
        held.release();
        server.dispose();
      }
    },
  );

  it("cross-alias close stops the pre-registration prompt", async () => {
    const server = new ZcodeAcpServer();
    const { fake, held, waitForMenu } = pauseInitialMenu(server);
    const client = await connectV2(server);
    try {
      const { sessionId: aliasA } = (
        await client.request("session/new", { cwd: process.cwd(), mcpServers: [] })
      ).result as { sessionId: string };
      const aliasB = "sess_alias_close_b";
      await client.send({
        jsonrpc: "2.0",
        id: 410,
        method: "session/prompt",
        params: {
          sessionId: aliasA,
          idempotencyKey: "x-close",
          prompt: [{ type: "text", text: "hi" }],
        },
      });
      await waitForMenu();
      server.registerSession(aliasB, ZSID);

      const outcome = await retireSession(server, aliasB, { force: true });
      expect("error" in outcome).toBe(false);
      await vi.waitFor(() => expect(fake.sends).toContain("session/close"));
      held.release();

      const res = await answer(client, 410);
      expect(res.error).toMatchObject({ data: { reasonCode: "cancelledBeforeSend" } });
      expect(fake.calls).not.toContain("session/send");
      expect(server.sessionSummaries.get(aliasA)?.hasActivity).toBeFalsy();
    } finally {
      held.release();
      server.dispose();
    }
  });

  it("multi-holder V2 session/close does not cancel holder 1's paused pre-registration prompt", async () => {
    const server = new ZcodeAcpServer();
    const { fake, held, waitForMenu } = pauseInitialMenu(server);
    const f = faces(server);
    const c1 = connect(f);
    const c2 = connect(f);
    await c1.request("initialize", {
      protocolVersion: 2,
      info: { name: "h1", version: "1.0.0" },
      capabilities: {},
    });
    await c2.request("initialize", {
      protocolVersion: 2,
      info: { name: "h2", version: "1.0.0" },
      capabilities: {},
    });
    try {
      const { sessionId } = (
        await c1.request("session/new", { cwd: process.cwd(), mcpServers: [] })
      ).result as { sessionId: string };
      server.clients.v2Handles()[1]!.attached.add(sessionId);

      await c1.send({
        jsonrpc: "2.0",
        id: 500,
        method: "session/prompt",
        params: { sessionId, idempotencyKey: "mh-1", prompt: [{ type: "text", text: "keep me" }] },
      });
      await waitForMenu();

      const closeRes = await c2.request("session/close", { sessionId });
      expect(closeRes.result).toEqual({});
      expect(fake.sends).not.toContain("session/close");

      held.release();
      const res = await answer(c1, 500);
      expect(res.result).toMatchObject({
        messageId: "msg_1",
        _meta: { zcode: { delivery: "started" } },
      });
      expect(fake.calls).toContain("session/send");
    } finally {
      held.release();
      server.dispose();
    }
  });

  it("retireSession with force=false returns running and preserves the paused prompt", async () => {
    const server = new ZcodeAcpServer();
    const { fake, held, waitForMenu } = pauseInitialMenu(server);
    const client = await connectV2(server);
    try {
      const { sessionId } = (
        await client.request("session/new", { cwd: process.cwd(), mcpServers: [] })
      ).result as { sessionId: string };
      await client.send({
        jsonrpc: "2.0",
        id: 600,
        method: "session/prompt",
        params: {
          sessionId,
          idempotencyKey: "rf-1",
          prompt: [{ type: "text", text: "still going" }],
        },
      });
      await waitForMenu();

      const outcome = await retireSession(server, sessionId, { force: false });
      expect(outcome).toEqual({ error: "running" });
      expect(fake.sends).not.toContain("session/close");

      held.release();
      const res = await answer(client, 600);
      expect(res.result).toMatchObject({
        messageId: "msg_1",
        _meta: { zcode: { delivery: "started" } },
      });
      expect(fake.calls).toContain("session/send");
    } finally {
      held.release();
      server.dispose();
    }
  });

  it("retireSession with force=true checks shouldRetire before cancelling a pre-registration prompt", async () => {
    const server = new ZcodeAcpServer();
    const { fake, held, waitForMenu } = pauseInitialMenu(server);
    const client = await connectV2(server);
    try {
      const { sessionId } = (
        await client.request("session/new", { cwd: process.cwd(), mcpServers: [] })
      ).result as { sessionId: string };
      await client.send({
        jsonrpc: "2.0",
        id: 610,
        method: "session/prompt",
        params: { sessionId, idempotencyKey: "sr-1", prompt: [{ type: "text", text: "held" }] },
      });
      await waitForMenu();

      const outcome = await retireSession(server, sessionId, {
        force: true,
        shouldRetire: () => false,
      });
      expect(outcome).toEqual({ error: "held" });
      expect(fake.sends).not.toContain("session/close");

      held.release();
      const res = await answer(client, 610);
      expect(res.result).toMatchObject({
        messageId: "msg_1",
        _meta: { zcode: { delivery: "started" } },
      });
      expect(fake.calls).toContain("session/send");
    } finally {
      held.release();
      server.dispose();
    }
  });

  it("cancels a prompt blocked in waitForAutoCompactIdle before send", async () => {
    const server = new ZcodeAcpServer();
    const fake = fakeBackend();
    server.backend = fake.backend;
    const client = await connectV2(server);
    try {
      const { sessionId } = (
        await client.request("session/new", { cwd: process.cwd(), mcpServers: [] })
      ).result as { sessionId: string };
      server.registerSession(sessionId, ZSID);
      server.markBackendLoaded(sessionId);
      server.autoCompactInFlight.add(ZSID);

      await client.send({
        jsonrpc: "2.0",
        id: 700,
        method: "session/prompt",
        params: {
          sessionId,
          idempotencyKey: "ac-1",
          prompt: [{ type: "text", text: "after compact" }],
        },
      });
      await vi.waitFor(() =>
        expect(
          client
            .sessionUpdates(sessionId)
            .some((u) => u.update.sessionUpdate === "agent_message_chunk"),
        ).toBe(true),
      );

      await client.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
      server.autoCompactInFlight.delete(ZSID);

      const res = await answer(client, 700);
      expect(res.error).toMatchObject({ data: { reasonCode: "cancelledBeforeSend" } });
      expect(fake.calls).not.toContain("session/send");
      expect(server.sessionSummaries.get(sessionId)?.hasActivity).toBeFalsy();
      expect(server.pendingTurns.size).toBe(0);
    } finally {
      server.autoCompactInFlight.delete(ZSID);
      server.dispose();
    }
  });

  it("cancels a prompt blocked waiting for withPreemptLock before send", async () => {
    const server = new ZcodeAcpServer();
    const fake = fakeBackend();
    server.backend = fake.backend;
    const client = await connectV2(server);
    const lockHeld = hold();
    let lockEntered = false;
    try {
      const { sessionId } = (
        await client.request("session/new", { cwd: process.cwd(), mcpServers: [] })
      ).result as { sessionId: string };
      server.registerSession(sessionId, ZSID);
      server.markBackendLoaded(sessionId);

      const blocker = withPreemptLock(server, ZSID, async () => {
        lockEntered = true;
        await lockHeld.untilReleased;
      });
      await vi.waitFor(() => expect(lockEntered).toBe(true));

      const firstLock = server.preemptLocks.get(ZSID);
      expect(firstLock).toBeDefined();

      await client.send({
        jsonrpc: "2.0",
        id: 800,
        method: "session/prompt",
        params: {
          sessionId,
          idempotencyKey: "pl-1",
          prompt: [{ type: "text", text: "queued on lock" }],
        },
      });
      await vi.waitFor(() => {
        const current = server.preemptLocks.get(ZSID);
        expect(current).toBeDefined();
        expect(current).not.toBe(firstLock);
      });

      await client.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
      await vi.waitFor(() => expect(fake.sends).toContain("session/stop"));
      lockHeld.release();
      await blocker;

      const res = await answer(client, 800);
      expect(res.error).toMatchObject({ data: { reasonCode: "cancelledBeforeSend" } });
      expect(fake.calls).not.toContain("session/send");
      expect(server.sessionSummaries.get(sessionId)?.hasActivity).toBeFalsy();
      expect(server.pendingTurns.size).toBe(0);
    } finally {
      lockHeld.release();
      server.dispose();
    }
  });

  it("cancels a prompt during applySandboxFlip without calling ensureBackend", async () => {
    const server = new ZcodeAcpServer();
    const fake = fakeBackend();
    server.backend = fake.backend;
    const acpSid = "sess_flip";
    server.registerSession(acpSid, ZSID);
    server.markBackendLoaded(acpSid);
    const flipHeld = hold();
    let flipStarted = false;
    const flipSpy = vi.spyOn(server, "applySandboxFlip").mockImplementation(async () => {
      flipStarted = true;
      await flipHeld.untilReleased;
    });
    const ensureSpy = vi.spyOn(server, "ensureBackend");
    const onCancelledBeforeSend = vi.fn();
    const cx = {
      sessionUpdate: vi.fn(async () => undefined),
      notify: vi.fn(async () => undefined),
    };
    try {
      const pending = prompt(
        server,
        { sessionId: acpSid, prompt: [{ type: "text", text: "hello during flip" }] },
        cx as never,
        "req-flip",
        undefined,
        { onCancelledBeforeSend },
      );
      await vi.waitFor(() => expect(flipStarted).toBe(true));
      expect(ensureSpy).not.toHaveBeenCalled();

      await cancel(server, { sessionId: acpSid });
      await vi.waitFor(() => expect(fake.sends).toContain("session/stop"));
      const callsAfterCancel = ensureSpy.mock.calls.length;
      flipHeld.release();

      const res = await pending;
      expect(res).toEqual({ stopReason: "cancelled" });
      expect(flipSpy).toHaveBeenCalledTimes(1);
      expect(ensureSpy).toHaveBeenCalledTimes(callsAfterCancel);
      expect(fake.calls).toEqual([]);
      expect(onCancelledBeforeSend).toHaveBeenCalledTimes(1);
      expect(server.sessionSummaries.get(acpSid)?.hasActivity).toBeFalsy();
      expect(server.pendingTurns.size).toBe(0);
    } finally {
      flipHeld.release();
      server.dispose();
    }
  });

  it("clears sandboxHandoffs and emits idle without calling onCancelledBeforeSend when a denied continuation is cancelled pre-registration", async () => {
    const server = new ZcodeAcpServer();
    const acpSid = "sess_denied_cont";
    const lockHeld = hold();
    let firstLock: Promise<void> | undefined;
    let blocker: Promise<void> | undefined;
    let sendCount = 0;
    const fake = fakeBackend({
      onSend: (content) => {
        sendCount++;
        if (sendCount === 1) {
          server.sandboxContinuations.set(acpSid, "continue after denied");
          server.sandboxHandoffs.add(ZSID);
          blocker = withPreemptLock(server, ZSID, async () => {
            await lockHeld.untilReleased;
          });
          firstLock = server.preemptLocks.get(ZSID);
          return [
            fake.ev("turn.started", "T1", {
              messageId: "msg_1",
              input: content,
              foregroundExecutionId: "fx_1",
            }),
            fake.ev("turn.completed", "T1", { resultType: "cancelled" }),
          ];
        }
        return fake.nextTurn(content);
      },
    });
    server.backend = fake.backend;
    server.registerSession(acpSid, ZSID);
    server.markBackendLoaded(acpSid);
    const onCancelledBeforeSend = vi.fn();
    const observer = await connectV2(server);
    server.clients.attach(server.clients.v2Handles()[0]!, acpSid);
    const states = () =>
      observer
        .sessionUpdates(acpSid)
        .filter(({ update }) => update.sessionUpdate === "state_update")
        .map(({ update }) => update.state);
    try {
      const pending = prompt(
        server,
        { sessionId: acpSid, prompt: [{ type: "text", text: "round 0" }] },
        server.clients.broadcast(),
        "req-denied",
        undefined,
        { onCancelledBeforeSend },
      );
      await vi.waitFor(() => {
        expect(sendCount).toBe(1);
        expect(firstLock).toBeDefined();
        const current = server.preemptLocks.get(ZSID);
        expect(current).toBeDefined();
        expect(current).not.toBe(firstLock);
        expect(states().at(-1)).toBe("running");
      });

      await cancel(server, { sessionId: acpSid });
      lockHeld.release();
      await blocker;

      const res = await pending;
      expect(res).toEqual({ stopReason: "cancelled" });
      expect(sendCount).toBe(1);
      expect(onCancelledBeforeSend).not.toHaveBeenCalled();
      expect(server.sandboxHandoffs.has(ZSID)).toBe(false);
      expect(server.sandboxContinuations.has(acpSid)).toBe(false);
      await vi.waitFor(() => expect(states().at(-1)).toBe("idle"));
      expect(server.pendingTurns.size).toBe(0);
    } finally {
      lockHeld.release();
      server.dispose();
    }
  });

  it("rejects a duplicate keyed V2 prompt joining a cancelled pre-registration prompt without storing a prompt key", async () => {
    const server = new ZcodeAcpServer();
    const { fake, held, waitForMenu } = pauseInitialMenu(server);
    const client = await connectV2(server);
    try {
      const { sessionId } = (
        await client.request("session/new", { cwd: process.cwd(), mcpServers: [] })
      ).result as { sessionId: string };
      const key = "dup-early-cancel";
      await client.send({
        jsonrpc: "2.0",
        id: 900,
        method: "session/prompt",
        params: { sessionId, idempotencyKey: key, prompt: [{ type: "text", text: "first" }] },
      });
      await waitForMenu();

      await client.send({
        jsonrpc: "2.0",
        id: 901,
        method: "session/prompt",
        params: { sessionId, idempotencyKey: key, prompt: [{ type: "text", text: "first" }] },
      });
      await client.request("_zcode/ping", {});

      await client.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
      await vi.waitFor(() => expect(fake.sends).toContain("session/stop"));
      held.release();

      const [first, duplicate] = await Promise.all([answer(client, 900), answer(client, 901)]);
      expect(first.error).toMatchObject({ data: { reasonCode: "cancelledBeforeSend" } });
      expect(duplicate.error).toMatchObject({ data: { reasonCode: "cancelledBeforeSend" } });
      expect(lookupPromptKey(ZSID, key)).toBeUndefined();
      expect(fake.calls).not.toContain("session/send");
      expect(server.sessionSummaries.get(sessionId)?.hasActivity).toBeFalsy();
      expect(server.pendingTurns.size).toBe(0);
    } finally {
      held.release();
      server.dispose();
    }
  });
});
