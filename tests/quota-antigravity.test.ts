/**
 * Antigravity quota tests — the headless `/usage` answer's parse, the
 * failure kinds, and the section's own cache (it must not ride the sweep's).
 */

import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  ANTIGRAVITY_TTL_MS,
  ANTIGRAVITY_WAIT_MS,
  antigravityUsageStats,
  parseAntigravityUsage,
  queryAntigravityUsage,
  resetAntigravityCacheForTests,
  setAntigravityQueryForTests,
  type AntigravityBucket,
  type AntigravityGroup,
  type AntigravityQueryResult,
} from "../src/quota/antigravity.js";
import { formatAgyDockSegment } from "../src/quota/format.js";

/** The CLI's answer on 1.5.21 (2026-12-04), field for field. */
const LIVE_ANSWER = {
  conversation_id: "",
  status: "SUCCESS",
  response: "Gemini Models\tWeekly Limit Remaining\t86%\t2026-12-10T13:12:31Z\n",
  duration_seconds: 0,
  num_turns: 0,
  usage: {
    input_tokens: 0,
    output_tokens: 0,
    thinking_tokens: 0,
    cache_read_tokens: 0,
    total_tokens: 0,
  },
  command: {
    name: "usage",
    data: {
      description: "Within each group, models share a weekly limit.",
      groups: [
        {
          name: "Gemini Models",
          description: "Models within this group: Gemini 4 Hydrogen",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              description:
                "You have used some of your weekly limit, it will fully refresh in 5 days, 23 hours.",
              window: "weekly",
              remaining_fraction: 0.8619136214256287,
              reset_time: "2026-12-10T13:12:31Z",
            },
          ],
        },
      ],
    },
  },
};

const usageAnswer = (groups: unknown[]): string =>
  JSON.stringify({ command: { name: "usage", data: { groups } } });

describe("parseAntigravityUsage", () => {
  it("reads the CLI's live answer: the group, its models, and the used percent behind the remaining fraction", () => {
    const result = parseAntigravityUsage(JSON.stringify(LIVE_ANSWER));
    if (!result || result.kind !== "success") throw new Error("expected a success");
    expect(result.groups).toHaveLength(1);
    const [group] = result.groups;
    expect(group.name).toBe("Gemini Models");
    expect(group.description).toBe("Models within this group: Gemini 4 Hydrogen");
    expect(group.buckets).toEqual([
      {
        id: "gemini-weekly",
        window: "weekly",
        label: "Week",
        usagePercent: expect.any(Number),
        resetsAt: Date.parse("2026-12-10T13:12:31Z"),
      },
    ]);
    // 86.19% remaining reads as 13.81% used — the bars show usage.
    expect(group.buckets[0]!.usagePercent).toBeCloseTo(13.8086, 4);
  });

  it("keeps the upstream's name for a window it has not shown before", () => {
    expect(
      parseAntigravityUsage(
        usageAnswer([
          {
            name: "Gemini Models",
            buckets: [
              {
                id: "gemini-daily",
                name: "Daily Limit Remaining",
                window: "daily",
                remaining_fraction: 0.5,
              },
            ],
          },
        ]),
      ),
    ).toEqual({
      kind: "success",
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            {
              id: "gemini-daily",
              window: "daily",
              label: "Daily Limit Remaining",
              usagePercent: 50,
            },
          ],
        },
      ],
    });
  });

  it("passes every group through (live 1.5.2x shape); the 5h window reads in the card's vocabulary", () => {
    const result = parseAntigravityUsage(
      usageAnswer([
        {
          name: "Gemini Models",
          description: "Models within this group: Gemini 4 Neon, Gemini 4 Carbon",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.9878664016723633,
              reset_time: "2026-12-13T07:45:51Z",
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 1,
              reset_time: "2026-12-07T10:42:58Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          description: "Models within this group: Claude Opus 5.5, Claude Sonnet 5.5",
          buckets: [
            {
              id: "3p-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 1,
              reset_time: "1970-01-01T00:00:00Z",
            },
            {
              id: "3p-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 1,
              reset_time: "1970-01-01T00:00:00Z",
            },
          ],
        },
      ]),
    );
    if (!result || result.kind !== "success") throw new Error("expected a success");
    // Group selection is the clients' business — the wire keeps every group.
    expect(result.groups.map((g) => g.name)).toEqual(["Gemini Models", "Claude and GPT models"]);
    expect(result.groups[0]!.buckets.map((b) => b.label)).toEqual(["Week", "5h"]);
  });

  it("drops what it cannot read and clamps the fraction", () => {
    expect(
      parseAntigravityUsage(
        usageAnswer([
          {
            name: "Gemini Models",
            buckets: [
              { id: "over", window: "weekly", remaining_fraction: 1.5 },
              { id: "nofraction", window: "weekly" },
              { id: "text", window: "weekly", remaining_fraction: "0.5" },
              "junk",
            ],
          },
          { name: "Empty", buckets: [] },
          { buckets: [{ id: "noname", remaining_fraction: 0.1 }] },
          "junk",
        ]),
      ),
    ).toEqual({
      kind: "success",
      groups: [
        {
          name: "Gemini Models",
          buckets: [{ id: "over", window: "weekly", label: "Week", usagePercent: 0 }],
        },
      ],
    });
  });

  it("is null for anything that is not the usage command's answer", () => {
    // A model's reply (a CLI too old for the headless command), a login
    // prompt, another command, no output at all.
    for (const out of [
      '{"status":"SUCCESS","response":"Sure, here is your usage.","num_turns":1}',
      "Open https://antigravity.google.com and look for the code.",
      '{"command":{"name":"models","data":{}}}',
      usageAnswer([{ name: "No Buckets", buckets: [] }]),
      "",
      "not json",
    ]) {
      expect(parseAntigravityUsage(out)).toBeNull();
    }
  });
});

