/**
 * `_zcode/pendingBackgroundWork` extension tests (t3code idle-teardown
 * handoff, 2026-11-30).
 *
 * The handler answers from the session's BackgroundTaskListener tracked state
 * — the same authority the held loop and the serve bridge's idle exit read.
 * The contract under test:
 *
 *   - during the hold window (outstanding subagent work) it returns the
 *     outstanding count, card ids and per-task details;
 *   - once work drains (terminal states) it answers the empty result;
 *   - an UNKNOWN session answers empty WITHOUT materializing it (the query
 *     must never spawn a backend — ensureRealSession is deliberately not
 *     involved);
 *   - the heartbeat's inline `_meta.zcode.pendingBackgroundWork` count has
 *     exactly one shape (`pendingWorkMeta`).
 *
 * No real backend or ACP client — `notifyByZcodeSid` is stubbed to record
 * calls (same fake-server pattern as background-tasks.test.ts).
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

import { BackgroundTaskListener } from "../src/handlers/background-tasks.js";
import {
  PENDING_BACKGROUND_WORK_METHOD,
  pendingBackgroundWork,
  pendingWorkMeta,
} from "../src/handlers/pending-background-work.js";
import type { ZcodeAcpServer } from "../src/server.js";
import type { ZcodeEvent } from "../src/backend/types.js";

// Pin the language: asserted card titles are English.
beforeEach(() => {
  vi.stubEnv("ZCODE_ACP_LANG", "en");
});

/** A minimal fake server — the same shape background-tasks.test.ts uses. */
function makeServer(): Record<string, unknown> & {
  calls: Array<{ zcodeSid: string; update: Record<string, unknown> }>;
} {
  const calls: Array<{ zcodeSid: string; update: Record<string, unknown> }> = [];
  const server = {
    calls,
    terminalSentData: new Map<string, string>(),
    notifyTurnActiveSince: new Map<string, number>(),
    foreignActiveTurns: new Map<string, string>(),
    pendingTurns: new Map<number, { zcodeSid: string }>(),
    acpSidByZcodeSid: new Map<string, string>([["sess_test", "acp_test"]]),
    sessionPlanState: new Map<string, { plan: boolean; generation: number }>(),
    notePlanState: () => {},
    resolveAcpSid: (sid: string) => (sid === "sess_test" ? "acp_test" : undefined),
    sessionMap: new Map<string, string>([["acp_test", "sess_test"]]),
    steerEchoExclusions: () => new Set<unknown>(),
    clients: { size: 0 },
    sessionAliases: (acpSid: string) => [acpSid],
    async notifyByZcodeSid(zcodeSid: string, update: Record<string, unknown>): Promise<boolean> {
      calls.push({ zcodeSid, update });
      return true;
    },
  };
  return server as never;
}

function zcodeEvent(
  type: string,
  payload: Record<string, unknown>,
  extra: Partial<ZcodeEvent> = {},
): ZcodeEvent {
  return {
    sessionId: "sess_test",
    seq: 0,
    type: type as ZcodeEvent["type"],
    payload,
    ...extra,
  };
}

/** The listener plus the probe surface the handler resolves sessions through. */
function makeProbe(listener: BackgroundTaskListener | undefined) {
  const base = makeServer() as Record<string, unknown>;
  return {
    ...base,
    resolveSid: (acpSid: string) => (acpSid === "acp_test" ? "sess_test" : undefined),
    backgroundListeners: listener ? new Map([["sess_test", listener]]) : new Map(),
  };
}

