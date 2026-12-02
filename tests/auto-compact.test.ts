/**
 * auto-compact.ts tests — threshold parsing and the maybeAutoCompact trigger.
 *
 * The threshold reader is a pure function exercised directly. maybeAutoCompact
 * is tested with a mock backend (fake `request` returning canned projections)
 * and a mocked `compact` module so we verify the *decision* to compact without
 * running the full session/compact → waitForTurnIdle flow.
 */

import type * as acp from "@agentclientprotocol/sdk/unstable";
import {} from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ZcodeAcpServer } from "../src/server.js";
import type { ZcodeResponse } from "../src/backend/types.js";

// --- mock compact so maybeAutoCompact's compact() call is observable ---

const compactMock = vi.fn();
vi.mock("../src/handlers/extensions.js", () => ({
  compact: (...args: unknown[]) => compactMock(...args),
}));

// --- spy pushSettled so the §5.2 completion push is observable without the
// WeCom send machinery (send mechanics live in push-if-offline.test.ts) ---

const pushSettledMock = vi.fn();
vi.mock("../src/push/push.js", async (orig) => {
  const actual = await orig<typeof import("../src/push/push.js")>();
  return { ...actual, pushSettled: (...args: unknown[]) => pushSettledMock(...args) };
});

// Import AFTER mocks are registered.
import {
  AUTO_COMPACT_MIN_THRESHOLD,
  autoCompactSuppressed,
  backendMidTurnTrigger,
  judgeCompaction,
  maybeAutoCompact,
  runAutoCompactDetached,
  warnAutoCompactThreshold,
} from "../src/config/auto-compact.js";
import { messages } from "../src/i18n.js";

/** Mock AgentContext that records notify calls (sendTextChunk + emitInitialUsage). */
function mockContext(notifySpy?: ReturnType<typeof vi.fn>): acp.AgentContext {
  return {
    notify: notifySpy ?? vi.fn().mockResolvedValue(undefined),
  } as unknown as acp.AgentContext;
}

/** Extract text payloads from all agent_message_chunk notifies. */

/** A fake backend whose `request` returns canned responses by method. */
interface FakeBackend {
  request: ReturnType<typeof vi.fn>;
}

/** Build a server with a fake backend that returns the given projection. */
function makeServerWithProjection(contextUsed: number | null): {
  server: ZcodeAcpServer;
  backend: FakeBackend;
  compactCalls: typeof compactMock;
} {
  const backend: FakeBackend = {
    request: vi.fn(async (_id: number, method: string): Promise<ZcodeResponse> => {
      if (method === "session/read") {
        return {
          id: _id,
          result: {
            projection: contextUsed === null ? {} : { contextUsed, contextWindow: 200_000 },
          },
        };
      }
      return { id: _id, result: {} };
    }),
  };
  const server = new ZcodeAcpServer();
  // Inject the fake backend so ensureBackend() returns it.
  server.backend = backend as unknown as ZcodeAcpServer["backend"];
  compactMock.mockReset();
  compactMock.mockResolvedValue({});
  return { server, backend, compactCalls: compactMock };
}

