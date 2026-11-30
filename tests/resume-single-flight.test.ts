/**
 * Resume single-flight + read-back settle (ADR-0017 first-entry race).
 *
 * The hub answers the App's incubation POST as soon as the TUI's bridge
 * REGISTERS — before the TUI's boot-resume finishes — so the App's
 * session/load races the boot-resume for the SAME backend session. Both used
 * to send `session/resume` concurrently, and the loser's session/messages
 * query could land mid-hydration, replaying a PREFIX (the conversation "ends
 * in the middle" on first entry; re-entry is fine).
 *
 * Fix under test: resumePreservingModel single-flights per backend session id
 * (concurrent callers join the in-flight resume), and the call that
 * PERFORMED the resume reads history through fetchMessagesSettled (poll
 * until the count stabilizes, capped).
 *
 * Mock layout mirrors tests/load-tail.test.ts.
 */

import type * as acp from "@agentclientprotocol/sdk/unstable";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ZcodeBackend } from "../src/backend/client.js";
import type { ZcodeMessage } from "../src/backend/types.js";
import { fetchMessagesSettled, loadSession } from "../src/handlers/session.js";
import { ZcodeAcpServer } from "../src/server.js";

vi.mock("../src/tasks-index.js", () => ({
  upsertSessionTask: async () => true,
  updateSessionTitle: async () => true,
}));

vi.mock("../src/lazy-sessions.js", () => ({
  rememberLazySession: () => {},
  recordMaterializedSession: () => {},
  recordAdvertisedModel: () => {},
  lookupLazySession: () => undefined,
}));

function hist(n: number): ZcodeMessage[] {
  const m = (id: string, role: "user" | "assistant", text: string): ZcodeMessage => ({
    info: { id, role },
    parts: [{ type: "text", text }],
  });
  const out: ZcodeMessage[] = [];
  for (let i = 0; i < n; i++) out.push(m(`m${i}`, i % 2 ? "assistant" : "user", `msg ${i}`));
  return out;
}

interface FakeBackendSpec {
  /** Successive session/messages reads (last entry repeats) — hydration sim. */
  messagesQueue: ZcodeMessage[][];
  /** Gate holding session/resume in flight until released (undefined: resolve at once). */
  resumeGate?: Promise<unknown>;
  /** Result payload for session/resume when no gate is set (default: {}). */
  resumeResult?: unknown;
  /** session/read settings (default: {} — no confirmable mode). */
  readSettings?: Record<string, unknown>;
}

/** Fake backend with per-method call counts. */
function makeBackend(spec: FakeBackendSpec): {
  backend: ZcodeBackend;
  counts: Map<string, number>;
} {
  const counts = new Map<string, number>();
  let mi = 0;
  const backend = {
    isDead: false,
    request: async (_id: number, method: string) => {
      counts.set(method, (counts.get(method) ?? 0) + 1);
      switch (method) {
        case "session/resume":
          return spec.resumeGate ?? (spec.resumeResult ? { result: spec.resumeResult } : {});
        case "workspace/updateProviderRegistry":
          return { result: {} };
        case "session/read":
          return {
            result: { projection: { contextUsed: 0 }, settings: spec.readSettings ?? {} },
          };
        case "session/messages":
          return {
            result: { messages: spec.messagesQueue[Math.min(mi++, spec.messagesQueue.length - 1)] },
          };
        default:
          return { error: { message: `unhandled ${method}` } };
      }
    },
    registerEventListener: () => {},
    unregisterEventListener: () => {},
  } as unknown as ZcodeBackend;
  return { backend, counts };
}

/** cx that collects session/update payloads. */
function collectCx(): { cx: acp.AgentContext; updates: acp.SessionUpdate[] } {
  const updates: acp.SessionUpdate[] = [];
  const cx = {
    notify: async (_method: string, params: { update: acp.SessionUpdate }) => {
      updates.push(params.update);
    },
    request: async () => ({}),
  } as unknown as acp.AgentContext;
  return { cx, updates };
}