describe("_zcode/pendingBackgroundWork", () => {
  it("declares its method name for the initialize _meta.zcode contract", () => {
    expect(PENDING_BACKGROUND_WORK_METHOD).toBe("_zcode/pendingBackgroundWork");
  });

  it("reports outstanding subagent work with card details during the hold window", async () => {
    const server = makeServer();
    const listener = new BackgroundTaskListener(server as unknown as ZcodeAcpServer, "sess_test");
    listener.handleEvent(
      zcodeEvent("session.updated", {
        taskId: "task_1",
        taskKind: "subagent",
        toolName: "Agent",
        description: "monitor the build",
        status: "running",
        startedAt: "2026-11-30T01:00:00.000Z",
      }),
    );
    await Promise.resolve();
    // A background BASH task is tracked too but is NOT pending subagent work.
    listener.handleEvent(
      zcodeEvent("session.updated", {
        taskId: "task_2",
        taskKind: "bash",
        toolName: "Bash",
        description: "run dev server",
        status: "running",
      }),
    );
    await Promise.resolve();

    const result = pendingBackgroundWork(makeProbe(listener) as unknown as ZcodeAcpServer, {
      sessionId: "acp_test",
    });
    expect(result.subagentsOutstanding).toBe(true);
    expect(result.count).toBe(1);
    expect(result.callIds).toHaveLength(1);
    expect(result.callIds[0]).toMatch(/^bg_/);
    expect(result.tasks).toEqual([
      {
        callId: result.callIds[0],
        toolName: "Agent",
        title: "[background] monitor the build",
        startedAt: "2026-11-30T01:00:00.000Z",
      },
    ]);
  });

  it("answers empty once the subagent work reaches a terminal state", async () => {
    const server = makeServer();
    const listener = new BackgroundTaskListener(server as unknown as ZcodeAcpServer, "sess_test");
    listener.handleEvent(
      zcodeEvent("session.updated", {
        taskId: "task_1",
        taskKind: "subagent",
        toolName: "Agent",
        description: "monitor the build",
        status: "running",
      }),
    );
    await Promise.resolve();
    listener.handleEvent(
      zcodeEvent("session.updated", {
        taskId: "task_1",
        taskKind: "subagent",
        status: "completed",
      }),
    );
    await Promise.resolve();

    const result = pendingBackgroundWork(makeProbe(listener) as unknown as ZcodeAcpServer, {
      sessionId: "acp_test",
    });
    expect(result).toEqual({ subagentsOutstanding: false, count: 0, callIds: [], tasks: [] });
  });

  it.each(["timed_out", "spawn_error", "lost", "stopped", "killed"])(
    "treats upstream terminal status %s as NOT outstanding (the host must not pin for 4h)",
    async (status) => {
      const server = makeServer();
      const listener = new BackgroundTaskListener(server as unknown as ZcodeAcpServer, "sess_test");
      listener.handleEvent(
        zcodeEvent("session.updated", {
          taskId: "task_1",
          taskKind: "subagent",
          toolName: "Agent",
          status: "running",
        }),
      );
      await Promise.resolve();
      listener.handleEvent(
        zcodeEvent("session.updated", {
          taskId: "task_1",
          taskKind: "subagent",
          status,
        }),
      );
      await Promise.resolve();
      expect(
        pendingBackgroundWork(makeProbe(listener) as unknown as ZcodeAcpServer, {
          sessionId: "acp_test",
        }),
      ).toEqual({ subagentsOutstanding: false, count: 0, callIds: [], tasks: [] });
    },
  );

  it("counts a 4.0 spawn-first subagent (childSessionId, no taskKind) as outstanding", async () => {
    const server = makeServer();
    const listener = new BackgroundTaskListener(server as unknown as ZcodeAcpServer, "sess_test");
    // SubagentSpawned: a generic session.updated with childSessionId and NO
    // taskKind and NO status — the first carrier on a real 4.0 backend.
    listener.handleEvent(
      zcodeEvent("session.updated", {
        taskId: "task_sp",
        childSessionId: "child_1",
        background: true,
      }),
    );
    await Promise.resolve();
    expect(
      pendingBackgroundWork(makeProbe(listener) as unknown as ZcodeAcpServer, {
        sessionId: "acp_test",
      }),
    ).toMatchObject({ subagentsOutstanding: true, count: 1 });
  });

  it("counts a fresh card with no status yet as outstanding", async () => {
    const server = makeServer();
    const listener = new BackgroundTaskListener(server as unknown as ZcodeAcpServer, "sess_test");
    listener.handleEvent(
      zcodeEvent("session.updated", {
        taskId: "task_1",
        taskKind: "subagent",
        toolName: "Agent",
        description: "just launched",
      }),
    );
    await Promise.resolve();
    expect(
      pendingBackgroundWork(makeProbe(listener) as unknown as ZcodeAcpServer, {
        sessionId: "acp_test",
      }).subagentsOutstanding,
    ).toBe(true);
  });

  it("answers empty for an unknown session — the probe never materializes one", () => {
    const probe = makeProbe(undefined) as unknown as ZcodeAcpServer;
    expect(pendingBackgroundWork(probe, { sessionId: "acp_test" })).toEqual({
      subagentsOutstanding: false,
      count: 0,
      callIds: [],
      tasks: [],
    });
    expect(pendingBackgroundWork(probe, { sessionId: "ghost_session" })).toEqual({
      subagentsOutstanding: false,
      count: 0,
      callIds: [],
      tasks: [],
    });
  });

  it("also accepts the backend sid spelling directly", async () => {
    const server = makeServer();
    const listener = new BackgroundTaskListener(server as unknown as ZcodeAcpServer, "sess_test");
    listener.handleEvent(
      zcodeEvent("session.updated", {
        taskId: "task_1",
        taskKind: "subagent",
        toolName: "Agent",
        status: "running",
      }),
    );
    await Promise.resolve();
    const result = pendingBackgroundWork(makeProbe(listener) as unknown as ZcodeAcpServer, {
      sessionId: "sess_test",
    });
    expect(result.subagentsOutstanding).toBe(true);
  });

  it("pendingWorkMeta exposes the count at _meta.zcode.pendingBackgroundWork", () => {
    expect(pendingWorkMeta(3)).toEqual({ zcode: { pendingBackgroundWork: 3 } });
    expect(pendingWorkMeta(0)).toEqual({ zcode: { pendingBackgroundWork: 0 } });
  });
});