// Pin the language: asserted status lines are English and fs is not mocked
// (a real zh ~/.zcode/v2/setting.json would flip them on a zh-locale machine).
beforeEach(() => {
  vi.stubEnv("ZCODE_ACP_LANG", "en");
  pushSettledMock.mockReset();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("auto-compact completion push (§5.2 settled kind: compact)", () => {
  it("pushes once on success, after the done chunk", async () => {
    process.env.ZCODE_ACP_AUTO_COMPACT_THRESHOLD = "100000";
    const { server } = makeServerWithProjection(150_000);
    await maybeAutoCompact(server, mockContext(), "acp_1", "zc_1");
    expect(pushSettledMock).toHaveBeenCalledTimes(1);
    expect(pushSettledMock).toHaveBeenCalledWith(
      server,
      expect.objectContaining({ kind: "compact", title: "auto-compact completed" }),
    );
  });

  it("pushes the backend-swallowed failure with a body", async () => {
    process.env.ZCODE_ACP_AUTO_COMPACT_THRESHOLD = "100000";
    const { server } = makeServerWithProjection(150_000);
    compactMock.mockResolvedValueOnce({ __compactFailed: true });
    await maybeAutoCompact(server, mockContext(), "acp_1", "zc_1");
    expect(pushSettledMock).toHaveBeenCalledWith(
      server,
      expect.objectContaining({
        kind: "compact",
        title: "auto-compact failed",
        body: expect.any(String),
      }),
    );
  });
});

describe("runAutoCompactDetached (single-flight)", () => {
  it("swallows a second arm while one compaction runs, and clears the flag on settle", async () => {
    process.env.ZCODE_ACP_AUTO_COMPACT_THRESHOLD = "100000";
    const { server, compactCalls } = makeServerWithProjection(150_000);
    let release!: (v: unknown) => void;
    const gate = new Promise((r) => (release = r));
    compactCalls.mockReset();
    compactCalls.mockReturnValue(gate.then(() => ({})));

    // Two arms while the first still runs — one compaction, flag held.
    void runAutoCompactDetached(server, mockContext(), "acp_1", "zc_1");
    void runAutoCompactDetached(server, mockContext(), "acp_1", "zc_1");
    await vi.waitFor(() => expect(compactCalls).toHaveBeenCalledTimes(1));
    expect(server.autoCompactInFlight.has("zc_1")).toBe(true);

    release({});
    await vi.waitFor(() => expect(server.autoCompactInFlight.has("zc_1")).toBe(false));

    // Flag cleared → a later arm runs again.
    compactCalls.mockResolvedValue({});
    void runAutoCompactDetached(server, mockContext(), "acp_1", "zc_1");
    await vi.waitFor(() => expect(compactCalls).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(server.autoCompactInFlight.has("zc_1")).toBe(false));
  });

  it("settles the promise it returns only once the session is free again", async () => {
    // V2 reads the in-flight flag as `running`, so a caller's idle-only
    // follow-up (the suggestions offer) chains on this promise.
    process.env.ZCODE_ACP_AUTO_COMPACT_THRESHOLD = "100000";
    const { server, compactCalls } = makeServerWithProjection(150_000);
    let release!: (v: unknown) => void;
    const gate = new Promise((r) => (release = r));
    compactCalls.mockReset();
    compactCalls.mockReturnValue(gate.then(() => ({})));

    let settled = false;
    const run = runAutoCompactDetached(server, mockContext(), "acp_1", "zc_1").then(() => {
      settled = true;
    });
    await vi.waitFor(() => expect(compactCalls).toHaveBeenCalledTimes(1));
    expect(settled).toBe(false);
    release({});
    await run;
    expect(server.autoCompactInFlight.has("zc_1")).toBe(false);

    // A swallowed arm settles with the running one.
    let second!: (v: unknown) => void;
    const held = new Promise((r) => (second = r));
    compactCalls.mockReturnValue(held.then(() => ({})));
    void runAutoCompactDetached(server, mockContext(), "acp_1", "zc_1");
    await vi.waitFor(() => expect(compactCalls).toHaveBeenCalledTimes(2));
    let swallowedSettled = false;
    const swallowed = runAutoCompactDetached(server, mockContext(), "acp_1", "zc_1").then(() => {
      swallowedSettled = true;
    });
    expect(compactCalls).toHaveBeenCalledTimes(2);
    second({});
    await swallowed;
    expect(swallowedSettled).toBe(true);
    expect(server.autoCompactInFlight.has("zc_1")).toBe(false);
  });
});

/** Text payloads of every agent_message_chunk a context received. */
function chunkTexts(notifySpy: ReturnType<typeof vi.fn>): string[] {
  return notifySpy.mock.calls
    .map(
      ([, params]) =>
        (params as { update?: { sessionUpdate?: string; content?: { text?: string } } }).update,
    )
    .filter((u) => u?.sessionUpdate === "agent_message_chunk")
    .map((u) => u!.content?.text ?? "");
}

const fmt = (n: number): string => n.toLocaleString();

describe("judgeCompaction", () => {
  it("is judged by the occupancy pair, never by the ack", () => {
    expect(judgeCompaction({})).toEqual({ kind: "unknown" });
    expect(judgeCompaction({ __preUsed: 150, __postUsed: 40 })).toEqual({
      kind: "shrunk",
      before: 150,
      after: 40,
    });
    expect(judgeCompaction({ __preUsed: 150, __postUsed: 150 })).toEqual({
      kind: "notShrunk",
      used: 150,
    });
    expect(judgeCompaction({ __compactFailed: true, __preUsed: 150, __postUsed: 40 })).toEqual({
      kind: "failed",
    });
    expect(judgeCompaction({ __lockTimeout: true, __compactFailed: true })).toEqual({
      kind: "timeout",
    });
  });
});

describe("maybeAutoCompact verdict reporting", () => {
  let notify: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    process.env.ZCODE_ACP_AUTO_COMPACT_THRESHOLD = "100000";
    notify = vi.fn().mockResolvedValue(undefined);
  });

  const texts = (): string[] => chunkTexts(notify);

  it("reports before → after when the occupancy dropped", async () => {
    const { server } = makeServerWithProjection(150_000);
    compactMock.mockResolvedValueOnce({ __preUsed: 150_000, __postUsed: 40_000 });
    await maybeAutoCompact(server, mockContext(notify), "acp_1", "zc_1");
    expect(texts()).toContain(messages().autoCompactDoneWithUsage(fmt(150_000), fmt(40_000)));
    expect(pushSettledMock).toHaveBeenCalledWith(
      server,
      expect.objectContaining({ kind: "compact", title: "auto-compact completed" }),
    );
  });

  it("keeps the plain done line when no occupancy reading is available", async () => {
    const { server } = makeServerWithProjection(150_000);
    await maybeAutoCompact(server, mockContext(notify), "acp_1", "zc_1");
    expect(texts()).toContain(messages().autoCompactDone);
  });

  it("never reports a compaction that left the context as large as a success", async () => {
    const { server } = makeServerWithProjection(150_000);
    compactMock.mockResolvedValueOnce({ __preUsed: 150_000, __postUsed: 150_000 });
    await maybeAutoCompact(server, mockContext(notify), "acp_1", "zc_1");
    expect(texts().some((t) => t.includes("✓ auto-compact"))).toBe(false);
    expect(texts().some((t) => t.startsWith(messages().autoCompactNotShrunk(fmt(150_000))))).toBe(
      true,
    );
    expect(
      texts().some((t) => t.includes(messages().autoCompactAboveThreshold(fmt(100_000)))),
    ).toBe(true);
    expect(pushSettledMock).toHaveBeenCalledWith(
      server,
      expect.objectContaining({
        kind: "compact",
        title: "auto-compact left context unchanged",
      }),
    );
  });

  it("adds the raise-the-threshold hint when the compaction lands above the threshold", async () => {
    const { server } = makeServerWithProjection(250_000);
    compactMock.mockResolvedValueOnce({ __preUsed: 250_000, __postUsed: 120_000 });
    await maybeAutoCompact(server, mockContext(notify), "acp_1", "zc_1");
    const line = texts().find((t) => t.includes("✓ auto-compact")) ?? "";
    expect(line.startsWith(messages().autoCompactDoneWithUsage(fmt(250_000), fmt(120_000)))).toBe(
      true,
    );
    expect(line).toContain(messages().autoCompactAboveThreshold(fmt(100_000)));
  });
});