function chunks(updates: acp.SessionUpdate[]): string[] {
  return updates
    .filter(
      (u) => u.sessionUpdate === "user_message_chunk" || u.sessionUpdate === "agent_message_chunk",
    )
    .map((u) => (u as { content?: { text?: string } }).content?.text ?? "");
}

function loadParams(): acp.LoadSessionRequest {
  return { sessionId: "sess_race", cwd: "/tmp/ws", mcpServers: [] } as acp.LoadSessionRequest;
}

const tick = () => new Promise((r) => setImmediate(r));

/** Drain enough ticks for a load to park on (or join) the resume flight. */
const park = async () => {
  for (let i = 0; i < 3; i++) await tick();
};

beforeEach(() => {
  vi.stubEnv("ZCODE_ACP_LANG", "en");
});

describe("resume single-flight (ADR-0017 first-entry race)", () => {
  it("one flight, one resume RPC — the JOINER is also ordered after hydration settle", async () => {
    let release!: (v: unknown) => void;
    const gate = new Promise<unknown>((r) => (release = r));
    // Slow hydration ladder: 3 → 3 (plateau!) → 8. The settle inside the
    // flight reads 3, 3, 8, 8, 8 (two-pair stability). A joiner that only
    // awaited the RPC (the pre-fix shape) read right after the resume —
    // landing on the second "3" and replaying a prefix; the flight-shared
    // settled snapshot must carry 8 to BOTH loads.
    const { backend, counts } = makeBackend({
      messagesQueue: [hist(3), hist(3), hist(8)],
      resumeGate: gate,
    });

    const server = new ZcodeAcpServer();
    server.backend = backend;
    const cx1 = collectCx();
    const cx2 = collectCx();

    const p1 = loadSession(server, loadParams(), cx1.cx);
    await park();
    const p2 = loadSession(server, loadParams(), cx2.cx);
    await park();
    // Both loads are now parked: p1 performing the resume, p2 joined the
    // in-flight one instead of sending its own.
    release({});
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(counts.get("session/resume")).toBe(1);
    for (const [label, r] of [
      ["performer", r1],
      ["joiner", r2],
    ] as const) {
      expect(
        (r as { replayMeta?: { totalMessages?: number } }).replayMeta?.totalMessages,
        `${label} saw a settled history`,
      ).toBe(8);
    }
    expect(chunks(cx1.updates)).toHaveLength(8);
    expect(chunks(cx2.updates)).toHaveLength(8);
    expect(server.resumeInFlight.size).toBe(0);
  }, 10_000);

  it("joiners await the first flight's failure (both loads fail with the same error)", async () => {
    // The gate rejects only AFTER both loads are parked on the flight — an
    // eagerly-rejected gate lets p1 finish (and delete its in-flight entry)
    // before p2 starts, which would not exercise the joiner path at all.
    let explode!: () => void;
    const gate = new Promise<unknown>((_, rej) => (explode = () => rej(new Error("boom"))));
    // No-op guard so an un-joined gate is never "unhandled"; the rejection
    // still reaches every real awaiter.
    gate.catch(() => {});
    const { backend, counts } = makeBackend({ messagesQueue: [hist(8)], resumeGate: gate });

    const server = new ZcodeAcpServer();
    server.backend = backend;
    const cx1 = collectCx();
    const cx2 = collectCx();

    const p1 = loadSession(server, loadParams(), cx1.cx);
    await park();
    const p2 = loadSession(server, loadParams(), cx2.cx);
    await park();
    // Exactly one flight: p2 joined p1's, it did not send its own resume.
    expect(counts.get("session/resume")).toBe(1);
    explode();

    await expect(p1).rejects.toThrow("boom");
    await expect(p2).rejects.toThrow("boom");
    expect(server.resumeInFlight.size).toBe(0);
  });
});

