/**
 * The pi adapter's session controls over the real SDK router and the fake pi
 * child: the pi mode (the `mode` option, `session/set_mode`, and the
 * file the child reads the mode from), the context gauge (`usage_update` and
 * a turn's `usage`), and the session title (the provisional one a first
 * prompt gives, and what the listing shows).
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import {
  newSession,
  prompt,
  startAdapter,
  waitForUpdate,
  type AdapterHarness,
} from "./pi-adapter-helpers.js";

type Options = Array<Record<string, unknown>>;

const optionOf = (options: Options, id: string): Record<string, unknown> | undefined =>
  options.find((option) => option.id === id);

const textDelta = (delta: string): Record<string, unknown> => ({
  type: "message_update",
  usage: {},
  assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta },
});

/** One finished assistant response carrying a usage, as pi reports it. */
const response = (text: string, usage: Record<string, unknown>): Record<string, unknown> => ({
  type: "message_end",
  message: {
    role: "assistant",
    content: [{ type: "text", text }],
    stopReason: "stop",
    timestamp: 1,
    usage,
  },
});

const settled = [
  { type: "agent_end", messages: [], willRetry: false },
  { type: "agent_settled", aborted: false },
];

/** A pi-ai `Usage`: `cacheRead` fills the gap to the context size. */
const usage = (tokens: number, input: number, output: number, reasoning?: number) => ({
  input,
  output,
  cacheRead: tokens - input - output,
  cacheWrite: 0,
  totalTokens: tokens,
  ...(reasoning === undefined ? {} : { reasoning }),
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});

/** Two responses in one run: 1050 tokens of context, then 2580. */
const USAGE_SCRIPT = [
  { type: "agent_start" },
  textDelta("first"),
  response("first", usage(1050, 1000, 50, 10)),
  textDelta("second"),
  response("second", usage(2580, 2000, 80, 30)),
  ...settled,
];

const PLAIN_SCRIPT = [
  { type: "agent_start" },
  textDelta("an answer"),
  {
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "an answer" }],
      stopReason: "stop",
      timestamp: 1,
    },
  },
  ...settled,
];

/** The models report their context windows; the second one's is much smaller. */
const MODELS = [
  { id: "glm-5.3", name: "GLM-5.3", provider: "zai", contextWindow: 200_000 },
  { id: "glm-5-air", name: "GLM-5-Air", provider: "zai", contextWindow: 32_000 },
];
const withWindows = { FAKE_PI_MODELS: JSON.stringify(MODELS) };

const gaugesOf = (harness: AdapterHarness, sessionId: string) =>
  harness.updates
    .filter(
      (entry) => entry.sessionId === sessionId && entry.update.sessionUpdate === "usage_update",
    )
    .map((entry) => ({ used: entry.update.used, size: entry.update.size }));

const titlesOf = (harness: AdapterHarness, sessionId: string) =>
  harness.updates
    .filter(
      (entry) =>
        entry.sessionId === sessionId && entry.update.sessionUpdate === "session_info_update",
    )
    .map((entry) => entry.update.title);

// ---------- the fake pi's spawn log (FAKE_PI_ENV_LOG) ----------

interface EnvLog {
  argv: string[];
  bridge: Record<string, string>;
}

/** What the latest child saw at spawn, once its log says `match`. */
async function childEnv(
  harness: AdapterHarness,
  match: (logged: EnvLog) => boolean = () => true,
): Promise<EnvLog> {
  let logged: EnvLog | undefined;
  await vi.waitFor(() => {
    logged = JSON.parse(readFileSync(harness.envLog, "utf8")) as EnvLog;
    expect(match(logged)).toBe(true);
  });
  return logged!;
}

/** The log of a child opened on a session file — not the initialize probe's. */
const openedOnSession = (logged: EnvLog): boolean => logged.argv.includes("--session");

const modeFileOf = (logged: EnvLog): string => logged.bridge["ZCODE_ACP_PI_MODE_FILE"]!;

