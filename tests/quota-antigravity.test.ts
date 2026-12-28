/**
 * The Antigravity section of the combined quota (src/quota/antigravity.ts).
 *
 * Nothing here starts the real CLI: the spawn is answered without a process,
 * and the stopped read reads the clock through fake timers. The load-bearing
 * facts are two — the usage run must not be able to open a browser, and a run
 * that failed to sign in stops the read instead of being re-asked (2026-12-28:
 * a tab a minute for as long as the stored login stayed expired and Google
 * unreachable).
 */

import { EventEmitter } from "node:events";
import {
  accessSync,
  constants,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";

import {
  antigravityUsageStats,
  ANTIGRAVITY_TTL_MS,
  parseAntigravityUsage,
  queryAntigravityUsage,
  resetAntigravityCacheForTests,
  setAntigravityQueryForTests,
  type AntigravityQueryResult,
  type AntigravityRunOutcome,
} from "../src/quota/antigravity.js";

const spawnMock = vi.hoisted(() => vi.fn());

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, spawn: spawnMock };
});

interface SpawnOptions {
  env: Record<string, string | undefined>;
  cwd: string;
  stdio: unknown;
  detached: boolean;
}

interface Spawned {
  command: string;
  args: string[];
  options: SpawnOptions;
  child: FakeChild;
}

/** The child the CLI run gets: real streams on an emitter, so `close` and `error` are the test's to emit. */
class FakeChild extends EventEmitter {
  pid = 4242;
  stdout = new PassThrough();
  stderr = new PassThrough();
}

const spawned: Spawned[] = [];
/** `process.kill` as the runs see it: a fake child's pid names no real process group. */
let kill: Mock<typeof process.kill>;

beforeEach(() => {
  spawned.length = 0;
  spawnMock.mockReset();
  spawnMock.mockImplementation((command: string, args: string[], options: SpawnOptions) => {
    const child = new FakeChild();
    spawned.push({ command, args, options, child });
    return child;
  });
  kill = vi.spyOn(process, "kill").mockReturnValue(true);
  resetAntigravityCacheForTests();
  setAntigravityQueryForTests(null);
});

afterEach(() => {
  resetAntigravityCacheForTests();
  setAntigravityQueryForTests(null);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

/** Answer the run that was started last: its output, then its exit. */
function exit(stdout: string, code: number | null, stderr = ""): void {
  const { child } = spawned.at(-1)!;
  if (stderr) child.stderr.write(stderr);
  if (stdout) child.stdout.write(stdout);
  child.emit("close", code, null);
}

// The CLI's answer to `-p /usage --output-format json` (1.5.21), trimmed to
// what the parse reads.
const USAGE_JSON = JSON.stringify({
  conversation_id: "",
  status: "SUCCESS",
  response: "Gemini Models\tWeekly Limit Remaining\t51%\t2026-12-29T11:49:04Z",
  num_turns: 0,
  usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
  command: {
    name: "usage",
    data: {
      description: "Within each group, models share a weekly limit and a 5-hour limit.",
      groups: [
        {
          name: "Gemini Models",
          description: "Models within this group: Gemini Neon, Gemini Carbon",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.514613151550293,
              reset_time: "2026-12-29T11:49:04Z",
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 1,
            },
          ],
        },
        { name: "Empty", buckets: [] },
      ],
    },
  },
});

// Signed in and offline (1.5.21, 2026-12-28): the command itself failed.
const OFFLINE_ERROR =
  "error: /usage failed: retrieving quota summary: failed to get load code assist response: " +
  'Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": ' +
  "proxyconnect tcp: dial tcp 127.0.0.1:9: connect: connection refused";
const OFFLINE_JSON = JSON.stringify({
  conversation_id: "",
  status: "ERROR",
  response: "",
  error: OFFLINE_ERROR.slice("error: ".length),
  duration_seconds: "",
  num_turns: 0,
  usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
  finished_reason: "error",
});

describe("parseAntigravityUsage", () => {
  it("reads the usage command's groups — usage is what was spent, the label by window", () => {
    expect(parseAntigravityUsage(USAGE_JSON)).toEqual({
      kind: "success",
      groups: [
        {
          name: "Gemini Models",
          description: "Models within this group: Gemini Neon, Gemini Carbon",
          buckets: [
            {
              id: "gemini-weekly",
              window: "weekly",
              label: "Week",
              usagePercent: (1 - 0.514613151550293) * 100,
              resetsAt: Date.parse("2026-12-29T11:49:04Z"),
            },
            { id: "gemini-5h", window: "5h", label: "5h", usagePercent: 0, resetsAt: undefined },
          ],
        },
      ],
    });
  });

  it("answers null for anything that is not the usage command's answer", () => {
    // a model's reply (a CLI too old to run slash commands headless), a
    // command's own error, junk
    expect(
      parseAntigravityUsage(JSON.stringify({ response: "Hello!", command: { name: "chat" } })),
    ).toBeNull();
    expect(parseAntigravityUsage(OFFLINE_JSON)).toBeNull();
    expect(
      parseAntigravityUsage(JSON.stringify({ command: { name: "usage", data: {} } })),
    ).toBeNull();
    expect(parseAntigravityUsage("")).toBeNull();
  });
});