describe("resume snapshot model-availability mining", () => {
  it("caches the FULL settings.model.available list from the resume snapshot", async () => {
    // session/resume (like create/fork, unlike session/read) returns the
    // complete list with reasoning metadata (server-operations.ts:1518-1521
    // builds the snapshot without options → app.listModels(); read hardcodes
    // "current" at :1828-1831). A model added after session/create must enter
    // the switch-time level lookup for free — the bridge used to cache
    // create-only, so level-bearing switches on it hard-failed.
    const { backend } = makeBackend({
      messagesQueue: [hist(2)],
      resumeResult: {
        session: { sessionId: "sess_race" },
        settings: {
          model: {
            available: [
              {
                ref: { providerId: "account:bigmodel-individual-coding-plan", modelId: "GLM-5.2" },
                reasoning: { defaultLevel: "high", levels: [{ value: "low" }, { value: "high" }] },
              },
            ],
          },
        },
      },
    });
    const server = new ZcodeAcpServer();
    server.backend = backend;
    const { cx } = collectCx();

    await loadSession(server, loadParams(), cx);
    expect(server.modelAvailability.get("sess_race")).toEqual([
      {
        providerId: "account:bigmodel-individual-coding-plan",
        modelId: "GLM-5.2",
        defaultLevel: "high",
        levels: ["low", "high"],
      },
    ]);
  });
});

describe("read-back settle (fetchMessagesSettled via loadSession)", () => {
  it("a hydrating store is polled until the count stabilizes — replay uses the FULL history", async () => {
    // Hydration ladder: 3 → 8 → 8 (stable). The first read is a prefix; the
    // settle poll must not ship it as the whole conversation.
    const { backend } = makeBackend({ messagesQueue: [hist(3), hist(8), hist(8)] });
    const server = new ZcodeAcpServer();
    server.backend = backend;
    const { cx, updates } = collectCx();

    const r = await loadSession(server, loadParams(), cx);

    expect((r as { replayMeta?: { totalMessages?: number } }).replayMeta?.totalMessages).toBe(8);
    expect(chunks(updates)).toHaveLength(8);
  });

  it("an already-live session skips resume and the settle poll alike", async () => {
    const { backend, counts } = makeBackend({ messagesQueue: [hist(8)] });
    const server = new ZcodeAcpServer();
    server.backend = backend;
    const cx1 = collectCx();
    const cx2 = collectCx();

    await loadSession(server, loadParams(), cx1.cx);
    await loadSession(server, loadParams(), cx2.cx);

    // Second load: alreadyLive → no second resume; its plain history read may
    // settle-share the performer's ladder, but never a THIRD resume.
    expect(counts.get("session/resume")).toBe(1);
    expect(chunks(cx2.updates)).toHaveLength(8);
    expect(server.resumeInFlight.size).toBe(0);
  });
});