describe("re-arm guard", () => {
  beforeEach(() => {
    process.env.ZCODE_ACP_AUTO_COMPACT_THRESHOLD = "100000";
  });

  /** A landing reading as compact() records it. */
  const landedAt = (postUsed: number, threshold = 100_000) => ({
    postUsed,
    threshold,
    at: Date.now(),
  });

  it("does not re-compact within half a threshold of the last compaction's landing reading", async () => {
    const { server, compactCalls } = makeServerWithProjection(180_000);
    server.autoCompactLast.set("zc_1", landedAt(150_000));
    expect(autoCompactSuppressed(server, "zc_1", 180_000, 100_000)).toBe(true);
    await maybeAutoCompact(server, mockContext(), "acp_1", "zc_1");
    expect(compactCalls).not.toHaveBeenCalled();

    // Half a threshold above the landing reading (150K + 50K) frees the next one.
    const again = makeServerWithProjection(200_000);
    again.server.autoCompactLast.set("zc_1", landedAt(150_000));
    await maybeAutoCompact(again.server, mockContext(), "acp_1", "zc_1");
    expect(again.compactCalls).toHaveBeenCalledTimes(1);
  });

  it("is not held by a landing reading recorded under another threshold", async () => {
    // Compacted while the threshold was 200K; the user lowered it to 100K since.
    const { server, compactCalls } = makeServerWithProjection(180_000);
    server.autoCompactLast.set("zc_1", landedAt(150_000, 200_000));
    expect(autoCompactSuppressed(server, "zc_1", 180_000, 100_000)).toBe(false);
    await maybeAutoCompact(server, mockContext(), "acp_1", "zc_1");
    expect(compactCalls).toHaveBeenCalledTimes(1);
  });

  it("forgets the landing reading once usage is under the threshold", async () => {
    const { server, compactCalls } = makeServerWithProjection(50_000);
    server.autoCompactLast.set("zc_1", landedAt(150_000));
    await maybeAutoCompact(server, mockContext(), "acp_1", "zc_1");
    expect(compactCalls).not.toHaveBeenCalled();
    expect(server.autoCompactLast.has("zc_1")).toBe(false);
  });
});

describe("threshold sanity warnings", () => {
  const spyStderr = (): ReturnType<typeof vi.spyOn> =>
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  let stderr: ReturnType<typeof spyStderr>;

  beforeEach(() => {
    stderr = spyStderr();
  });

  const warnings = (): string[] =>
    stderr.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("auto-compact: threshold"));

  it("mirrors the backend's own mid-turn trigger", () => {
    expect(backendMidTurnTrigger(200_000)).toBe(166_000);
    expect(backendMidTurnTrigger(1_000_000)).toBe(955_000);
  });

  it("warns once about a threshold below the minimum", () => {
    const server = new ZcodeAcpServer();
    warnAutoCompactThreshold(server, 50_000, 200_000);
    warnAutoCompactThreshold(server, 50_000, 200_000);
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toContain(String(AUTO_COMPACT_MIN_THRESHOLD));
  });

  it("warns once about a threshold the backend's own compaction would beat", () => {
    const server = new ZcodeAcpServer();
    warnAutoCompactThreshold(server, 170_000, 200_000);
    warnAutoCompactThreshold(server, 170_000, 200_000);
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toContain("mid-turn trigger");
  });

  it("stays quiet for a workable threshold", () => {
    warnAutoCompactThreshold(new ZcodeAcpServer(), 150_000, 200_000);
    expect(warnings()).toHaveLength(0);
  });
});