const errorOf = (request: Promise<unknown>) =>
  request.then(
    () => null,
    (err: { code?: number; message?: string }) => err,
  );

describe("the pi adapter's modes", () => {
  it("a new session advertises the mode option and the SessionModeState, starting in build", async () => {
    const harness = await startAdapter({});
    try {
      const created = (await harness.call.request("session/new", {
        cwd: harness.workDir,
        mcpServers: [],
      })) as { configOptions: Options; modes: unknown };
      expect(optionOf(created.configOptions, "mode")).toEqual({
        type: "select",
        id: "mode",
        name: "Mode",
        category: "mode",
        currentValue: "build",
        options: ["plan", "build", "guarded", "yolo"].map((mode) => ({ value: mode, name: mode })),
      });
      expect(created.modes).toEqual({
        currentModeId: "build",
        availableModes: [
          { id: "plan", name: "Plan" },
          { id: "build", name: "Build" },
          { id: "guarded", name: "Guarded" },
          { id: "yolo", name: "Yolo" },
        ],
      });
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("set_config_option switches the mode: the child's mode file changes and both ACP mode controls follow", async () => {
    const harness = await startAdapter({ envLog: true });
    try {
      const sessionId = await newSession(harness);
      const modeFile = modeFileOf(await childEnv(harness));
      expect(readFileSync(modeFile, "utf8")).toBe("build");

      const start = harness.conversation(sessionId).length;
      const switched = (await harness.call.request("session/set_config_option", {
        sessionId,
        configId: "mode",
        value: "plan",
      })) as { configOptions: Options };
      expect(optionOf(switched.configOptions, "mode")).toMatchObject({ currentValue: "plan" });
      // The hand-off to the child: the file the extension reads where it enforces.
      expect(readFileSync(modeFile, "utf8")).toBe("plan");

      const after = harness.conversation(sessionId).slice(start);
      expect(after.map((entry) => entry.update.sessionUpdate)).toEqual([
        "config_option_update",
        "current_mode_update",
      ]);
      const options = after[0]!.update.configOptions as Options;
      expect(optionOf(options, "mode")).toMatchObject({ currentValue: "plan" });
      // The rest of the controls stand as they were.
      expect(optionOf(options, "thinking")).toMatchObject({ currentValue: "medium" });
      expect(after[1]!.update).toMatchObject({ currentModeId: "plan" });
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("session/set_mode switches the same control, and a thinking level is not a mode", async () => {
    const harness = await startAdapter({ envLog: true });
    try {
      const sessionId = await newSession(harness);
      const modeFile = modeFileOf(await childEnv(harness));

      await harness.call.request("session/set_mode", { sessionId, modeId: "yolo" });
      expect(readFileSync(modeFile, "utf8")).toBe("yolo");
      expect(harness.conversation(sessionId).at(-1)?.update).toMatchObject({
        currentModeId: "yolo",
      });

      // `set_mode` used to take a thinking level; that is the `thinking` option's now.
      expect(
        await errorOf(harness.call.request("session/set_mode", { sessionId, modeId: "high" })),
      ).toMatchObject({
        code: -32602,
        message: "unknown mode: high",
      });
      expect(readFileSync(modeFile, "utf8")).toBe("yolo");
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("a thinking level keeps its own option and leaves the mode alone", async () => {
    const harness = await startAdapter({ envLog: true });
    try {
      const sessionId = await newSession(harness);
      const modeFile = modeFileOf(await childEnv(harness));
      await harness.call.request("session/set_mode", { sessionId, modeId: "guarded" });

      const response = (await harness.call.request("session/set_config_option", {
        sessionId,
        configId: "thinking",
        value: "high",
      })) as { configOptions: Options };
      expect(optionOf(response.configOptions, "thinking")).toMatchObject({ currentValue: "high" });
      expect(optionOf(response.configOptions, "mode")).toMatchObject({ currentValue: "guarded" });
      expect(readFileSync(modeFile, "utf8")).toBe("guarded");
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("an unknown mode is refused and changes nothing", async () => {
    const harness = await startAdapter({ envLog: true });
    try {
      const sessionId = await newSession(harness);
      const modeFile = modeFileOf(await childEnv(harness));
      // `edit` is the ZCode engine's mode with no pi counterpart.
      expect(
        await errorOf(
          harness.call.request("session/set_config_option", {
            sessionId,
            configId: "mode",
            value: "edit",
          }),
        ),
      ).toMatchObject({ code: -32602, message: "unknown mode: edit" });
      const options = (await harness.call.request("session/resume", {
        sessionId,
        cwd: harness.workDir,
        mcpServers: [],
      })) as { configOptions: Options };
      expect(optionOf(options.configOptions, "mode")).toMatchObject({ currentValue: "build" });
      expect(readFileSync(modeFile, "utf8")).toBe("build");
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("every session has a mode file of its own, and a new one starts in build", async () => {
    const harness = await startAdapter({ envLog: true });
    try {
      const first = await newSession(harness);
      const fileOfFirst = modeFileOf(await childEnv(harness));
      await harness.call.request("session/set_mode", { sessionId: first, modeId: "plan" });
      expect(readFileSync(fileOfFirst, "utf8")).toBe("plan");

      const second = (await harness.call.request("session/new", {
        cwd: harness.workDir,
        mcpServers: [],
      })) as { sessionId: string; configOptions: Options };
      // The spawn log is the latest child's: the second session's own file.
      const fileOfSecond = modeFileOf(
        await childEnv(harness, (logged) => modeFileOf(logged) !== fileOfFirst),
      );
      expect(readFileSync(fileOfSecond, "utf8")).toBe("build");
      expect(optionOf(second.configOptions, "mode")).toMatchObject({ currentValue: "build" });
      // The first session's mode stands.
      expect(readFileSync(fileOfFirst, "utf8")).toBe("plan");
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("the mode file goes with its child", async () => {
    const harness = await startAdapter({ envLog: true });
    try {
      const sessionId = await newSession(harness);
      const modeFile = modeFileOf(await childEnv(harness));
      expect(existsSync(modeFile)).toBe(true);

      await harness.call.request("session/delete", { sessionId });
      await vi.waitFor(() => expect(existsSync(path.dirname(modeFile))).toBe(false));
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("a session opened in a new child starts in build again — a mode lives as long as its child", async () => {
    const first = await startAdapter({ script: PLAIN_SCRIPT });
    const sessionId = await newSession(first);
    await prompt(first, sessionId, "a first message, long enough to be a title");
    await first.call.request("session/set_mode", { sessionId, modeId: "plan" });
    await first.agent.shutdown();

    const second = await startAdapter({ shareWith: first, envLog: true });
    try {
      const resumed = (await second.call.request("session/resume", {
        sessionId,
        cwd: first.workDir,
        mcpServers: [],
      })) as { configOptions: Options; modes: { currentModeId: string } };
      expect(optionOf(resumed.configOptions, "mode")).toMatchObject({ currentValue: "build" });
      expect(resumed.modes.currentModeId).toBe("build");
      expect(readFileSync(modeFileOf(await childEnv(second, openedOnSession)), "utf8")).toBe(
        "build",
      );
    } finally {
      await second.close();
      await first.close();
    }
  }, 30_000);
});

describe("the pi adapter's context gauge", () => {
  it("each response reports the context it ran in, and the turn sums its responses", async () => {
    const harness = await startAdapter({ script: USAGE_SCRIPT, env: withWindows });
    try {
      const sessionId = await newSession(harness);
      // Nothing to show before the first response.
      expect(gaugesOf(harness, sessionId)).toEqual([]);

      const result = await prompt(harness, sessionId, "a prompt long enough for a title");
      expect(gaugesOf(harness, sessionId)).toEqual([
        { used: 1050, size: 200_000 },
        { used: 2580, size: 200_000 },
      ]);
      // ACP's per-turn `Usage`: the four buckets summed, reasoning when reported.
      expect(result).toEqual({
        stopReason: "end_turn",
        usage: {
          totalTokens: 3630,
          inputTokens: 3000,
          outputTokens: 130,
          thoughtTokens: 40,
          cachedReadTokens: 500,
          cachedWriteTokens: 0,
        },
      });
      // The gauge is the turn's last word: no notice trails the run.
      expect(harness.conversation(sessionId).at(-1)?.update.sessionUpdate).toBe("usage_update");
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("a turn that reported no usage carries none — no synthetic zeros, no gauge", async () => {
    const harness = await startAdapter({ script: PLAIN_SCRIPT, env: withWindows });
    try {
      const sessionId = await newSession(harness);
      const result = await prompt(harness, sessionId, "a prompt long enough for a title");
      expect(result).toEqual({ stopReason: "end_turn" });
      expect(gaugesOf(harness, sessionId)).toEqual([]);
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("without a context window there is no gauge, but the turn's usage stands", async () => {
    const harness = await startAdapter({ script: USAGE_SCRIPT });
    try {
      const sessionId = await newSession(harness);
      const result = await prompt(harness, sessionId, "a prompt long enough for a title");
      expect(gaugesOf(harness, sessionId)).toEqual([]);
      expect(result).toMatchObject({ usage: { totalTokens: 3630 } });
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("a stopped turn reports no usage, whatever its responses said before", async () => {
    const script = [
      { type: "agent_start" },
      response("partial", usage(900, 800, 100)),
      { $waitForAbort: true },
    ];
    const harness = await startAdapter({ script, env: withWindows });
    try {
      const sessionId = await newSession(harness);
      const turn = prompt(harness, sessionId, "a prompt long enough for a title");
      await waitForUpdate(harness, sessionId, "usage_update");
      await harness.call.notify("session/cancel", { sessionId });
      expect(await turn).toEqual({ stopReason: "cancelled" });
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("a failed response leaves the gauge alone; the tokens it did report still count", async () => {
    const script = [
      { type: "agent_start" },
      {
        type: "message_end",
        message: {
          role: "assistant",
          content: [],
          stopReason: "error",
          errorMessage: "stream dropped",
          timestamp: 1,
          usage: usage(100, 100, 0),
        },
      },
      { type: "agent_end", messages: [], willRetry: true },
      {
        type: "auto_retry_start",
        attempt: 1,
        maxAttempts: 3,
        delayMs: 10,
        errorMessage: "stream dropped",
      },
      response("recovered", usage(500, 400, 100)),
      ...settled,
    ];
    const harness = await startAdapter({ script, env: withWindows });
    try {
      const sessionId = await newSession(harness);
      const result = await prompt(harness, sessionId, "a prompt long enough for a title");
      // Only the response that describes the context moved the gauge.
      expect(gaugesOf(harness, sessionId)).toEqual([{ used: 500, size: 200_000 }]);
      expect(result).toMatchObject({
        stopReason: "end_turn",
        usage: { totalTokens: 600, inputTokens: 500, outputTokens: 100 },
      });
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("a compaction moves the gauge to pi's estimate of what remains", async () => {
    const harness = await startAdapter({ env: withWindows });
    try {
      const sessionId = await newSession(harness);
      await prompt(harness, sessionId, "/compact");
      expect(gaugesOf(harness, sessionId)).toEqual([{ used: 300, size: 200_000 }]);
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("a model switch re-shows the gauge against the new model's window", async () => {
    const harness = await startAdapter({ script: USAGE_SCRIPT, env: withWindows });
    try {
      const sessionId = await newSession(harness);
      await prompt(harness, sessionId, "a prompt long enough for a title");
      await harness.call.request("session/set_config_option", {
        sessionId,
        configId: "model",
        value: "zai/glm-5-air",
      });
      // Same context, a smaller window.
      expect(gaugesOf(harness, sessionId).at(-1)).toEqual({ used: 2580, size: 32_000 });
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("a session opened in a new child shows pi's own context estimate once its open answered", async () => {
    const first = await startAdapter({ script: PLAIN_SCRIPT, env: withWindows });
    const sessionId = await newSession(first);
    await prompt(first, sessionId, "a first message, long enough to be a title");
    await first.agent.shutdown();

    const estimate = {
      FAKE_PI_CONTEXT_USAGE: JSON.stringify({
        tokens: 60_000,
        contextWindow: 200_000,
        percent: 30,
      }),
    };
    const second = await startAdapter({ shareWith: first, env: { ...withWindows, ...estimate } });
    try {
      await second.call.request("session/resume", {
        sessionId,
        cwd: first.workDir,
        mcpServers: [],
      });
      // The answer is out; the gauge follows it — a client still adopting the
      // session drops an early frame.
      const answered = second.updates.length;
      await vi.waitFor(() =>
        expect(gaugesOf(second, sessionId)).toEqual([{ used: 60_000, size: 200_000 }]),
      );
      const gauge = second.updates.findIndex(
        (entry) => entry.update.sessionUpdate === "usage_update",
      );
      expect(gauge).toBeGreaterThanOrEqual(answered);
    } finally {
      await second.close();
      await first.close();
    }
  }, 30_000);

  it("right after a compaction pi knows no estimate: nothing is shown until a response reports one", async () => {
    const first = await startAdapter({ script: PLAIN_SCRIPT, env: withWindows });
    const sessionId = await newSession(first);
    await prompt(first, sessionId, "a first message, long enough to be a title");
    await first.agent.shutdown();

    const unknown = {
      FAKE_PI_CONTEXT_USAGE: JSON.stringify({
        tokens: null,
        contextWindow: 200_000,
        percent: null,
      }),
    };
    const second = await startAdapter({ shareWith: first, env: { ...withWindows, ...unknown } });
    try {
      await second.call.request("session/resume", {
        sessionId,
        cwd: first.workDir,
        mcpServers: [],
      });
      // Long enough for the delayed emission had there been one.
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(gaugesOf(second, sessionId)).toEqual([]);
    } finally {
      await second.close();
      await first.close();
    }
  }, 30_000);
});

describe("the pi adapter's session title", () => {
  it("the first prompt names the session with its first line, cut to 80 characters", async () => {
    const harness = await startAdapter({ script: PLAIN_SCRIPT });
    try {
      const sessionId = await newSession(harness);
      await prompt(harness, sessionId, "a prompt long enough for a title");
      await prompt(harness, sessionId, `${"y".repeat(120)}\n\nthe rest is detail`);
      // Once only: the second prompt changes nothing.
      expect(titlesOf(harness, sessionId)).toEqual(["a prompt long enough for a title"]);
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("a first line is taken whole, trimmed, and capped at 80 characters", async () => {
    const harness = await startAdapter({ script: PLAIN_SCRIPT });
    try {
      const sessionId = await newSession(harness);
      await prompt(harness, sessionId, "  Fix the flaky test  \n\nIt fails on CI only.  ");
      expect(titlesOf(harness, sessionId)).toEqual(["Fix the flaky test"]);

      const other = await newSession(harness);
      await prompt(harness, other, `${"y".repeat(120)}\n\nmore`);
      expect(titlesOf(harness, other)).toEqual(["y".repeat(80)]);
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("a command names nothing; the first message after it does", async () => {
    const harness = await startAdapter({ script: PLAIN_SCRIPT });
    try {
      const sessionId = await newSession(harness);
      await prompt(harness, sessionId, "/review the current diff please");
      expect(titlesOf(harness, sessionId)).toEqual([]);
      await prompt(harness, sessionId, "Now explain the module layout");
      expect(titlesOf(harness, sessionId)).toEqual(["Now explain the module layout"]);
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("a session pi already named is not renamed by its first prompt", async () => {
    const harness = await startAdapter({ script: PLAIN_SCRIPT });
    try {
      const sessionId = await newSession(harness);
      await harness.call.request("session/set_title", { sessionId, title: "Chosen by hand" });
      await prompt(harness, sessionId, "a prompt long enough for a title");
      // pi's `session_info_changed` is the one announcement; the prompt adds none.
      expect(titlesOf(harness, sessionId)).toEqual(["Chosen by hand"]);
    } finally {
      await harness.close();
    }
  }, 30_000);
});

// ---------- the listing (src/engines/pi/sessions.ts) ----------

const STAMP = "2026-01-01T00:00:00.000Z";

/** One session file in the harness's session dir, built from whole lines. */
function sessionFile(harness: AdapterHarness, id: string, lines: string[]): void {
  writeFileSync(
    path.join(harness.sessionDir, `2026-01-01T00-00-00-000Z_${id}.jsonl`),
    [
      JSON.stringify({ type: "session", version: 3, id, timestamp: STAMP, cwd: harness.workDir }),
      ...lines,
    ].join("\n") + "\n",
    "utf8",
  );
}

const userMessage = (content: unknown): string =>
  JSON.stringify({
    type: "message",
    id: "m1",
    parentId: null,
    timestamp: STAMP,
    message: { role: "user", content, timestamp: 1 },
  });

const sessionInfo = (id: string, name: string): string =>
  JSON.stringify({ type: "session_info", id, parentId: null, timestamp: STAMP, name });

/** `count` assistant entries of about a kilobyte each. */
const filler = (count: number): string[] =>
  Array.from({ length: count }, (_, i) =>
    JSON.stringify({
      type: "message",
      id: `f${i}`,
      parentId: null,
      timestamp: STAMP,
      message: {
        role: "assistant",
        content: [{ type: "text", text: "x".repeat(1000) }],
        stopReason: "stop",
        timestamp: 1,
        usage: {},
      },
    }),
  );

describe("the session listing's title", () => {
  it("shows the latest name, or the first message of a session that has none", async () => {
    const harness = await startAdapter({});
    try {
      sessionFile(harness, "unnamed", [userMessage("Fix the login bug\n\nIt loops on refresh")]);
      sessionFile(harness, "blocks", [
        userMessage([{ type: "text", text: "  Write tests  \nfor the parser" }]),
      ]);
      sessionFile(harness, "long", [userMessage("z".repeat(120))]);
      // A generated title sits at the first prompt: far behind the tail once the session grows.
      sessionFile(harness, "generated", [
        userMessage("why does the build fail"),
        sessionInfo("s1", "Generated at the first prompt"),
        ...filler(90),
      ]);
      sessionFile(harness, "renamed", [
        sessionInfo("s1", "Generated at the first prompt"),
        ...filler(90),
        sessionInfo("s2", "Renamed late"),
      ]);
      // pi lets an empty name clear the title: the first message stands in, not the old name.
      sessionFile(harness, "cleared", [
        userMessage("the message that stays"),
        sessionInfo("s1", "Old name"),
        ...filler(90),
        sessionInfo("s2", ""),
      ]);
      sessionFile(harness, "empty", []);

      const listed = (await harness.call.request("session/list", {
        cwd: harness.workDir,
      })) as { sessions: Array<{ sessionId: string; title?: string }> };
      const titleOf = (id: string) => listed.sessions.find((row) => row.sessionId === id)?.title;
      expect(titleOf("unnamed")).toBe("Fix the login bug");
      expect(titleOf("blocks")).toBe("Write tests");
      expect(titleOf("long")).toBe("z".repeat(80));
      expect(titleOf("generated")).toBe("Generated at the first prompt");
      expect(titleOf("renamed")).toBe("Renamed late");
      expect(titleOf("cleared")).toBe("the message that stays");
      expect(titleOf("empty")).toBeUndefined();
    } finally {
      await harness.close();
    }
  }, 30_000);
});
