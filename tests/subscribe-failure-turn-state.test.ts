/**
 * Regression (0019-B): runOneTurn's subscribe-failure catch broadcast a bare
 * running:false turnState — a fake END transition — when a second turn for
 * the session had already registered and preempted this one during its
 * pre-subscribe fetchMessagesForReplay: the editor's spinner died while the
 * preempting turn was still running. The catch must apply the same stillBusy
 * rule as the turn's finally.
 *
 * Harness: prompt-level fake backend modeled on held-prompt-turn.test.ts;
 * session/subscribe fails outright (a non-transient error → the outer catch).
 */

import type * as acp from "@agentclientprotocol/sdk/unstable";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ZcodeBackend } from "../src/backend/client.js";
import { prompt } from "../src/handlers/session.js";
import { ZcodeAcpServer } from "../src/server.js";

beforeEach(() => {
  vi.stubEnv("ZCODE_ACP_LANG", "en");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function fakeBackend(): ZcodeBackend {
  return {
    isDead: false,
    request: async (_id: number, method: string) => {
      switch (method) {
        case "workspace/updateProviderRegistry":
        case "session/resume":
          return { result: {} };
        case "session/read":
          return { result: { projection: { status: "idle", contextUsed: 0 }, settings: {} } };
        case "session/messages":
          return { result: { messages: [] } };
        case "session/subagents":
          return { error: { code: -32601, message: "Method not found" } };
        case "session/subscribe":
          return { error: { code: -32000, message: "subscriber pipe broken" } };
        default:
          return { error: { message: `unhandled ${method}` } };
      }
    },
    send: () => undefined,
    pollServerRequests: () => [],
    registerEventListener: () => undefined,
    unregisterEventListener: () => undefined,
  } as unknown as ZcodeBackend;
}

function setup(backend: ZcodeBackend): ZcodeAcpServer {
  const server = new ZcodeAcpServer();
  server.backend = backend;
  server.registerSession("sess_t1", "zs_t1");
  server.markBackendLoaded("sess_t1");
  return server;
}

function promptParams(): acp.PromptRequest {
  return { sessionId: "sess_t1", prompt: [{ type: "text", text: "go" }] } as acp.PromptRequest;
}

function recordingCx(): acp.AgentContext {
  return {
    notify: async () => undefined,
    request: async () => ({}),
  } as unknown as acp.AgentContext;
}

describe("runOneTurn subscribe failure: the END transition respects a live successor", () => {
  it("does not broadcast running:false while a second pendingTurn holds the session", async () => {
    const server = setup(fakeBackend());
    const updates: unknown[][] = [];
    vi.spyOn(server.clients, "broadcast").mockReturnValue({
      notify: async (...args: unknown[]) => {
        updates.push(args);
      },
    } as never);
    // T2 registered while T1 was still inside its pre-subscribe
    // fetchMessagesForReplay (and preempted it). Its entry stays in
    // pendingTurns; T1's own registration below preempts it in turn — the
    // recorded notifications are what T1's failure path emits.
    server.pendingTurns.set("req-t2", { zcodeSid: "zs_t1", cancelled: false });

    await expect(prompt(server, promptParams(), recordingCx(), 1)).rejects.toThrow(
      /subscriber pipe broken/,
    );

    const turnStates = updates.filter((args) => JSON.stringify(args).includes("turnState"));
    // The prompt's own running:true raise (and, after the fix, the catch's
    // stillBusy END transition) reached the broadcast.
    expect(turnStates.length).toBeGreaterThanOrEqual(1);
    // A bare running:false here cleared the editor's running indicator over
    // the live successor turn.
    expect(
      turnStates.filter((args) => JSON.stringify(args).includes('"running":false')),
    ).toHaveLength(0);
  }, 10_000);
});
