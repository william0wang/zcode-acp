/**
 * bg_* card `_meta.backgroundTask` classifier-field tests (t3code idle-
 * teardown handoff, 2026-11-30, optional item ③).
 *
 * The card metadata is what a host-side classifier (t3code
 * extractSubagentUpdate) reads, so EVERY update carries the identity fields
 * (`toolName`, `description` — a tool_call_update's `_meta` is read whole,
 * not merged), and a finished task's card carries its terminal `resultText`:
 * a subagent's from the output file its terminal event names (the
 * notification turn's text is the parent model's commentary, not the result),
 * a bash task's from the event's output tail.
 *
 * No real backend or ACP client — `notifyByZcodeSid` is stubbed to record
 * calls (same fake-server pattern as background-tasks.test.ts).
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { beforeEach, describe, expect, it, vi } from "vitest";

import { BackgroundTaskListener } from "../src/handlers/background-tasks.js";
import type { ZcodeAcpServer } from "../src/server.js";
import type { ZcodeEvent } from "../src/backend/types.js";

// Pin the language: asserted card titles are English.
beforeEach(() => {
  vi.stubEnv("ZCODE_ACP_LANG", "en");
});

interface FakeServer {
  calls: Array<{ zcodeSid: string; update: Record<string, unknown> }>;
  /** Broadcast session/updates (echoSteeredInputs path) recorded here. */
  echoes: Array<{ sessionId: string; update: Record<string, unknown> }>;
  /** Broadcast turnState notifications (foreign-turn tracking) recorded here. */
  turnStates: Array<{ method: string; sessionId: string; running: boolean }>;
  terminalSentData: Map<string, string>;
  notifyTurnActiveSince: Map<string, number>;
  foreignActiveTurns: Map<string, string>;
  pendingTurns: Map<number, { zcodeSid: string; holding?: boolean }>;
  acpSidByZcodeSid: Map<string, string>;
}
type TestServer = FakeServer & Pick<ZcodeAcpServer, "notifyByZcodeSid">;