describe("queryAntigravityUsage", () => {
  let home: string;
  beforeEach(() => {
    // The browser stand-ins are written under the ZCode home: a scratch one.
    home = mkdtempSync(path.join(tmpdir(), "zcode-acp-agy-"));
    vi.stubEnv("ZCODE_HOME", home);
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  it.skipIf(process.platform === "win32")(
    "runs the CLI's usage command headless, with browser openers that open nothing first on PATH",
    async () => {
      // Skipped on Windows: no stand-ins are written there (withoutBrowser in the module).
      const run = queryAntigravityUsage({ env: { PATH: "/usr/bin:/bin" } });
      await vi.waitFor(() => expect(spawned).toHaveLength(1));
      const [{ command, args, options }] = spawned;
      expect(command).toBe("agy");
      expect(args).toEqual(["-p", "/usage", "--print-timeout", "20s", "--output-format", "json"]);
      // the home dir, no terminal of its own, its own process group
      expect(options).toMatchObject({
        cwd: homedir(),
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
      });
      // The CLI opens its browser with a bare `open` (macOS) / `xdg-open`
      // (Linux) resolved on PATH: executables that exit at once come first,
      // and the rest of PATH is untouched.
      const dir = path.join(home, "v2", "agy-no-browser");
      expect(options.env.PATH).toBe(`${dir}:/usr/bin:/bin`);
      expect(readdirSync(dir).sort()).toEqual(["open", "xdg-open"]);
      for (const opener of ["open", "xdg-open"]) {
        const file = path.join(dir, opener);
        expect(readFileSync(file, "utf8")).toMatch(/^#!\/bin\/sh\n.*\nexit 0\n$/);
        expect(() => accessSync(file, constants.X_OK)).not.toThrow();
      }
      exit(USAGE_JSON, 0);
      expect(await run).toMatchObject({ kind: "success" });

      // The next run finds them written and starts the same way.
      const again = queryAntigravityUsage({ env: { PATH: "/usr/bin:/bin" } });
      await vi.waitFor(() => expect(spawned).toHaveLength(2));
      expect(spawned[1].options.env.PATH).toBe(`${dir}:/usr/bin:/bin`);
      expect(readdirSync(dir).sort()).toEqual(["open", "xdg-open"]);
      exit(USAGE_JSON, 0);
      expect(await again).toMatchObject({ kind: "success" });
    },
  );

  it.skipIf(process.platform === "win32")(
    "a home the stand-ins cannot be written to leaves PATH alone — the run goes on",
    async () => {
      const blocker = path.join(home, "not-a-directory");
      writeFileSync(blocker, "");
      vi.stubEnv("ZCODE_HOME", path.join(blocker, ".zcode"));
      const run = queryAntigravityUsage({ env: { PATH: "/usr/bin:/bin" } });
      await vi.waitFor(() => expect(spawned).toHaveLength(1));
      expect(spawned[0].options.env.PATH).toBe("/usr/bin:/bin");
      exit(USAGE_JSON, 0);
      expect(await run).toMatchObject({ kind: "success" });
    },
  );

  it("the login check: a run the CLI ends with 'authentication required' is signed out", async () => {
    const run = queryAntigravityUsage({ env: {} });
    await vi.waitFor(() => expect(spawned).toHaveLength(1));
    exit("", 1, "Error: authentication required. Run 'agy' to log in, then retry.\n");
    expect(await run).toEqual({ kind: "signed_out" });
  });

  it("a run that starts an interactive login is ended at once, its process group killed", async () => {
    const run = queryAntigravityUsage({ env: {} });
    await vi.waitFor(() => expect(spawned).toHaveLength(1));
    // What the CLI prints once its silent auth failed (1.5.21) — it then
    // waits a minute for a human to sign in. No exit follows this write.
    spawned[0].child.stderr.write(
      "Authentication required. Please visit the URL to log in:\n" +
        "  https://accounts.google.com/o/oauth2/auth?client_id=…\n\n" +
        "Waiting for authentication (timeout 60s)...\n",
    );
    expect(await run).toEqual({ kind: "signed_out" });
    expect(kill).toHaveBeenCalledWith(-4242, "SIGKILL");
  });

  it("any other failure is `unavailable` — signed in and offline, a non-answer, a CLI that never answered", async () => {
    const offline = queryAntigravityUsage({ env: {} });
    await vi.waitFor(() => expect(spawned).toHaveLength(1));
    exit(OFFLINE_JSON, 1, `${OFFLINE_ERROR}\n`);
    expect(await offline).toEqual({ kind: "unavailable" });

    const nonAnswer = queryAntigravityUsage({ env: {} });
    await vi.waitFor(() => expect(spawned).toHaveLength(2));
    exit("Hello! How can I help?", 0);
    expect(await nonAnswer).toEqual({ kind: "unavailable" });

    const hung = queryAntigravityUsage({ env: {}, timeoutMs: 20 });
    await vi.waitFor(() => expect(spawned).toHaveLength(3));
    expect(await hung).toEqual({ kind: "unavailable" });
  });

  it("a missing CLI is `not_configured`", async () => {
    const missing = queryAntigravityUsage({ env: {} });
    await vi.waitFor(() => expect(spawned).toHaveLength(1));
    spawned[0].child.emit(
      "error",
      Object.assign(new Error("spawn agy ENOENT"), { code: "ENOENT" }),
    );
    expect(await missing).toEqual({ kind: "not_configured" });
  });
});

describe("antigravityUsageStats", () => {
  const MINUTE = 60_000;
  const T0 = Date.parse("2026-12-28T10:00:00Z");
  const unavailable: AntigravityQueryResult = { kind: "unavailable" };
  const success: AntigravityQueryResult = { kind: "success", groups: [] };
  const notConfigured: AntigravityQueryResult = { kind: "not_configured" };
  const signedOut: AntigravityRunOutcome = { kind: "signed_out" };
  let query: Mock<() => Promise<AntigravityRunOutcome>>;

  /** Move the clock, then ask. */
  const askAt = async (ms: number): Promise<AntigravityQueryResult> => {
    vi.setSystemTime(T0 + ms);
    return antigravityUsageStats();
  };
  const minutes = (n: number): number => n * MINUTE;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
    query = vi.fn<() => Promise<AntigravityRunOutcome>>().mockResolvedValue(signedOut);
    setAntigravityQueryForTests(query);
  });

  it("stops the read once the login check failed: no run for 30 minutes, then the next check", async () => {
    expect(await askAt(0)).toEqual(unavailable); // served as `unavailable`, never as itself
    for (const minute of [1, 10, 29]) expect(await askAt(minutes(minute))).toEqual(unavailable);
    expect(query).toHaveBeenCalledTimes(1); // stopped: nothing started

    expect(await askAt(minutes(30))).toEqual(unavailable);
    expect(query).toHaveBeenCalledTimes(2); // the next check — still signed out
    expect(await askAt(minutes(59))).toEqual(unavailable);
    expect(query).toHaveBeenCalledTimes(2);
    expect(await askAt(minutes(60))).toEqual(unavailable);
    expect(query).toHaveBeenCalledTimes(3);
  });

  it("resumes the default re-ask once a check finds another failure", async () => {
    query.mockResolvedValueOnce(signedOut).mockResolvedValue(unavailable);
    expect(await askAt(0)).toEqual(unavailable);
    expect(await askAt(minutes(30))).toEqual(unavailable);
    // not a login problem: the default re-ask is back (30 s)
    expect(await askAt(minutes(30) + 10_000)).toEqual(unavailable);
    expect(query).toHaveBeenCalledTimes(2);
    expect(await askAt(minutes(30) + 31_000)).toEqual(unavailable);
    expect(query).toHaveBeenCalledTimes(3);
  });

  it("keeps the default 30 s re-ask for `unavailable` and `not_configured` alike", async () => {
    query.mockResolvedValue(unavailable);
    expect(await askAt(0)).toEqual(unavailable);
    expect(await askAt(10_000)).toEqual(unavailable);
    expect(query).toHaveBeenCalledTimes(1);
    expect(await askAt(31_000)).toEqual(unavailable);
    expect(query).toHaveBeenCalledTimes(2);

    resetAntigravityCacheForTests();
    setAntigravityQueryForTests(query);
    query.mockResolvedValue(notConfigured);
    expect(await askAt(0)).toEqual(notConfigured);
    expect(await askAt(10_000)).toEqual(notConfigured);
    expect(query).toHaveBeenCalledTimes(3);
    expect(await askAt(31_000)).toEqual(notConfigured);
    expect(query).toHaveBeenCalledTimes(4);
  });

  it("a success stands its TTL and leaves nothing stopped", async () => {
    query.mockResolvedValueOnce(success);
    expect(await askAt(0)).toEqual(success);
    expect(await askAt(ANTIGRAVITY_TTL_MS - MINUTE)).toEqual(success);
    expect(query).toHaveBeenCalledTimes(1);

    // aged out, and now the CLI cannot sign in
    expect(await askAt(ANTIGRAVITY_TTL_MS)).toEqual(unavailable);
    expect(await askAt(ANTIGRAVITY_TTL_MS + minutes(29))).toEqual(unavailable);
    expect(query).toHaveBeenCalledTimes(2);
  });

  it("runs one query at a time for every asker", async () => {
    query.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve(success), 5)));
    const answers = await Promise.all([antigravityUsageStats(), antigravityUsageStats()]);
    expect(query).toHaveBeenCalledTimes(1);
    expect(answers).toEqual([success, success]);
  });

  it("forgets the stop with the cache", async () => {
    expect(await askAt(0)).toEqual(unavailable);
    resetAntigravityCacheForTests();
    setAntigravityQueryForTests(query);
    expect(await askAt(0)).toEqual(unavailable);
    expect(query).toHaveBeenCalledTimes(2);
  });
});
