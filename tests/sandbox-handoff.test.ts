/**
 * A DECLINED sandbox ask hands off to a continuation on the SAME backend.
 * From the client's side that is one uninterrupted turn: no "backend
 * restarted" status line, no cancelled/idle snapshot between the frozen round
 * and the continuation round. An allowed ask still restarts and still says so
 * (the hand-off mark is the declined path's alone).
 *
 * Harness: the real prompt pipeline over a fake backend, driven by a V2
 * client that auto-answers the sandbox permission ask (pattern of
 * v2-prompt.test.ts).
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type * as acp from "@agentclientprotocol/sdk/unstable";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ZcodeBackend } from "../src/backend/client.js";
import { resolveReal } from "../src/backend/sandbox.js";
import type { ZcodeEvent } from "../src/backend/types.js";
import { handleSandboxDenial, SandboxRestartBatcher } from "../src/handlers/sandbox-allow.js";
import { messages } from "../src/i18n.js";
import { ZcodeAcpServer, type PendingTurn } from "../src/server.js";
import { resetV4TrackerForTests } from "../src/v2/queue.js";
import { connectV2 } from "./v2-helpers.js";

const SESSION = "sess_sb";
const ZSID = "zs_sb";

// ---------------------------------------------------------------------------
// Prompt level (V2 face)
// ---------------------------------------------------------------------------

type EvFactory = (
  type: string,
  turnId: string | undefined,
  payload?: Record<string, unknown>,
) => ZcodeEvent;

function fakeBackend(onSend: (round: number) => ZcodeEvent[]): {
  backend: ZcodeBackend;
  sends: string[];
  sent: string[];
} {
  const sends: string[] = [];
  const sent: string[] = [];
  const listeners: Array<{ handleEvent: (e: ZcodeEvent) => void }> = [];
  const push = (events: ZcodeEvent[]): void => {
    for (const e of events) for (const l of [...listeners]) l.handleEvent(e);
  };
  const backend = {
    isDead: false,
    request: async (_id: number, method: string, params: Record<string, unknown> = {}) => {
      switch (method) {
        case "workspace/updateProviderRegistry":
        case "session/resume":
          return { result: {} };
        case "session/subscribe":
          return { result: { eventSeq: 0 } };
        case "session/read":
          return { result: { projection: { status: "idle", contextUsed: 0 }, settings: {} } };
        case "session/messages":
          return { result: { messages: [] } };
        case "session/subagents":
          return { error: { code: -32601, message: "Method not found" } };
        case "session/compact":
          return { result: { compact: { state: "accepted" } } };
        case "session/goal":
          return { error: { message: "backend reader exited" } };
        case "session/send": {
          const content = String(params.content ?? "");
          sends.push(content);
          push(onSend(sends.length));
          return { result: { accepted: true } };
        }
        case "v4/conversation/subscribe":
          return { result: { ack: { subscriptionId: "sub_1", mode: "snapshot" } } };
        case "v4/command":
          return {
            result: { commandId: params.commandId, status: "failed", reasonCode: "unhandled" },
          };
        default:
          return { error: { message: `unhandled ${method}` } };
      }
    },
    send: (method: string) => {
      sent.push(method);
    },
    pollServerRequests: () => [],
    registerEventListener: (_sid: string, l: { handleEvent: (e: ZcodeEvent) => void }) => {
      listeners.push(l);
    },
    unregisterEventListener: (_sid: string, l: { handleEvent: (e: ZcodeEvent) => void }) => {
      const idx = listeners.indexOf(l);
      if (idx >= 0) listeners.splice(idx, 1);
    },
  } as unknown as ZcodeBackend;
  return { backend, sends, sent };
}

let scratch: string;

beforeEach(() => {
  // Asserted notices are English.
  vi.stubEnv("ZCODE_ACP_LANG", "en");
  scratch = realpathSync(mkdtempSync(path.join(os.tmpdir(), "sb-handoff-")));
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetV4TrackerForTests();
  rmSync(scratch, { recursive: true, force: true });
});

describe("a declined sandbox ask (prompt level, V2 face)", () => {
  it("reject_once: the continuation reads as the same turn — no restart line, nothing idle in between", async () => {
    const wsRoot = path.join(scratch, "ws");
    mkdirSync(wsRoot);
    const deniedFile = path.join(scratch, "outside", "f.txt");
    const target = resolveReal(deniedFile);
    const diagnosticPath = "../outside/f.txt";
    // Assembled from parts so the fixture never carries the scanned phrase.
    const denial = `mkdir: ${diagnosticPath}: ${["Operation", "not", "permitted"].join(" ")}`;
    let seq = 0;
    const ev: EvFactory = (type, turnId, payload = {}) =>
      ({
        sessionId: ZSID,
        seq: ++seq,
        type,
        ...(turnId !== undefined ? { turnId } : {}),
        payload,
      }) as ZcodeEvent;
    const fake = fakeBackend((round) => {
      if (round === 1) {
        // The write outside the whitelist fails inside the sandbox.
        return [
          ev("turn.started", "T1", { messageId: "msg_1", foregroundExecutionId: "fx_1" }),
          ev("tool.updated", "T1", {
            kind: "scheduled",
            toolCallId: "c1",
            toolName: "Bash",
            input: { command: "mkdir" },
          }),
          ev("tool.updated", "T1", {
            kind: "result",
            toolCallId: "c1",
            toolName: "Bash",
            result: denial,
          }),
        ];
      }
      return [
        ev("turn.started", "T2", { messageId: "msg_2" }),
        ev("model.streaming", "T2", {
          kind: "text_delta",
          delta: "resumed reply",
          assistantMessageId: "m_a",
        }),
        ev("turn.completed", "T2", {
          resultType: "success",
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        }),
      ];
    });

    const server = new ZcodeAcpServer();
    server.backend = fake.backend;
    // The flow's process-level gate: only a sandboxed backend can print EPERM.
    server.backendSandboxed = true;
    server.registerSession(SESSION, ZSID);
    server.markBackendLoaded(SESSION);
    server.sessionCwds.set(SESSION, wsRoot);
    const client = await connectV2(server);
    server.clients.v2Handles()[0]!.attached.add(SESSION);
    client.autoAnswer = (method) =>
      method === "session/request_permission"
        ? { outcome: { outcome: "selected", optionId: "sandbox_reject_once" } }
        : {};

    await client.request("session/prompt", {
      sessionId: SESSION,
      prompt: [{ type: "text", text: "write outside the whitelist" }],
    });
    await vi.waitFor(() => {
      const states = client
        .sessionUpdates(SESSION)
        .filter((p) => p.update.sessionUpdate === "state_update");
      expect(states.length).toBeGreaterThan(0);
      expect(states.at(-1)?.update.state).toBe("idle");
    });

    const updates = client.sessionUpdates(SESSION).map((p) => p.update);
    const textOf = (update: Record<string, unknown>): string =>
      (update.content as { text?: string } | undefined)?.text ?? "";
    const isText = (update: Record<string, unknown>, text: string): boolean =>
      update.sessionUpdate === "agent_message_chunk" && textOf(update) === text;

    // The model was told about the rejection and carried on, on the same backend.
    expect(fake.sends).toHaveLength(2);
    expect(fake.sends[1]).toBe(messages().sandboxRejectContinuation(target));
    // The freeze's stop pair is the only stop: nothing was restarted.
    expect(fake.sent).toEqual(["session/stop", "v4/command"]);
    expect(server.backend).toBe(fake.backend);
    expect(updates.some((u) => isText(u, "resumed reply"))).toBe(true);
    expect(updates.some((u) => isText(u, messages().sandboxRejectOnceHint(target)))).toBe(true);

    // Nothing went idle between the frozen round and its continuation — the
    // turn ends once, with the continuation's own outcome.
    const resumedAt = updates.findIndex((u) => isText(u, "resumed reply"));
    expect(resumedAt).toBeGreaterThan(0);
    const before = updates.slice(0, resumedAt);
    expect(before.some((u) => u.sessionUpdate === "state_update" && u.state === "idle")).toBe(
      false,
    );
    expect(
      before.some((u) => u.sessionUpdate === "state_update" && u.stopReason === "cancelled"),
    ).toBe(false);
    expect(updates.filter((u) => u.sessionUpdate === "state_update").at(-1)).toMatchObject({
      state: "idle",
      stopReason: "end_turn",
    });
    expect(updates.filter((u) => u.sessionUpdate === "token_usage").at(-1)).toMatchObject({
      usage: { outputTokens: 5 },
    });

    // No "backend restarted" line either: that claim is only true after an allow.
    expect(updates.some((u) => isText(u, messages().sandboxResumedStatus))).toBe(false);
    expect(server.sandboxHandoffs.size).toBe(0);
  }, 10_000);
});

// ---------------------------------------------------------------------------
// Where the mark is set
// ---------------------------------------------------------------------------

describe("handleSandboxDenial: the hand-off mark belongs to the declined path alone", () => {
  let wsRoot: string;

  function stubs(decisionOptionId: string): {
    server: ZcodeAcpServer;
    cx: acp.AgentContext;
    freeze: ReturnType<typeof vi.fn>;
  } {
    const batchFlush = vi.fn();
    const server = {
      backendSandboxed: true,
      ensureBackend: () => ({ close: async () => undefined }),
      sessionCwds: new Map<string, string>(),
      sandboxRoots() {
        return new Set(this.sessionCwds.values());
      },
      // One "connected" client so a failed ask rejects (null) instead of
      // holding for reconnect; no sid mapping and no goal loops — attended.
      clients: { size: 1 },
      resolveSid: () => undefined,
      goalLoops: new Map(),
      cancelAllPendingTurns: vi.fn(),
      sandboxOnceAllows: new Set<string>(),
      sandboxAskedPaths: new Map<string, Map<string, number>>(),
      sandboxContinuations: new Map<string, string>(),
      sandboxHandoffs: new Set<string>(),
      sandboxRestartBatcher: new SandboxRestartBatcher(batchFlush),
    } as unknown as ZcodeAcpServer;
    const request = vi.fn().mockResolvedValue({ outcome: { optionId: decisionOptionId } });
    const cx = {
      request,
      notify: vi.fn().mockResolvedValue(undefined),
    } as unknown as acp.AgentContext;
    return { server, cx, freeze: vi.fn().mockResolvedValue(undefined) };
  }

  beforeEach(() => {
    wsRoot = realpathSync(mkdtempSync(path.join(os.tmpdir(), "sb-handoff-ws-")));
    // The restart-batching window runs on a timer; drive it deterministically.
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    rmSync(wsRoot, { recursive: true, force: true });
  });

  const denialPath = (): string => path.join(wsRoot, "..", "outside", "f.txt");

  it("a rejection settles the frozen round into a marked same-backend continuation", async () => {
    const { server, cx, freeze } = stubs("sandbox_reject_once");
    server.sessionCwds.set("acp_a", wsRoot);
    const turn: PendingTurn = { zcodeSid: "sess_z", cancelled: false };

    await handleSandboxDenial(
      server,
      cx,
      "acp_a",
      { path: denialPath(), isMkdir: false },
      "tc_reject",
      turn,
      freeze,
    );

    expect(freeze).toHaveBeenCalledTimes(1);
    expect(turn.cancelled).toBe(true);
    expect(server.sandboxContinuations.has("acp_a")).toBe(true);
    expect(server.sandboxHandoffs.has("sess_z")).toBe(true);
  });

  it("an allow arms the batched restart and marks nothing — that path really restarts", async () => {
    const { server, cx, freeze } = stubs("sandbox_allow_once");
    server.sessionCwds.set("acp_a", wsRoot);
    const turn: PendingTurn = { zcodeSid: "sess_z", cancelled: false };

    await handleSandboxDenial(
      server,
      cx,
      "acp_a",
      { path: denialPath(), isMkdir: false },
      "tc_allow",
      turn,
      freeze,
    );

    expect(turn.cancelled).toBe(false);
    expect(server.sandboxContinuations.size).toBe(0);
    expect(server.sandboxHandoffs.size).toBe(0);
    expect(server.sandboxRestartBatcher.pendingFor("acp_a")).toBe(true);
  });

  it("a goal-loop round is re-dispatched by its driver, never handed off", async () => {
    const { server, cx } = stubs("sandbox_reject_once");
    server.sessionCwds.set("acp_a", wsRoot);
    const turn: PendingTurn = { zcodeSid: "sess_z", cancelled: false, goalLoop: true };

    await handleSandboxDenial(
      server,
      cx,
      "acp_a",
      { path: denialPath(), isMkdir: false },
      "tc_goal",
      turn,
    );

    expect(turn.sandboxRestart).toBe(true);
    expect(server.sandboxContinuations.size).toBe(0);
    expect(server.sandboxHandoffs.size).toBe(0);
  });
});

describe("V2 state store: a same-backend hand-off reads busy between the two rounds", () => {
  it("derives running from the mark alone and idle once it is gone", () => {
    const server = new ZcodeAcpServer();
    server.registerSession(SESSION, ZSID);

    expect(server.v2.phaseOf(server, SESSION)).toBe("idle");
    server.sandboxHandoffs.add(ZSID);
    expect(server.v2.busy(server, SESSION)).toBe(true);
    expect(server.v2.phaseOf(server, SESSION)).toBe("running");
    server.sandboxHandoffs.delete(ZSID);
    expect(server.v2.phaseOf(server, SESSION)).toBe("idle");
  });
});