function makeServer(): TestServer {
  const calls: TestServer["calls"] = [];
  const echoes: TestServer["echoes"] = [];
  const turnStates: TestServer["turnStates"] = [];
  const server = {
    calls,
    echoes,
    turnStates,
    terminalSentData: new Map<string, string>(),
    notifyTurnActiveSince: new Map<string, number>(),
    foreignActiveTurns: new Map<string, string>(),
    pendingTurns: new Map<number, { zcodeSid: string; holding?: boolean }>(),
    acpSidByZcodeSid: new Map<string, string>([["sess_test", "acp_test"]]),
    sessionPlanState: new Map<string, { plan: boolean; generation: number }>(),
    notePlanState: () => {},
    resolveAcpSid: (sid: string) => (sid === "sess_test" ? "acp_test" : undefined),
    sessionMap: new Map<string, string>([["acp_test", "sess_test"]]),
    steerEchoExclusions: () => new Set<unknown>(),
    // pushTaskTerminal reads the live client count (offline-push gate);
    // broadcast/notifyExceptRoots serve the turnState + steer-echo fan-out.
    clients: {
      size: 0,
      broadcast: () => ({
        notify: async (method: string, params: unknown) => {
          const p = params as {
            sessionId: string;
            update?: Record<string, unknown>;
            running?: boolean;
          };
          if (method.endsWith("turnState")) {
            turnStates.push({ method, sessionId: p.sessionId, running: p.running === true });
          } else {
            echoes.push({ sessionId: p.sessionId, update: p.update ?? {} });
          }
        },
      }),
      notifyExceptRoots: async (
        _exclude: Set<unknown>,
        _method: string,
        params: unknown,
      ): Promise<void> => {
        const p = params as { sessionId: string; update: Record<string, unknown> };
        echoes.push({ sessionId: p.sessionId, update: p.update });
      },
    },
    sessionAliases: (acpSid: string) => [acpSid],
    async notifyByZcodeSid(zcodeSid: string, update: Record<string, unknown>): Promise<boolean> {
      calls.push({ zcodeSid, update });
      return true;
    },
  };
  return server as unknown as TestServer;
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

/** The tool_call that minted a task's bg card (first sighting). */
function mintedCard(server: TestServer, taskId: string): Record<string, unknown> | undefined {
  return server.calls.find(
    (c) =>
      c.update["sessionUpdate"] === "tool_call" &&
      (c.update["_meta"] as { backgroundTask?: { taskId?: string } })?.backgroundTask?.taskId ===
        taskId,
  )?.update;
}

/** cardId minted for a task, read back from its first sighting. */
function cardIdOf(server: TestServer, taskId: string): string {
  const card = mintedCard(server, taskId);
  if (!card) throw new Error(`no bg card minted for ${taskId}`);
  return card["toolCallId"] as string;
}

function bgMeta(update: Record<string, unknown>): Record<string, unknown> {
  return (update["_meta"] as { backgroundTask: Record<string, unknown> }).backgroundTask;
}

async function tick(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

describe("bg card _meta.backgroundTask", () => {
  it("the minted card advertises toolName and description for the classifier", async () => {
    const server = makeServer();
    const l = new BackgroundTaskListener(server as unknown as ZcodeAcpServer, "sess_test");
    l.handleEvent(
      zcodeEvent("session.updated", {
        taskId: "task_1",
        taskKind: "subagent",
        toolName: "Agent",
        description: "monitor the flaky suite",
        status: "running",
      }),
    );
    await tick();
    const card = mintedCard(server, "task_1");
    expect(card).toBeDefined();
    expect(card!["title"]).toBe("[background] monitor the flaky suite");
    const meta = bgMeta(card!);
    expect(meta["toolName"]).toBe("Agent");
    expect(meta["description"]).toBe("monitor the flaky suite");
    expect(meta["taskId"]).toBe("task_1");
  });

  it("every status update still carries toolName/description (meta is not merged)", async () => {
    const server = makeServer();
    const l = new BackgroundTaskListener(server as unknown as ZcodeAcpServer, "sess_test");
    l.handleEvent(
      zcodeEvent("session.updated", {
        taskId: "task_1",
        taskKind: "subagent",
        toolName: "Agent",
        description: "monitor the flaky suite",
        status: "running",
      }),
    );
    await tick();
    // A later status event without the classifier fields (defensive shape):
    // the tracked state backfills, the update still advertises them.
    l.handleEvent(
      zcodeEvent("session.updated", {
        taskId: "task_1",
        taskKind: "subagent",
        status: "completed",
      }),
    );
    await tick();
    const update = server.calls.find(
      (c) =>
        c.update["sessionUpdate"] === "tool_call_update" &&
        c.update["toolCallId"] === cardIdOf(server, "task_1") &&
        c.update["status"] === "completed",
    )!.update;
    expect(update).toBeDefined();
    expect(bgMeta(update)["toolName"]).toBe("Agent");
    expect(bgMeta(update)["description"]).toBe("monitor the flaky suite");
  });

  it("a subagent's terminal resultText comes from the outputPath file, not the notification turn", async () => {
    // The agent's result file, exactly as upstream writes it
    // (writeCompletedAgentArtifacts): the run's final output.
    const dir = mkdtempSync(path.join(tmpdir(), "bg-result-"));
    try {
      const output = path.join(dir, "output.txt");
      writeFileSync(output, "ZEBRA-7731\n", "utf8");
      const server = makeServer();
      const l = new BackgroundTaskListener(server as unknown as ZcodeAcpServer, "sess_test");
      l.handleEvent(
        zcodeEvent("session.updated", {
          taskId: "task_1",
          taskKind: "subagent",
          toolName: "Agent",
          description: "monitor the flaky suite",
          status: "running",
        }),
      );
      await tick();
      // The terminal status names the file. NO notification turn is involved:
      // the parent model's commentary must never reach the card.
      l.handleEvent(
        zcodeEvent("session.updated", {
          taskId: "task_1",
          taskKind: "subagent",
          status: "completed",
          outputPath: output,
        }),
      );
      await tick();
      const seal = server.calls.find(
        (c) =>
          c.update["sessionUpdate"] === "tool_call_update" &&
          c.update["toolCallId"] === cardIdOf(server, "task_1") &&
          c.update["status"] === "completed",
      )!.update;
      expect(bgMeta(seal)["resultText"]).toBe("ZEBRA-7731");
      // An unreadable/absent file enriches nothing (best-effort), but the
      // status itself already shipped.
      l.handleEvent(
        zcodeEvent("session.updated", {
          taskId: "task_2",
          taskKind: "subagent",
          toolName: "Agent",
          status: "running",
        }),
      );
      await tick();
      l.handleEvent(
        zcodeEvent("session.updated", {
          taskId: "task_2",
          taskKind: "subagent",
          status: "completed",
          outputPath: path.join(dir, "missing.txt"),
        }),
      );
      await tick();
      const fallback = server.calls.find(
        (c) =>
          c.update["sessionUpdate"] === "tool_call_update" &&
          c.update["toolCallId"] === cardIdOf(server, "task_2") &&
          c.update["status"] === "completed",
      )!.update;
      expect(fallback).toBeDefined();
      expect(bgMeta(fallback)["resultText"]).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a 4.0 spawn-first subagent is classified, tracked, and settles from its spawn event", async () => {
    // 4.0: the first event for a subagent is SubagentSpawned — a generic
    // session.updated carrying childSessionId and NO taskKind, with no
    // status field either (it arrives before the Agent call returns).
    const dir = mkdtempSync(path.join(tmpdir(), "bg-spawn-"));
    try {
      const output = path.join(dir, "output.txt");
      writeFileSync(output, "FALCON-4408", "utf8");
      const server = makeServer();
      const l = new BackgroundTaskListener(server as unknown as ZcodeAcpServer, "sess_test");
      l.handleEvent(
        zcodeEvent("session.updated", {
          taskId: "task_sp",
          childSessionId: "child_1",
          background: true,
        }),
      );
      await tick();
      // The spawn already minted a tracked, outstanding card (kindless).
      const card = mintedCard(server, "task_sp");
      expect(card).toBeDefined();
      expect(card!["status"]).toBe("in_progress"); // no status yet → running
      expect(l.subagentWorkOutstanding()).toBe(true);
      // The task event that follows carries the kind (and the running
      // status) — the tracked task learns it (isSubagentTask keeps true).
      l.handleEvent(
        zcodeEvent("session.updated", {
          taskId: "task_sp",
          taskKind: "subagent",
          toolName: "Agent",
          childSessionId: "child_1",
          status: "running",
        }),
      );
      await tick();
      expect(l.subagentWorkOutstanding()).toBe(true);
      // Terminal from the same classification: the file is the result.
      l.handleEvent(
        zcodeEvent("session.updated", {
          taskId: "task_sp",
          taskKind: "subagent",
          status: "completed",
          outputPath: output,
        }),
      );
      await tick();
      expect(l.subagentWorkOutstanding()).toBe(false);
      const seal = server.calls.find(
        (c) =>
          c.update["sessionUpdate"] === "tool_call_update" &&
          c.update["toolCallId"] === cardIdOf(server, "task_sp") &&
          c.update["status"] === "completed",
      )!.update;
      expect(bgMeta(seal)["resultText"]).toBe("FALCON-4408");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // ---- F3: terminal-by-default over upstream's status vocabulary ----

  it.each(["timed_out", "spawn_error", "lost", "stopped", "killed"])(
    "status %s is terminal on the card and leaves no outstanding work",
    async (status) => {
      const server = makeServer();
      const l = new BackgroundTaskListener(server as unknown as ZcodeAcpServer, "sess_test");
      l.handleEvent(
        zcodeEvent("session.updated", {
          taskId: "task_X",
          taskKind: "subagent",
          toolName: "Agent",
          status: "running",
        }),
      );
      await tick();
      l.handleEvent(
        zcodeEvent("session.updated", { taskId: "task_X", taskKind: "subagent", status }),
      );
      await tick();
      // The card settles as failed, not spinning in_progress forever.
      const last = server.calls.filter(
        (c) =>
          c.update["sessionUpdate"] === "tool_call_update" &&
          c.update["toolCallId"] === cardIdOf(server, "task_X"),
      );
      expect(last.length).toBeGreaterThan(0);
      expect(last[last.length - 1]!.update["status"]).toBe("failed");
      // And the outstanding predicate (the pendingBackgroundWork data source)
      // no longer counts it.
      expect(l.subagentWorkOutstanding()).toBe(false);
      expect(l.outstandingSubagentCallIds()).toEqual([]);
    },
  );

  it("a task with no status yet counts as outstanding (fresh card)", async () => {
    const server = makeServer();
    const l = new BackgroundTaskListener(server as unknown as ZcodeAcpServer, "sess_test");
    l.handleEvent(
      zcodeEvent("session.updated", {
        taskId: "task_1",
        taskKind: "subagent",
        toolName: "Agent",
        description: "just launched",
      }),
    );
    await tick();
    expect(l.subagentWorkOutstanding()).toBe(true);
  });

  // ---- bounded metadata ----

  it("clamps the meta description echo (the raw prompt can be multi-KB)", async () => {
    const server = makeServer();
    const l = new BackgroundTaskListener(server as unknown as ZcodeAcpServer, "sess_test");
    l.handleEvent(
      zcodeEvent("session.updated", {
        taskId: "task_1",
        taskKind: "subagent",
        toolName: "Agent",
        description: "d".repeat(3000),
        status: "running",
      }),
    );
    await tick();
    const card = mintedCard(server, "task_1")!;
    const desc = bgMeta(card)["description"] as string;
    expect(desc.length).toBe(1001); // 1000 chars + ellipsis
    expect(desc.endsWith("…")).toBe(true);
    // The title keeps the full description (unchanged behavior).
    expect(card["title"]).toBe(`[background] ${"d".repeat(3000)}`);
  });

  it("clamping never splits a UTF-16 surrogate pair", async () => {
    const server = makeServer();
    const l = new BackgroundTaskListener(server as unknown as ZcodeAcpServer, "sess_test");
    // "🔥" is a surrogate pair; pad so the 1000-char description cut lands
    // BETWEEN its halves.
    const emoji = "\u{1F525}";
    const description = "d".repeat(999) + emoji + "tail";
    l.handleEvent(
      zcodeEvent("session.updated", {
        taskId: "task_1",
        taskKind: "subagent",
        toolName: "Agent",
        description,
        status: "running",
      }),
    );
    await tick();
    const desc = bgMeta(mintedCard(server, "task_1")!)["description"] as string;
    expect(desc.startsWith("d".repeat(999))).toBe(true);
    for (const ch of desc) {
      const unit = ch.codePointAt(0)!;
      expect(unit >= 0xd800 && unit <= 0xdfff).toBe(false); // no lone surrogates
    }
    expect(desc.endsWith("…")).toBe(true);
  });

  // ---- F7: bash resultText on the bg_* card path too ----

  it("a bg_* bash card's terminal update carries the output tail as resultText", async () => {
    const server = makeServer();
    // No terminalSentData entry → the task mints its own bg_* card (the path
    // T3 and the product clients get).
    const l = new BackgroundTaskListener(server as unknown as ZcodeAcpServer, "sess_test");
    l.handleEvent(
      zcodeEvent("session.updated", {
        taskId: "task_bash2",
        taskKind: "bash",
        toolName: "Bash",
        status: "running",
      }),
    );
    await tick();
    l.handleEvent(
      zcodeEvent("session.updated", {
        taskId: "task_bash2",
        taskKind: "bash",
        status: "completed",
        outputTail: "the command output",
      }),
    );
    await tick();
    const exit = server.calls.filter(
      (c) =>
        c.update["sessionUpdate"] === "tool_call_update" &&
        c.update["toolCallId"] === cardIdOf(server, "task_bash2") &&
        c.update["status"] === "completed",
    );
    expect(exit.length).toBeGreaterThan(0);
    expect(bgMeta(exit[exit.length - 1]!.update)["resultText"]).toBe("the command output");
  });

  it("bash resultText also rides the Zed launch-card terminal_exit path", async () => {
    const server = makeServer();
    server.terminalSentData.set("call_bash_1", "launched");
    const l = new BackgroundTaskListener(server as unknown as ZcodeAcpServer, "sess_test");
    l.handleEvent(
      zcodeEvent("session.updated", {
        taskId: "task_bash",
        taskKind: "bash",
        toolName: "Bash",
        toolCallId: "call_bash_1",
        status: "completed",
        outputTail: "the command output",
      }),
    );
    await tick();
    const exit = server.calls.find(
      (c) =>
        c.update["sessionUpdate"] === "tool_call_update" &&
        c.update["toolCallId"] === "call_bash_1" &&
        (c.update["_meta"] as Record<string, unknown>)["terminal_exit"] !== undefined,
    )!.update;
    expect(exit).toBeDefined();
    expect(bgMeta(exit)["resultText"]).toBe("the command output");
    expect(bgMeta(exit)["toolName"]).toBe("Bash");
  });
});