describe("cap-truncated settle + alreadyLive re-settle (hydration gap)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("a capped flight arms the unsettled marker; the next (alreadyLive) load re-settles and replays the FULL history", async () => {
    // Hydration slower than the settle cap, then stable: the ladder grows on
    // every read past the 30s cap, then flattens at 122 — the shape a long
    // session shows on the App's cold-incubation first entry. (Fake-timer
    // reads are instant; only the 300ms gaps consume the cap, so the ladder
    // must outgrow ~100 iterations for the cap to fire.)
    const ladder: ZcodeMessage[][] = [];
    for (let n = 3; n <= 122; n++) ladder.push(hist(n));
    ladder.push(hist(122), hist(122));
    const { backend } = makeBackend({ messagesQueue: ladder });
    const server = new ZcodeAcpServer();
    server.backend = backend;
    const cx1 = collectCx();

    const p1 = loadSession(server, loadParams(), cx1.cx);
    await vi.advanceTimersByTimeAsync(31_000);
    const r1 = await p1;

    // Cap exit: the largest partial snapshot shipped AND the marker armed.
    const total1 = (r1 as { replayMeta?: { totalMessages?: number } }).replayMeta?.totalMessages;
    expect(total1).toBeGreaterThan(0);
    expect(total1).toBeLessThan(122);
    expect(server.hydrationUnsettled.has("sess_race")).toBe(true);

    // Second client, alreadyLive (no resume flight): the plain read is
    // marker-guarded — it re-settles through the remaining ladder and replays
    // the COMPLETE history instead of another prefix.
    const cx2 = collectCx();
    const p2 = loadSession(server, loadParams(), cx2.cx);
    await vi.advanceTimersByTimeAsync(15_000);
    const r2 = await p2;

    expect((r2 as { replayMeta?: { totalMessages?: number } }).replayMeta?.totalMessages).toBe(122);
    expect(chunks(cx2.updates)).toHaveLength(122);
    expect(server.hydrationUnsettled.size).toBe(0);
  }, 15_000);

  it("a re-settle with a watermark clears the marker after ONE confirming read (slow-reader catch-up)", async () => {
    // The 0.44.1 regression: big sessions read in seconds, the two-stable
    // plateau never fit the cap again, and every load re-paid a capped
    // settle. With a watermark from the capped exit, one non-growing read
    // that reaches it is caught-up — two reads total, marker cleared.
    const { backend, counts } = makeBackend({ messagesQueue: [hist(8)] });
    const server = new ZcodeAcpServer();
    server.backend = backend;
    server.hydrationUnsettled.add("sess_race");
    server.hydrationWatermark.set("sess_race", 8);
    const { cx, updates } = collectCx();

    const p = loadSession(server, loadParams(), cx);
    await vi.advanceTimersByTimeAsync(1_000);
    const r = await p;

    expect((r as { replayMeta?: { totalMessages?: number } }).replayMeta?.totalMessages).toBe(8);
    expect(chunks(updates)).toHaveLength(8);
    expect(server.hydrationUnsettled.size).toBe(0);
    // Settle reads: initial + ONE confirming read (buildSnapshot reuses the
    // just-settled history — no third scan).
    expect(counts.get("session/messages")).toBe(2);
  });

  it("an alreadyLive load with NO generation watermark re-settles instead of plain-reading mid-hydration", async () => {
    // The wake-reconnect shape (2026-10): the bridge and its mappings
    // survived, but this backend generation never settle-observed the store
    // — no marker (nothing capped), no watermark (nothing settled). The
    // plain read landed mid-hydration and replayed a PREFIX the client then
    // cached. Entry presence is the "observed settled" proof: the
    // generation's FIRST replay read pays the settle poll instead.
    const { backend, counts } = makeBackend({ messagesQueue: [hist(3), hist(8), hist(8)] });
    const server = new ZcodeAcpServer();
    server.backend = backend;
    server.registerSession("sess_race", "sess_race");
    server.markBackendLoaded("sess_race"); // alreadyLive: no resume flight

    const { cx, updates } = collectCx();
    const p = loadSession(server, loadParams(), cx);
    await vi.advanceTimersByTimeAsync(2_000);
    const r = await p;

    expect(counts.get("session/resume") ?? 0).toBe(0);
    expect((r as { replayMeta?: { totalMessages?: number } }).replayMeta?.totalMessages).toBe(8);
    expect(chunks(updates)).toHaveLength(8);
    expect(server.hydrationUnsettled.size).toBe(0);
    expect(server.hydrationWatermark.get("sess_race")).toBe(8);
  });

  it("a stable session never arms the marker — alreadyLive loads do no settle poll", async () => {
    const { backend, counts } = makeBackend({ messagesQueue: [hist(8)] });
    const server = new ZcodeAcpServer();
    server.backend = backend;
    const cx1 = collectCx();
    const cx2 = collectCx();

    const p1 = loadSession(server, loadParams(), cx1.cx);
    await vi.advanceTimersByTimeAsync(1_000);
    await p1;
    expect(server.hydrationUnsettled.size).toBe(0);
    const readsAfterFirst = counts.get("session/messages") ?? 0;

    // AlreadyLive + no marker: the replay does ONE plain read (buildSnapshot
    // reuses it) and completes without a single timer tick — a settle poll
    // would need two 300ms gaps and show up here as extra reads (or as a
    // hang, with the 0ms advance above).
    const p2 = loadSession(server, loadParams(), cx2.cx);
    await vi.advanceTimersByTimeAsync(0);
    await p2;
    expect(counts.get("session/messages") ?? 0).toBe(readsAfterFirst + 1);
  });

  it("fast-path needs the CONFIRMING read to reach the watermark — a dipping read falls back to the plateau rule", async () => {
    // Marker armed by a capped settle that saw 3 of a still-growing store.
    // The re-settle's entry read jumps to 5 (raising the live watermark), the
    // next read DIPS to 3: the running max (5) reaches the watermark but the
    // confirming read (3) does not — no fast exit. The pre-hardening code
    // exited here on the running max alone, shipping whatever prefix the
    // max-read caught if hydration was merely stalled.
    const { backend, counts } = makeBackend({
      messagesQueue: [hist(3), hist(5), hist(3), hist(3), hist(3)],
    });
    const server = new ZcodeAcpServer();
    server.backend = backend;
    server.hydrationUnsettled.add("sess_race");
    server.hydrationWatermark.set("sess_race", 3);

    const p = fetchMessagesSettled(server, "sess_race");
    await vi.advanceTimersByTimeAsync(2_000);
    const out = await p;

    // Entry + growth read + TWO plateau reads (no fast exit): 4 total.
    expect(counts.get("session/messages")).toBe(4);
    expect(out).toHaveLength(5); // largest snapshot wins
    expect(server.hydrationUnsettled.size).toBe(0); // plateau cleared the marker
    expect(server.hydrationWatermark.get("sess_race")).toBe(5); // monotonic
  });

  it("watermark writes are monotonic — a settle on a smaller store never trades it down", async () => {
    // A capped settle once saw 8; compaction then shrank the store to 4. The
    // re-settle can never reach 8, exits via the plateau rule, and must leave
    // the watermark at 8 — trading down would break a future re-hydration's
    // catch-up anchor.
    const { backend } = makeBackend({ messagesQueue: [hist(4), hist(4), hist(4)] });
    const server = new ZcodeAcpServer();
    server.backend = backend;
    server.hydrationUnsettled.add("sess_race");
    server.hydrationWatermark.set("sess_race", 8);

    const p = fetchMessagesSettled(server, "sess_race");
    await vi.advanceTimersByTimeAsync(2_000);
    const out = await p;

    expect(out).toHaveLength(4);
    expect(server.hydrationUnsettled.size).toBe(0);
    expect(server.hydrationWatermark.get("sess_race")).toBe(8);
  });
});

