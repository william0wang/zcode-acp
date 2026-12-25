/**
 * Send busy semantics (ZCode >= 4.0): a session/send lands only when the
 * backend's prompt lock is free — sendPrompt's activeAbortController guard
 * spans the ENTIRE turn, so a mid-turn send is rejected with -32010 "A prompt
 * is already running for this session", never accepted as steer. The send
 * loop's busy-retry is therefore the single readiness authority: after a
 * recent cancel the prompt sends FIRST (no pre-send poll), a busy wait emits
 * exactly ONE queued note, and a busy-retried accept — or a first attempt
 * behind a recent cancel — re-baselines the differ (otherwise the completion
 * diff replays the abandoned turn's residue).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as acp from "@agentclientprotocol/sdk/unstable";

import type { ZcodeBackend } from "../src/backend/client.js";
import type { ZcodeEvent } from "../src/backend/types.js";
import { prompt } from "../src/handlers/session.js";
import { ZcodeAcpServer } from "../src/server.js";

// The queued-note assertions check the Chinese message table.
beforeEach(() => {
  vi.stubEnv("ZCODE_ACP_LANG", "zh");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

interface FakeOptions {
  busySends?: number;
}

/** Recording fake backend: every RPC method name lands in `calls`, in order. */
function fakeBackend(opts: FakeOptions = {}): {
  backend: ZcodeBackend;
  calls: string[];
  notify: Array<{ method: string; params: unknown }>;
} {
  const calls: string[] = [];
  const notify: Array<{ method: string; params: unknown }> = [];
  const listeners: Array<{ handleEvent: (e: ZcodeEvent) => void }> = [];
  let sends = 0;
  const backend = {
    isDead: false,
    request: async (_id: number, method: string) => {
      calls.push(method);
      switch (method) {
        case "session/resume":
        case "session/subscribe":
          return { result: {} };
        case "session/read":
          return { result: { projection: { status: "idle", contextUsed: 0 }, settings: {} } };
        case "session/messages":
          return { result: { messages: [] } };
        case "session/send": {
          sends += 1;
          if (sends <= (opts.busySends ?? 0)) {
            return {
              error: { code: -32010, message: "A prompt is already running for this session" },
            };
          }
          const events: ZcodeEvent[] = [
            { sessionId: "zs_fp", seq: 1, type: "turn.started", payload: {} },
            {
              sessionId: "zs_fp",
              seq: 2,
              type: "turn.completed",
              payload: { resultType: "success" },
            },
          ];
          for (const e of events) for (const l of listeners) l.handleEvent(e);
          return { result: { accepted: true } };
        }
        default:
          return { error: { message: `unhandled ${method}` } };
      }
    },
    send: (method: string, params: unknown) => {
      notify.push({ method, params });
    },
    pollServerRequests: () => [],
    registerEventListener: (_sid: string, l: { handleEvent: (e: ZcodeEvent) => void }) => {
      listeners.push(l);
    },
    unregisterEventListener: () => {},
  } as unknown as ZcodeBackend;
  return { backend, calls, notify };
}

function setup(backend: ZcodeBackend, opts: { recentCancel?: boolean } = {}) {
  const server = new ZcodeAcpServer();
  server.backend = backend;
  server.registerSession("sess_fp", "zs_fp");
  server.markBackendLoaded("sess_fp");
  if (opts.recentCancel) server.lastCancelledAt.set("zs_fp", Date.now());
  return server;
}

function promptParams(text: string): acp.PromptRequest {
  return { sessionId: "sess_fp", prompt: [{ type: "text", text }] } as acp.PromptRequest;
}

function recordingCx(): { cx: acp.AgentContext; updates: unknown[][] } {
  const updates: unknown[][] = [];
  return {
    updates,
    cx: {
      notify: async (...args: unknown[]) => {
        updates.push(args);
      },
      request: async () => ({}),
    } as unknown as acp.AgentContext,
  };
}

describe("send busy semantics (whole-turn lock)", () => {
  it("recent cancel sends FIRST — no pre-send drain probe", async () => {
    const f = fakeBackend();
    const server = setup(f.backend, { recentCancel: true });

    const result = await prompt(server, promptParams("next"), recordingCx().cx, 1);

    expect(result).toEqual({ stopReason: "end_turn" });
    const sendAt = f.calls.indexOf("session/send");
    expect(sendAt).toBeGreaterThanOrEqual(0);
    // Nothing probed the projection before the send went out.
    expect(f.calls.slice(0, sendAt)).not.toContain("session/read");
  });

  it("busy waits emit exactly ONE queued note", async () => {
    const f = fakeBackend({ busySends: 2 });
    const server = setup(f.backend, { recentCancel: true });
    const { cx, updates } = recordingCx();

    const result = await prompt(server, promptParams("next"), cx, 1);

    expect(result).toEqual({ stopReason: "end_turn" });
    const notes = updates.filter((args) => JSON.stringify(args).includes("等待结束后发送"));
    expect(notes).toHaveLength(1);
  });

  it("a first-attempt send behind a recent cancel re-baselines the differ too", async () => {
    // A turn the v4 face started holds no legacy prompt lock, so the send
    // behind its stop is accepted at once while its finalisation still lands.
    const messageReadsAfterSend = async (recentCancel: boolean) => {
      const f = fakeBackend();
      const server = setup(f.backend, { recentCancel });
      await prompt(server, promptParams("next"), recordingCx().cx, 1);
      return f.calls
        .slice(f.calls.indexOf("session/send") + 1)
        .filter((m) => m === "session/messages").length;
    };

    expect((await messageReadsAfterSend(true)) - (await messageReadsAfterSend(false))).toBe(1);
  });

  it("a busy-retried send re-baselines the differ after accept", async () => {
    const f = fakeBackend({ busySends: 1 });
    const server = setup(f.backend, { recentCancel: true });

    const result = await prompt(server, promptParams("next"), recordingCx().cx, 1);

    expect(result).toEqual({ stopReason: "end_turn" });
    // Pre-send baseline + post-accept re-baseline after the busy retry.
    expect(f.calls.filter((m) => m === "session/messages").length).toBeGreaterThanOrEqual(2);
  });
});
