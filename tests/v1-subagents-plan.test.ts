/**
 * V1 per-connection `subagents` and `plan` capabilities (Zed PR #67291):
 * - `clientCapabilities.subagents`: native `subagent_update`, V1-projected
 *   child transcripts, child `session/cancel`, post-load live subagent replay,
 *   and suppression of duplicate synthetic `bg_*` subagent cards.
 * - `clientCapabilities.plan`: TodoWrite checklists as `plan_update` (items) /
 *   `plan_removed`, and ExitPlanMode markdown documents as `plan_update`
 *   (markdown, distinct planId).
 *
 * Both capabilities are strictly per-connection (never merged into
 * `server.clientCapabilities`). Non-advertising V1 clients keep legacy `plan`
 * and `bg_*` cards untouched.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ZcodeBackend } from "../src/backend/client.js";
import type { ZcodeEvent } from "../src/backend/types.js";
import { dispatchEvent } from "../src/handlers/dispatch.js";
import { handleServerRequests } from "../src/handlers/server-requests.js";
import { cancel } from "../src/handlers/session.js";
import type { ClientLike } from "../src/remote/broadcast.js";
import { ZcodeAcpServer } from "../src/server.js";
import { replayV1Subagents, resetBackgroundForTests } from "../src/v2/background.js";
import { projectChildUpdateToV1 } from "../src/v2/child-mirror.js";
import { ingestV4Frame, resetV4TrackerForTests } from "../src/v2/queue.js";

const SESSION = "sess_v1zed";
const ZSID = "zs_v1zed";
const CHILD = "sess_subagent_v1_kid";

type Update = Record<string, unknown>;
interface Received {
  sessionId: string;
  update: Update;
}

interface FakeV1 {
  cx: ClientLike & { connectionContext: object };
  received: Received[];
  updatesFor: (sid: string) => Update[];
}

function fakeBackend() {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const listeners: Array<{ handleEvent: (e: ZcodeEvent) => void }> = [];
  let seq = 0;
  const ev = (type: string, payload: Record<string, unknown> = {}): ZcodeEvent =>
    ({ sessionId: ZSID, seq: ++seq, type, payload }) as ZcodeEvent;
  const push = (events: ZcodeEvent[]): void => {
    for (const e of events) for (const l of [...listeners]) l.handleEvent(e);
  };
  const backend = {
    isDead: false,
    request: async (_id: number, method: string, params: Record<string, unknown> = {}) => {
      calls.push({ method, params });
      if (method === "v4/conversation/subscribe") {
        return { result: { ack: { subscriptionId: `sub_${params.topic}`, mode: "snapshot" } } };
      }
      return { result: {} };
    },
    send: () => undefined,
    sendReply: () => undefined,
    pollServerRequests: () => [],
    registerEventListener: (_sid: string, l: { handleEvent: (e: ZcodeEvent) => void }) => {
      listeners.push(l);
    },
    unregisterEventListener: (_sid: string, l: { handleEvent: (e: ZcodeEvent) => void }) => {
      const idx = listeners.indexOf(l);
      if (idx >= 0) listeners.splice(idx, 1);
    },
  } as unknown as ZcodeBackend;
  return { backend, calls, ev, push };
}

function registerV1(server: ZcodeAcpServer): FakeV1 {
  const received: Received[] = [];
  const cx = {
    connectionContext: {},
    notify: (method: string, params?: unknown) => {
      if (method === "session/update") {
        const p = params as { sessionId: string; update: Update };
        received.push({ sessionId: p.sessionId, update: p.update });
      }
      return Promise.resolve();
    },
    request: () => Promise.resolve({ outcome: { outcome: "selected", optionId: "allow" } }),
  };
  server.clients.add(cx);
  return {
    cx,
    received,
    updatesFor: (sid: string) => received.filter((r) => r.sessionId === sid).map((r) => r.update),
  };
}

async function initV1(
  server: ZcodeAcpServer,
  client: FakeV1,
  clientCapabilities: Record<string, unknown>,
  name = "zed",
): Promise<void> {
  const reqCtx = {
    connectionContext: client.cx.connectionContext,
    notify: client.cx.notify,
    request: client.cx.request,
  };
  await server.initialize(
    {
      protocolVersion: 1,
      clientInfo: { name, version: "1" },
      clientCapabilities,
    } as never,
    reqCtx as never,
  );
}

const settle = () => new Promise<void>((r) => setTimeout(r, 40));

beforeEach(() => {
  vi.stubEnv("ZCODE_ACP_LANG", "en");
  resetBackgroundForTests();
  resetV4TrackerForTests();
});

afterEach(() => {
  resetBackgroundForTests();
  resetV4TrackerForTests();
  vi.unstubAllEnvs();
});

describe("V1 per-connection capabilities isolation", () => {
  it("records subagents and plan per connection and never merges them process-wide", async () => {
    const server = new ZcodeAcpServer();
    const zed = registerV1(server);
    const plain = registerV1(server);

    await initV1(server, zed, { subagents: {}, plan: {} }, "zed");
    await initV1(server, plain, {}, "martty");

    expect(server.clients.advertisesSubagents(zed.cx)).toBe(true);
    expect(server.clients.advertisesPlan(zed.cx)).toBe(true);
    expect(server.clients.advertisesSubagents(plain.cx)).toBe(false);
    expect(server.clients.advertisesPlan(plain.cx)).toBe(false);
    expect((server.clientCapabilities as Record<string, unknown>).subagents).toBeUndefined();
    expect((server.clientCapabilities as Record<string, unknown>).plan).toBeUndefined();
  });
});

describe("V1 native subagents", () => {
  it("streams subagent_update + V1 child updates to subagents clients and suppresses duplicate bg_* cards", async () => {
    const fake = fakeBackend();
    const server = new ZcodeAcpServer();
    server.backend = fake.backend;
    server.registerSession(SESSION, ZSID);
    server.markBackendLoaded(SESSION);

    const zed = registerV1(server);
    const plain = registerV1(server);
    await initV1(server, zed, { subagents: {} }, "zed");
    await initV1(server, plain, {}, "martty");
    await server.ensureBackgroundListener(ZSID);

    // Subagent launches.
    fake.push([
      fake.ev("session.updated", {
        taskId: "agent_v1",
        toolCallId: "call_a",
        taskKind: "subagent",
        status: "running",
        description: "inspect schema",
        childSessionId: CHILD,
      }),
    ]);
    await settle();

    // Zed receives native subagent_update and NO synthetic bg_* tool_call card.
    expect(
      zed.updatesFor(SESSION).find((u) => u.sessionUpdate === "subagent_update"),
    ).toMatchObject({
      sessionId: CHILD,
      title: "inspect schema",
      capabilities: { cancel: {} },
      state: { state: "running" },
    });
    expect(zed.updatesFor(SESSION).filter((u) => u.sessionUpdate === "tool_call")).toHaveLength(0);

    // Plain V1 client keeps the synthetic bg_* card and receives NO subagent_update.
    expect(
      plain.updatesFor(SESSION).filter((u) => u.sessionUpdate === "subagent_update"),
    ).toHaveLength(0);
    expect(plain.updatesFor(SESSION).find((u) => u.sessionUpdate === "tool_call")).toMatchObject({
      status: "in_progress",
    });

    // Child transcript snapshot + live deltas arrive on child's v4 topic.
    const topic = `conversation/${CHILD}`;
    ingestV4Frame({
      frame: {
        topic,
        payload: {
          kind: "snapshot",
          snapshot: {
            sessionId: CHILD,
            logEpoch: "e",
            revision: 1,
            control: { phase: "running" },
            rows: {
              window: [
                { rowId: 1, kind: "userInput", entityId: "u1", text: "audit v1" },
                {
                  rowId: 2,
                  kind: "toolCall",
                  entityId: "t1",
                  toolCallId: "tc_1",
                  toolName: "Read",
                  status: "running",
                },
                { rowId: 3, kind: "assistantText", entityId: "a1", text: "checking..." },
              ],
            },
          },
        },
      },
    });
    ingestV4Frame({
      frame: {
        topic,
        payload: {
          kind: "deltas",
          deltas: [
            {
              op: "row.upserted",
              row: {
                rowId: 2,
                kind: "toolCall",
                entityId: "t1",
                toolCallId: "tc_1",
                toolName: "Read",
                status: "success",
                output: "ok",
                endedAt: 100,
              },
            },
          ],
        },
      },
    });
    await settle();

    // Zed receives valid V1 updates on CHILD (chunks + tool_call then tool_call_update; no state_update).
    const childUpdates = zed.updatesFor(CHILD);
    expect(childUpdates.map((u) => u.sessionUpdate)).toEqual([
      "user_message_chunk",
      "tool_call",
      "agent_message_chunk",
      "tool_call_update",
    ]);
    expect(childUpdates[1]).toMatchObject({
      sessionUpdate: "tool_call",
      toolCallId: "tc_1",
      name: "Read",
      title: "Read",
    });
    expect(plain.updatesFor(CHILD)).toHaveLength(0);

    // Late-joining V1 subagents client replays live subagent + V1-projected child rows.
    const zed2 = registerV1(server);
    await initV1(server, zed2, { subagents: {} }, "zed");
    await replayV1Subagents(server, SESSION, zed2.cx);
    expect(
      zed2.updatesFor(SESSION).find((u) => u.sessionUpdate === "subagent_update"),
    ).toMatchObject({
      sessionId: CHILD,
      capabilities: { cancel: {} },
      state: { state: "running" },
    });
    expect(zed2.updatesFor(CHILD).map((u) => u.sessionUpdate)).toEqual([
      "user_message_chunk",
      "tool_call",
      "agent_message_chunk",
    ]);

    // V1 child session/cancel routes to session/cancelBackgroundTask and emits
    // terminal subagent_update with capabilities: null.
    await cancel(server, { sessionId: CHILD });
    await settle();
    expect(
      fake.calls.find((c) => c.method === "session/cancelBackgroundTask")?.params,
    ).toMatchObject({
      sessionId: ZSID,
      taskId: "agent_v1",
    });
    expect(
      zed
        .updatesFor(SESSION)
        .filter((u) => u.sessionUpdate === "subagent_update")
        .at(-1),
    ).toMatchObject({
      sessionId: CHILD,
      capabilities: null,
      state: { state: "idle", stopReason: "cancelled" },
    });
  });

  it("projects empty entity-first V2 messages and state_update to null for V1", () => {
    const seen = new Set<string>();
    expect(
      projectChildUpdateToV1(
        { sessionUpdate: "agent_message", messageId: "m1", content: [] },
        seen,
      ),
    ).toBeNull();
    expect(
      projectChildUpdateToV1({ sessionUpdate: "state_update", state: "running" }, seen),
    ).toBeNull();
  });
});

describe("V1 plan operations", () => {
  it("projects TodoWrite checklists to plan_update/plan_removed only for plan-advertising V1 clients", async () => {
    const server = new ZcodeAcpServer();
    server.registerSession(SESSION, ZSID);
    const zed = registerV1(server);
    const plain = registerV1(server);
    await initV1(server, zed, { plan: {} }, "zed");
    await initV1(server, plain, {}, "martty");

    const entries = [
      { content: "Write tests", status: "in_progress" as const, priority: "high" as const },
    ];
    await dispatchEvent(
      server,
      server.clients.broadcast(),
      SESSION,
      { kind: "PlanUpdate", entries },
      "c1",
    );
    expect(zed.updatesFor(SESSION).at(-1)).toEqual({
      sessionUpdate: "plan_update",
      plan: { type: "items", planId: "plan", entries },
    });
    expect(plain.updatesFor(SESSION).at(-1)).toEqual({
      sessionUpdate: "plan",
      entries,
    });

    await dispatchEvent(
      server,
      server.clients.broadcast(),
      SESSION,
      { kind: "PlanUpdate", entries: [] },
      "c2",
    );
    expect(zed.updatesFor(SESSION).at(-1)).toEqual({
      sessionUpdate: "plan_removed",
      planId: "plan",
    });
    expect(plain.updatesFor(SESSION).at(-1)).toEqual({
      sessionUpdate: "plan",
      entries: [],
    });
  });

  it("emits ExitPlanMode markdown as plan_update (type markdown) only for plan-advertising V1 clients", async () => {
    const fake = fakeBackend();
    let polled = false;
    (fake.backend as unknown as { pollServerRequests: () => unknown[] }).pollServerRequests =
      () => {
        if (polled) return [];
        polled = true;
        return [
          {
            id: 1,
            method: "interaction/requestUserInput",
            params: {
              sessionId: ZSID,
              toolName: "ExitPlanMode",
              toolCallId: "tc_plan",
              schema: { interaction: "plan_approval" },
              input: {
                plan: "# Implementation Plan\n\n1. Step one",
                planFilePath: "/tmp/plan.md",
              },
            },
          },
        ];
      };
    const server = new ZcodeAcpServer();
    server.backend = fake.backend;
    server.registerSession(SESSION, ZSID);

    const zed = registerV1(server);
    const plain = registerV1(server);
    await initV1(server, zed, { plan: {} }, "zed");
    await initV1(server, plain, {}, "martty");

    await handleServerRequests(server, fake.backend, server.clients.broadcast(), SESSION);

    const zedPlan = zed.updatesFor(SESSION).find((u) => u.sessionUpdate === "plan_update");
    expect(zedPlan).toEqual({
      sessionUpdate: "plan_update",
      plan: {
        type: "markdown",
        planId: "plan-mode",
        content: "# Implementation Plan\n\n1. Step one",
        path: "/tmp/plan.md",
      },
    });
    expect(
      plain.updatesFor(SESSION).find((u) => u.sessionUpdate === "plan_update"),
    ).toBeUndefined();
  });
});