describe("metadata-only attach skips the settle (cold-reattach fast path)", () => {
  // The remote App re-attaches with _meta.zcode.limit 0: cache painted,
  // metadata-only reconcile. That attach used to pay the resume flight's FULL
  // settle poll (up to the 30s cap on big sessions) before the client even
  // knew whether anything had changed — and a capped settle armed the
  // re-settle marker for the follow-up full attach to pay AGAIN (observed
  // 2026-10: minute-long "session never loads" on wake-reconnect). The
  // reconcile is CONSERVATIVE: a mid-hydration prefix read only makes the
  // ids/counts mismatch, and the client's fallback full attach is where the
  // settle then runs — once, not once per attach. Real timers on purpose: a
  // wrongly-arming settle poll shows up as extra reads after its 300ms gaps.
  function metaLoadParams(limit: number): acp.LoadSessionRequest {
    return {
      sessionId: "sess_race",
      cwd: "/tmp/ws",
      mcpServers: [],
      _meta: { zcode: { limit } },
    } as acp.LoadSessionRequest;
  }

  it("limit 0 reads PLAIN — one read, prefix meta, no watermark entry", async () => {
    // Ladder 3 → 8 → 8: the first read is a mid-hydration prefix; a settle
    // poll (the pre-fix shape) would keep reading to 8.
    const { backend, counts } = makeBackend({ messagesQueue: [hist(3), hist(8), hist(8)] });
    const server = new ZcodeAcpServer();
    server.backend = backend;
    const { cx, updates } = collectCx();

    const r = await loadSession(server, metaLoadParams(0), cx);

    // ONE history read total — no settle poll on the flight, none on the
    // replay read (buildSnapshot rides session/read, not session/messages).
    expect(counts.get("session/messages")).toBe(1);
    expect(counts.get("session/resume")).toBe(1);
    // Metadata only: no message replayed (the lone update is the initial
    // plan emission), the meta carries the (prefix) tail.
    expect(chunks(updates)).toHaveLength(0);
    const meta = (r as { replayMeta?: { totalMessages?: number; lastMessageId?: string } })
      .replayMeta;
    expect(meta?.totalMessages).toBe(3);
    expect(meta?.lastMessageId).toBe("m2");
    // No settle proof was written — the generation still owes one.
    expect(server.hydrationWatermark.has("sess_race")).toBe(false);
    expect(server.hydrationUnsettled.size).toBe(0);
  }, 10_000);

  it("the follow-up FULL attach settles exactly once and replays the complete history", async () => {
    const { backend, counts } = makeBackend({ messagesQueue: [hist(3), hist(8), hist(8)] });
    const server = new ZcodeAcpServer();
    server.backend = backend;
    const cxMeta = collectCx();
    const cxFull = collectCx();

    const r0 = await loadSession(server, metaLoadParams(0), cxMeta.cx);
    expect((r0 as { replayMeta?: { totalMessages?: number } }).replayMeta?.totalMessages).toBe(3);

    // Reconcile mismatched (prefix tail m2 vs the client's cached tail) → the
    // client's fallback: a full tail attach, alreadyLive now (no resume). No
    // watermark was written by the skipped flight, so THIS read settles —
    // entry + two plateau reads = 3 more session/messages calls.
    const r1 = await loadSession(server, metaLoadParams(30), cxFull.cx);

    expect((r1 as { replayMeta?: { totalMessages?: number } }).replayMeta?.totalMessages).toBe(8);
    expect(chunks(cxFull.updates)).toHaveLength(8);
    expect(counts.get("session/resume")).toBe(1);
    expect(counts.get("session/messages")).toBe(4); // 1 (meta attach) + 3 (settle)
    expect(server.hydrationWatermark.get("sess_race")).toBe(8);
  }, 10_000);

  it("a FULL joiner of a skipped flight settles itself (no watermark inherited)", async () => {
    // Editor full attach racing the App's metadata-only attach on the same
    // backend session: the App's flight skipped the settle, so the joiner
    // must not trust a plain read — its replay read re-arms the first-read
    // settle guard and lands on the COMPLETE history.
    let release!: (v: unknown) => void;
    const gate = new Promise<unknown>((r) => (release = r));
    const { backend } = makeBackend({
      messagesQueue: [hist(3), hist(8), hist(8), hist(8)],
      resumeGate: gate,
    });
    const server = new ZcodeAcpServer();
    server.backend = backend;
    const cxMeta = collectCx();
    const cxFull = collectCx();

    const p0 = loadSession(server, metaLoadParams(0), cxMeta.cx);
    await park();
    const p1 = loadSession(server, loadParams(), cxFull.cx); // no _meta → full
    await park();
    release({});
    const [r0, r1] = await Promise.all([p0, p1]);

    // The metadata-only performer read the prefix ONCE; the full joiner
    // settled through the ladder to 8.
    expect((r0 as { replayMeta?: { totalMessages?: number } }).replayMeta?.totalMessages).toBe(3);
    expect((r1 as { replayMeta?: { totalMessages?: number } }).replayMeta?.totalMessages).toBe(8);
    expect(chunks(cxFull.updates)).toHaveLength(8);
    expect(server.hydrationWatermark.get("sess_race")).toBe(8);
  }, 10_000);
});