/** A stand-in for `agy`: records its argv, then behaves as `FAKE_AGY_MODE` says. */
const FAKE_CLI = `#!/bin/sh
printf '%s\\n' "$@" > "$FAKE_AGY_ARGS"
# Whether the query left this process a controlling terminal (meaningful
# when vitest itself runs in one — a bridge's own case).
if ( : < /dev/tty ) 2>/dev/null; then echo tty > "$FAKE_AGY_ARGS.tty"; else echo no-tty > "$FAKE_AGY_ARGS.tty"; fi
case "$FAKE_AGY_MODE" in
  hang)
    echo $$ > "$FAKE_AGY_PID"
    exec sleep 30
    ;;
  fail)
    echo "not logged in" >&2
    exit 1
    ;;
  model)
    echo '{"status":"SUCCESS","response":"Sure, here is your usage.","num_turns":1}'
    ;;
  *)
    printf '%s\\n' "$FAKE_AGY_OUT"
    ;;
esac
`;

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Poll `cond` on real timers until it holds. */
async function until(cond: () => boolean, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe("queryAntigravityUsage", () => {
  let dir: string;
  let command: string;
  let configFile: string;
  const scriptEnv: Record<string, string> = {};
  const savedXdg = process.env.XDG_CONFIG_HOME;

  const writeEngineConfig = (): void => {
    writeFileSync(
      configFile,
      JSON.stringify({ backends: { antigravity: { command, env: scriptEnv } } }),
    );
  };

  beforeEach(() => {
    resetAntigravityCacheForTests();
    dir = mkdtempSync(path.join(tmpdir(), "zcode-antigravity-quota-"));
    command = path.join(dir, "fake-agy");
    writeFileSync(command, FAKE_CLI);
    chmodSync(command, 0o755);
    // The engine's launch line is the user config's, read live.
    const xdg = path.join(dir, "xdg");
    mkdirSync(path.join(xdg, "zcode-acp"), { recursive: true });
    configFile = path.join(xdg, "zcode-acp", "config.json");
    for (const key of Object.keys(scriptEnv)) delete scriptEnv[key];
    Object.assign(scriptEnv, {
      FAKE_AGY_ARGS: path.join(dir, "argv"),
      FAKE_AGY_OUT: JSON.stringify(LIVE_ANSWER),
    });
    writeEngineConfig();
    process.env.XDG_CONFIG_HOME = xdg;
  });

  afterEach(() => {
    if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = savedXdg;
    rmSync(dir, { recursive: true, force: true });
  });

  // The script's behaviour rides its environment, which rides the config.
  const query = (mode: string, timeoutMs?: number): Promise<AntigravityQueryResult> => {
    scriptEnv["FAKE_AGY_MODE"] = mode;
    writeEngineConfig();
    return queryAntigravityUsage({ env: { PATH: process.env.PATH ?? "" }, timeoutMs });
  };

  it("runs the engine's CLI headless, with the profile's environment, and reads its answer", async () => {
    await expect(query("ok")).resolves.toMatchObject({
      kind: "success",
      groups: [{ name: "Gemini Models", buckets: [{ id: "gemini-weekly", label: "Week" }] }],
    });
    expect(readFileSync(path.join(dir, "argv"), "utf8")).toBe(
      "-p\n/usage\n--print-timeout\n20s\n--output-format\njson\n",
    );
    // Not logged in, the real CLI's print mode only refuses an interactive
    // login when it has no terminal to run one on.
    expect(readFileSync(path.join(dir, "argv.tty"), "utf8")).toBe("no-tty\n");
  });

  it("is not_configured when the engine's CLI is not installed", async () => {
    command = path.join(dir, "no-such-agy");
    await expect(query("ok")).resolves.toEqual({ kind: "not_configured" });
  });

  it("is unavailable when the CLI fails, or answers the way a model would", async () => {
    await expect(query("fail")).resolves.toEqual({ kind: "unavailable" });
    // A CLI too old for the headless command: the prompt reached the model.
    await expect(query("model")).resolves.toEqual({ kind: "unavailable" });
  });

  it("gives up on a hung CLI at the deadline and kills its whole process group", async () => {
    scriptEnv["FAKE_AGY_PID"] = path.join(dir, "pid");
    const started = Date.now();
    await expect(query("hang", 1_000)).resolves.toEqual({ kind: "unavailable" });
    expect(Date.now() - started).toBeLessThan(10_000);
    const pid = Number(readFileSync(path.join(dir, "pid"), "utf8"));
    // The script became `sleep 30`; the group kill takes it too.
    await until(() => !isAlive(pid));
  });
});

describe("antigravityUsageStats cache", () => {
  const GOOD: AntigravityQueryResult = {
    kind: "success",
    groups: [
      {
        name: "Gemini Models",
        buckets: [{ id: "gemini-weekly", window: "weekly", label: "Week", usagePercent: 14 }],
      },
    ],
  };
  const FRESH: AntigravityQueryResult = {
    kind: "success",
    groups: [
      {
        name: "Gemini Models",
        buckets: [{ id: "gemini-weekly", window: "weekly", label: "Week", usagePercent: 15 }],
      },
    ],
  };
  const BAD: AntigravityQueryResult = { kind: "unavailable" };
  let calls: number;
  // One resolver per query that got no scripted answer.
  let pending: Array<(result: AntigravityQueryResult) => void> = [];
  let scripted: AntigravityQueryResult[] = [];

  beforeEach(() => {
    vi.useFakeTimers();
    calls = 0;
    pending = [];
    scripted = [];
    resetAntigravityCacheForTests();
    setAntigravityQueryForTests(() => {
      calls++;
      const next = scripted.shift();
      return next
        ? Promise.resolve(next)
        : new Promise<AntigravityQueryResult>((resolve) => pending.push(resolve));
    });
  });

  afterEach(() => {
    setAntigravityQueryForTests(null);
    vi.useRealTimers();
  });

  /** Let a background refresh land. */
  const settle = (): Promise<void> => vi.advanceTimersByTimeAsync(0);
  const minutesLater = (minutes: number): void => {
    vi.setSystemTime(Date.now() + minutes * 60_000);
  };

  it("asks the CLI once and answers from the cache until the TTL has passed", async () => {
    scripted.push(GOOD);
    await expect(antigravityUsageStats()).resolves.toEqual(GOOD);
    minutesLater(ANTIGRAVITY_TTL_MS / 60_000 - 1);
    await expect(antigravityUsageStats()).resolves.toEqual(GOOD);
    expect(calls).toBe(1);
  });

  it("makes a requester that finds the answer aged wait for a new one — once", async () => {
    scripted.push(GOOD);
    await antigravityUsageStats();
    minutesLater(ANTIGRAVITY_TTL_MS / 60_000);
    // Not the aged answer: the card is read on demand and nothing polls for
    // a later update, so that one would stay on screen until the next open.
    const aged = antigravityUsageStats();
    let answered = false;
    void aged.then(() => {
      answered = true;
    });
    await settle();
    expect(answered).toBe(false);
    expect(calls).toBe(2);
    // A caller arriving while that query runs starts no third one.
    const joined = antigravityUsageStats();
    expect(calls).toBe(2);
    pending[0]!(FRESH);
    await expect(aged).resolves.toEqual(FRESH);
    await expect(joined).resolves.toEqual(FRESH);
  });

  it("believes an answer that carries nothing for half a minute only", async () => {
    scripted.push(BAD, GOOD);
    await expect(antigravityUsageStats()).resolves.toEqual(BAD);
    vi.setSystemTime(Date.now() + 20_000);
    await expect(antigravityUsageStats()).resolves.toEqual(BAD);
    expect(calls).toBe(1);
    vi.setSystemTime(Date.now() + 15_000);
    await expect(antigravityUsageStats()).resolves.toEqual(GOOD);
    expect(calls).toBe(2);
  });

  it("re-asks soon for a missing CLI too — it may just have been installed", async () => {
    scripted.push({ kind: "not_configured" }, GOOD);
    await expect(antigravityUsageStats()).resolves.toEqual({ kind: "not_configured" });
    vi.setSystemTime(Date.now() + 31_000);
    await expect(antigravityUsageStats()).resolves.toEqual(GOOD);
    expect(calls).toBe(2);
  });

  it("waits for the first query, and never longer than the bound", async () => {
    const first = antigravityUsageStats();
    await vi.advanceTimersByTimeAsync(ANTIGRAVITY_WAIT_MS);
    await expect(first).resolves.toEqual({ kind: "unavailable" });
    // The query was not abandoned: it fills the cache when it lands.
    pending[0]!(GOOD);
    await settle();
    await expect(antigravityUsageStats()).resolves.toEqual(GOOD);
    expect(calls).toBe(1);
  });

  it("gives a requester the previous answer, not `unavailable`, when the query outwaits the bound", async () => {
    scripted.push(GOOD);
    await antigravityUsageStats();
    minutesLater(ANTIGRAVITY_TTL_MS / 60_000);
    const waiting = antigravityUsageStats();
    await vi.advanceTimersByTimeAsync(ANTIGRAVITY_WAIT_MS);
    await expect(waiting).resolves.toEqual(GOOD);
    // The query was not abandoned: its answer is what the next requester reads.
    pending[0]!(FRESH);
    await settle();
    await expect(antigravityUsageStats()).resolves.toEqual(FRESH);
    expect(calls).toBe(2);
  });

  it("callers arriving while the first query runs share it", async () => {
    const a = antigravityUsageStats();
    const b = antigravityUsageStats();
    expect(calls).toBe(1);
    pending[0]!(GOOD);
    await expect(a).resolves.toEqual(GOOD);
    await expect(b).resolves.toEqual(GOOD);
  });

  it("a query that throws reads as a failure, not a broken sweep", async () => {
    setAntigravityQueryForTests(async () => {
      calls++;
      throw new Error("spawn exploded");
    });
    await expect(antigravityUsageStats()).resolves.toEqual({ kind: "unavailable" });
    vi.setSystemTime(Date.now() + 31_000);
    await expect(antigravityUsageStats()).resolves.toEqual({ kind: "unavailable" });
    expect(calls).toBe(2);
  });
});

describe("ANTIGRAVITY_TTL_MS", () => {
  it("is long — the limits are weekly windows, and each new answer is a process start", () => {
    expect(ANTIGRAVITY_TTL_MS).toBeGreaterThanOrEqual(15 * 60_000);
  });
});

describe("formatAgyDockSegment", () => {
  // The dock stamps are LOCAL-time strings; derive the expected one from the
  // same epoch so the assertion holds in any timezone.
  const localStamp = (epochMs: number, kind: "date" | "clock"): string => {
    const d = new Date(epochMs);
    const p = (n: number): string => String(n).padStart(2, "0");
    return kind === "date"
      ? `${p(d.getMonth() + 1)}-${p(d.getDate())}`
      : `${p(d.getHours())}:${p(d.getMinutes())}`;
  };

  const bucket = (over: Partial<AntigravityBucket>): AntigravityBucket => ({
    id: "gemini-weekly",
    window: "weekly",
    label: "Week",
    usagePercent: 0,
    ...over,
  });
  const success = (groups: AntigravityGroup[]): AntigravityQueryResult => ({
    kind: "success",
    groups,
  });

  it("renders the first group's weekly window as `agy NN% MM-DD`, one-decimal percent", () => {
    const resetsAt = Date.parse("2026-12-13T07:45:51Z");
    expect(
      formatAgyDockSegment(
        success([
          { name: "Gemini Models", buckets: [bucket({ usagePercent: 13.8086, resetsAt })] },
        ]),
      ),
    ).toBe(`agy 13.8% ${localStamp(resetsAt, "date")}`);
  });

  it("prefers the weekly bucket over the 5h one", () => {
    const weekly = bucket({ usagePercent: 13.8, resetsAt: Date.parse("2026-12-13T07:45:51Z") });
    const fiveHour = bucket({
      id: "gemini-5h",
      window: "5h",
      label: "5h",
      usagePercent: 4,
      resetsAt: Date.parse("2026-12-07T10:42:58Z"),
    });
    expect(
      formatAgyDockSegment(success([{ name: "Gemini Models", buckets: [fiveHour, weekly] }])),
    ).toBe(`agy 13.8% ${localStamp(weekly.resetsAt!, "date")}`);
  });

  it("falls back to the first bucket with a clock stamp when there is no weekly window", () => {
    const resetsAt = Date.parse("2026-12-07T10:42:58Z");
    expect(
      formatAgyDockSegment(
        success([
          {
            name: "Gemini Models",
            buckets: [
              bucket({ id: "gemini-5h", window: "5h", label: "5h", usagePercent: 4, resetsAt }),
            ],
          },
        ]),
      ),
    ).toBe(`agy 4% ${localStamp(resetsAt, "clock")}`);
  });

  it("is null for the non-success kinds and answers without buckets", () => {
    expect(formatAgyDockSegment({ kind: "not_configured" })).toBeNull();
    expect(formatAgyDockSegment({ kind: "unavailable" })).toBeNull();
    expect(formatAgyDockSegment(success([]))).toBeNull();
    expect(formatAgyDockSegment(success([{ name: "Gemini Models", buckets: [] }]))).toBeNull();
  });
});