it("does not cache an old-generation resume snapshot after restart", async () => {
  let release!: (v: unknown) => void;
  const gate = new Promise<unknown>((r) => {
    release = r;
  });
  const { backend, counts } = makeBackend({ messagesQueue: [[]], resumeGate: gate });
  const server = new ZcodeAcpServer();
  server.backend = backend;
  const pending = loadSession(server, loadParams(), collectCx().cx);
  await park();
  expect(counts.get("session/resume")).toBe(1);
  server.resetBackendGeneration();
  release({
    result: {
      settings: { model: { available: [{ ref: { providerId: "old", modelId: "old" } }] } },
    },
  });
  await pending.catch(() => undefined);
  expect(server.modelAvailability.has("sess_race")).toBe(false);
});

it("new generation must not join an old resume flight", async () => {
  let release!: (v: unknown) => void;
  const gate = new Promise<unknown>((r) => {
    release = r;
  });
  const old = makeBackend({ messagesQueue: [[]], resumeGate: gate });
  const fresh = makeBackend({ messagesQueue: [[]] });
  const server = new ZcodeAcpServer();
  server.backend = old.backend;
  const p1 = loadSession(server, loadParams(), collectCx().cx);
  p1.catch(() => {});
  await park();
  expect(old.counts.get("session/resume")).toBe(1);
  server.resetBackendGeneration();
  server.backend = fresh.backend;
  const p2 = loadSession(server, loadParams(), collectCx().cx);
  p2.catch(() => {});
  await park();
  const newCalls = fresh.counts.get("session/resume") ?? 0;
  release({ result: {} });
  const [oldResult, newResult] = await Promise.allSettled([p1, p2]);
  expect(newCalls).toBe(1);
  expect(oldResult.status).toBe("rejected");
  expect(newResult.status).toBe("fulfilled");
  expect(server.resumeInFlight.size).toBe(0);
});

/**
 * Load and resume return the confirmed mode with the other session options.
 * History is still replayed when the mode is unknown.
 */
describe("mode recovery on load/resume", () => {
  it("an unconfirmable mode omits `modes` and the mode item; replay and other options ship", async () => {
    // Default backend: resume result has no settings; session/read answers
    // settings: {} — nothing confirmable.
    const { backend } = makeBackend({ messagesQueue: [hist(4)] });
    const server = new ZcodeAcpServer();
    server.backend = backend;
    const { cx, updates } = collectCx();

    const r = (await loadSession(server, loadParams(), cx)) as {
      modes?: unknown;
      configOptions?: Array<{ id: string }>;
      replayMeta?: { totalMessages?: number };
    };

    expect(r.modes).toBeUndefined();
    expect(r.configOptions?.some((o) => o.id === "mode")).toBe(false);
    expect(r.configOptions?.some((o) => o.id === "model")).toBe(true);
    expect(r.configOptions?.some((o) => o.id === "thought")).toBe(true);
    // The replay is untouched.
    expect(r.replayMeta?.totalMessages).toBe(4);
    expect(chunks(updates)).toHaveLength(4);
    // No mode notification was broadcast either.
    expect(updates.some((u) => u.sessionUpdate === "current_mode_update")).toBe(false);
  });

  it("a cold load publishes the base mode although no wire result carries planEnabled (0.95.0 regression)", async () => {
    // The REAL wire shape after a bridge restart: upstream's settings schema is
    // strict with `mode: { current }` alone (zcodeSessionSettingsStateSchema),
    // so neither the resume result nor session/read ever confirms the Plan
    // switch. 0.95.0 treated that unknown as unconfirmable and every loaded
    // session lost its mode until the user switched by hand.
    const { backend } = makeBackend({
      messagesQueue: [hist(2)],
      resumeResult: {
        session: { sessionId: "sess_race" },
        settings: { mode: { current: "build" } },
      },
      readSettings: { mode: { current: "build" } },
    });
    const server = new ZcodeAcpServer();
    server.backend = backend;
    const { cx, updates } = collectCx();

    const r = (await loadSession(server, loadParams(), cx)) as {
      modes?: { currentModeId?: string };
      configOptions?: Array<{ id: string; currentValue?: string }>;
    };

    // Both representations carry the base mode, and they agree.
    expect(r.modes?.currentModeId).toBe("build");
    expect(r.configOptions?.find((o) => o.id === "mode")?.currentValue).toBe("build");
    expect(server.lastMode.get("sess_race")).toBe("build");
    // The Plan switch is still UNKNOWN — nothing claimed plan, and a later
    // SessionModeChanged event folds it in.
    expect(server.planStateOf("sess_race")).toBeUndefined();
    expect(
      updates.some((u) => u.sessionUpdate === "current_mode_update" && u.currentModeId === "plan"),
    ).toBe(false);
  });

  it("a resume result without settings confirms the base mode through session/read alone", async () => {
    const { backend } = makeBackend({
      messagesQueue: [hist(2)],
      readSettings: { mode: { current: "edit" } },
    });
    const server = new ZcodeAcpServer();
    server.backend = backend;
    const { cx } = collectCx();

    const r = (await loadSession(server, loadParams(), cx)) as {
      modes?: { currentModeId?: string };
      configOptions?: Array<{ id: string; currentValue?: string }>;
    };

    expect(r.modes?.currentModeId).toBe("edit");
    expect(r.configOptions?.find((o) => o.id === "mode")?.currentValue).toBe("edit");
    expect(server.lastMode.get("sess_race")).toBe("edit");
  });

  it("a resume snapshot carrying mode + planEnabled publishes modes with zero extra reads", async () => {
    const { backend } = makeBackend({
      messagesQueue: [hist(2)],
      resumeResult: {
        session: { sessionId: "sess_race" },
        settings: { mode: { current: "build", planEnabled: false } },
      },
    });
    const server = new ZcodeAcpServer();
    server.backend = backend;
    const { cx } = collectCx();

    const r = (await loadSession(server, loadParams(), cx)) as {
      modes?: { currentModeId?: string };
      configOptions?: Array<{ id: string; currentValue?: string }>;
    };

    expect(r.modes?.currentModeId).toBe("build");
    expect(r.configOptions?.find((o) => o.id === "mode")?.currentValue).toBe("build");
    expect(server.lastMode.get("sess_race")).toBe("build");
    expect(server.planStateOf("sess_race")).toBe(false);
    // (The zero-extra-read guarantee for a deciding snapshot is asserted with
    // an isolated counter in model-select-options.test.ts; this full-load
    // path's session/read calls include buildSnapshot/usage consumers.)
  });

  it("a recovery never writes the previously displayed value back as session/setMode", async () => {
    const { backend, counts } = makeBackend({
      messagesQueue: [hist(2)],
      resumeResult: { session: { sessionId: "sess_race" }, settings: {} },
    });
    const server = new ZcodeAcpServer();
    server.backend = backend;
    server.registerSession("sess_race", "sess_race");
    server.markBackendLoaded("sess_race"); // resident reconnect (alreadyLive)
    server.lastMode.set("sess_race", "edit"); // what the client last saw

    await loadSession(server, loadParams(), collectCx().cx);

    expect(counts.get("session/setMode") ?? 0).toBe(0);
  });

  it("concurrent joiners of one flight each receive exactly ONE set of updates (per-response delivery)", async () => {
    let release!: (v: unknown) => void;
    const gate = new Promise<unknown>((r) => (release = r));
    const { backend, counts } = makeBackend({
      messagesQueue: [hist(3)],
      resumeGate: gate,
      resumeResult: {
        session: { sessionId: "sess_race" },
        settings: { mode: { current: "build", planEnabled: false } },
      },
    });
    const server = new ZcodeAcpServer();
    server.backend = backend;
    const cx1 = collectCx();
    const cx2 = collectCx();

    const p1 = loadSession(server, loadParams(), cx1.cx);
    await park();
    const p2 = loadSession(server, loadParams(), cx2.cx);
    await park();
    release({});
    await Promise.all([p1, p2]);

    // One flight, and the mode reached each joiner through ITS OWN response —
    // no broadcast duplicates on either connection.
    expect(counts.get("session/resume")).toBe(1);
    for (const cx of [cx1, cx2]) {
      expect(cx.updates.filter((u) => u.sessionUpdate === "current_mode_update")).toHaveLength(0);
      expect(cx.updates.filter((u) => u.sessionUpdate === "config_option_update")).toHaveLength(0);
    }
  });
});
