/**
 * compact() outcome reporting — the session/compact RPC ack is always
 * "accepted"; real success/failure only surfaces via the state.updated
 * notification the backend broadcasts when the background compaction turn
 * ends (reasons session_compacted / session_compact_cancelled /
 * session_compact_failed — source: runCompactTurnInBackground →
 * afterStateMutation). These tests pin the bridge-side detection wired
 * through ZcodeAcpServer.compactOutcomes, plus the /compact instructions
 * passthrough and the already_running ack.
 */

import type * as acp from "@agentclientprotocol/sdk/unstable";
import { describe, expect, it, vi } from "vitest";

import {
  type CompactOutcome,
  judgeCompaction,
  waitForAutoCompactIdle,
} from "../src/config/auto-compact.js";
import { DEFAULT_COMPACT_INSTRUCTIONS, compact } from "../src/handlers/extensions.js";
import { handleSlashCommand } from "../src/handlers/slash.js";
import { messages } from "../src/i18n.js";
import { ZcodeAcpServer } from "../src/server.js";
import type { ZcodeResponse } from "../src/backend/types.js";

const SID_A = "acp-cmp-1";
const SID_Z = "zc-cmp-1";

interface CompactCase {
  compactResult: Record<string, unknown>;
  outcome?: { reason: string; at?: number };
  /** Errors session/compact answers first, in order, before the result. */
  compactErrors?: Array<{ code: string | number; message: string }>;
  /**
   * Occupancy session/read reports: `before` until the compact request goes
   * out, then `after` — except that every read in the first 250ms afterwards
   * answers `lag`, standing in for the projection landing a tick after the
   * lock release.
   */
  used?: { before: number; after: number; lag?: number };
}

/** The `agent_message_chunk` updates a slash command's feedback rides on. */
interface TextChunkUpdate {
  messageId?: string;
  content?: { text?: string };
}

/**
 * Real server + fake backend. The lock probe (session/goal show) answers
 * "prompt is running" once (the compaction's internal turn starting), then
 * succeeds — waitForTurnIdle sees lock-seen → released, the fast path.
 */
function makeServer(c: CompactCase): {
  server: ZcodeAcpServer;
  compactParams: () => Record<string, unknown> | undefined;
  compactRequests: () => number;
  /** contextUsed values session/read served after the compact request, in order. */
  postReadLog: () => number[];
} {
  const server = new ZcodeAcpServer();
  server.registerSession(SID_A, SID_Z);
  // Mark resident so ensureRealSession's eviction guard skips the reload +
  // hydration-settle path (this suite exercises compact(), not resume).
  server.markBackendLoaded(SID_A);
  let seenParams: Record<string, unknown> | undefined;
  let goalProbe = 0;
  let compactRequests = 0;
  let firstPostReadAt = 0;
  const postReadLog: number[] = [];
  const compactErrors = [...(c.compactErrors ?? [])];
  server.backend = {
    isDead: false,
    request: async (
      id: number,
      method: string,
      params: Record<string, unknown>,
    ): Promise<ZcodeResponse> => {
      if (method === "session/compact") {
        seenParams = params;
        compactRequests++;
        const error = compactErrors.shift();
        if (error) return { id, error } as ZcodeResponse;
        return { id, result: c.compactResult } as ZcodeResponse;
      }
      if (method === "session/goal") {
        goalProbe++;
        // First probe: busy (the compaction's internal turn) — 0.16.9's exact
        // -32010 wording; then idle. waitForTurnIdle must recognize BOTH this
        // and the 0.16.5 "prompt is running" spelling.
        if (goalProbe === 1) {
          return {
            id,
            error: { code: -32010, message: "A prompt is already running for this session" },
          } as ZcodeResponse;
        }
        return { id, result: {} } as ZcodeResponse;
      }
      if (method === "session/read") {
        // Occupancy flips to the "after" reading once the compact request went
        // out; an optional `lag` is served for every read in the first 250ms,
        // so the confirm re-read compact() makes 300ms later is the first to
        // see the compacted value.
        let contextUsed = 1;
        if (c.used) {
          contextUsed = c.used.before;
          if (compactRequests > 0) {
            firstPostReadAt ||= Date.now();
            contextUsed =
              c.used.lag !== undefined && Date.now() - firstPostReadAt < 250
                ? c.used.lag
                : c.used.after;
            postReadLog.push(contextUsed);
          }
        }
        return {
          id,
          result: { settings: {}, projection: { contextUsed, contextWindow: 100 } },
        } as ZcodeResponse;
      }
      return { id, result: {} } as ZcodeResponse;
    },
  } as unknown as NonNullable<ZcodeAcpServer["backend"]>;
  if (c.outcome) {
    server.compactOutcomes.set(SID_Z, {
      reason: c.outcome.reason,
      at: c.outcome.at ?? Date.now(),
    });
  }
  return {
    server,
    compactParams: () => seenParams,
    compactRequests: () => compactRequests,
    postReadLog: () => postReadLog,
  };
}

const cx = { notify: vi.fn().mockResolvedValue(undefined) } as unknown as acp.AgentContext;

describe("compact() instructions passthrough", () => {
  it("forwards trimmed /compact focus text as instructions", async () => {
    const { server, compactParams } = makeServer({
      compactResult: { response: "", compact: { state: "accepted" } },
    });
    const res = (await compact(
      server,
      { sessionId: SID_A, instructions: "  focus on tests " },
      cx,
    )) as {
      __compactFailed?: boolean;
    };
    expect(compactParams()?.["instructions"]).toBe("focus on tests");
    expect(res.__compactFailed).toBe(false);
  });

  it("sends the must-keep list for blank text — only a real focus replaces it", async () => {
    const { server, compactParams } = makeServer({
      compactResult: { response: "", compact: { state: "accepted" } },
    });
    await compact(server, { sessionId: SID_A, instructions: "   " }, cx);
    expect(compactParams()?.["instructions"]).toBe(DEFAULT_COMPACT_INSTRUCTIONS);
  });

  it("sends the must-keep list when no instructions are given (auto-compact, /auto boundary)", async () => {
    const { server, compactParams } = makeServer({
      compactResult: { response: "", compact: { state: "accepted" } },
    });
    await compact(server, { sessionId: SID_A }, cx);
    expect(compactParams()?.["instructions"]).toBe(DEFAULT_COMPACT_INSTRUCTIONS);
  });
});

describe("compact() outcome detection", () => {
  it("reports failure on session_compact_failed", async () => {
    const notifySpy = vi.fn().mockResolvedValue(undefined);
    const cxx = { notify: notifySpy } as unknown as acp.AgentContext;
    const { server } = makeServer({
      compactResult: { response: "", compact: { state: "accepted" } },
      outcome: { reason: "session_compact_failed" },
    });
    const res = (await compact(server, { sessionId: SID_A }, cxx)) as {
      __compactFailed?: boolean;
      __lockTimeout?: boolean;
    };
    expect(res.__lockTimeout).toBe(false);
    expect(res.__compactFailed).toBe(true);
    // No usage refresh on failure — the context did NOT shrink.
    const kinds = notifySpy.mock.calls.map(([, p]) => p?.update?.sessionUpdate);
    expect(kinds).not.toContain("usage_update");
  });

  it("reports failure on session_compact_cancelled", async () => {
    const { server } = makeServer({
      compactResult: { response: "", compact: { state: "accepted" } },
      outcome: { reason: "session_compact_cancelled" },
    });
    const res = (await compact(server, { sessionId: SID_A }, cx)) as { __compactFailed?: boolean };
    expect(res.__compactFailed).toBe(true);
  });

  it("treats a stale outcome (previous compaction) as success", async () => {
    const { server } = makeServer({
      compactResult: { response: "", compact: { state: "accepted" } },
      outcome: { reason: "session_compact_failed", at: Date.now() - 60_000 },
    });
    const res = (await compact(server, { sessionId: SID_A }, cx)) as { __compactFailed?: boolean };
    expect(res.__compactFailed).toBe(false);
  });

  it("success path emits the usage refresh", async () => {
    const notifySpy = vi.fn().mockResolvedValue(undefined);
    const cxx = { notify: notifySpy } as unknown as acp.AgentContext;
    const { server } = makeServer({
      compactResult: { response: "", compact: { state: "accepted" } },
      outcome: { reason: "session_compacted" },
    });
    const res = (await compact(server, { sessionId: SID_A }, cxx)) as {
      __compactFailed?: boolean;
    };
    expect(res.__compactFailed).toBe(false);
    const kinds = notifySpy.mock.calls.map(([, p]) => p?.update?.sessionUpdate);
    expect(kinds).toContain("usage_update");
  });
});

describe("compact() already_running ack", () => {
  it("surfaces the backend's already_running state", async () => {
    const { server } = makeServer({
      compactResult: { response: "", compact: { state: "already_running", operationId: "op-1" } },
    });
    const res = (await compact(server, { sessionId: SID_A }, cx)) as {
      __alreadyRunning?: boolean;
    };
    expect(res.__alreadyRunning).toBe(true);
  });

  it("treats an ack-less result (pre-0.16.9 shape) as a normal compact", async () => {
    const { server } = makeServer({ compactResult: { response: "" } });
    const res = (await compact(server, { sessionId: SID_A }, cx)) as {
      __alreadyRunning?: boolean;
      __compactFailed?: boolean;
    };
    expect(res.__alreadyRunning).toBe(false);
    expect(res.__compactFailed).toBe(false);
  });
});

/**
 * Manual /compact busy window: the compaction must report running:true to
 * EVERY client for its whole duration — without it the session read as idle,
 * clients offered Send, and the prompt died against the backend's compact
 * lock as "backend still busy" instead of queueing (the client-side hold the
 * auto-compact path has had since #247; this suite pins the manual path).
 */
describe("compact() busy window (manual /compact)", () => {
  type Gate = { releaseCompact: (resp: ZcodeResponse) => void };

  /** makeServer variant whose session/compact RPC blocks on a manual gate. */
  function makeGatedServer(c: CompactCase): { server: ZcodeAcpServer; gate: Gate } {
    const base = makeServer(c);
    const server = base.server;
    let goalProbe = 0;
    let releaseCompact!: (resp: ZcodeResponse) => void;
    const gated = new Promise<ZcodeResponse>((r) => (releaseCompact = r));
    server.backend = {
      isDead: false,
      request: async (
        id: number,
        method: string,
        _params: Record<string, unknown>,
      ): Promise<ZcodeResponse> => {
        if (method === "session/compact") return gated;
        if (method === "session/goal") {
          goalProbe++;
          if (goalProbe === 1) {
            return {
              id,
              error: { code: -32010, message: "A prompt is already running for this session" },
            } as ZcodeResponse;
          }
          return { id, result: {} } as ZcodeResponse;
        }
        if (method === "session/read") {
          return {
            id,
            result: { settings: {}, projection: { contextUsed: 1, contextWindow: 100 } },
          } as ZcodeResponse;
        }
        return { id, result: {} } as ZcodeResponse;
      },
    } as unknown as NonNullable<ZcodeAcpServer["backend"]>;
    return { server, gate: { releaseCompact } };
  }

  /** A fake registered client whose notify calls are inspectable. */
  function attachClient(server: ZcodeAcpServer): { turnStates: () => Array<boolean | undefined> } {
    const seen: Array<{ method: string; running?: boolean }> = [];
    server.clients.add({
      notify: async (method: string, params?: unknown) => {
        const p = params as { running?: boolean } | undefined;
        seen.push({ method, running: p?.running });
      },
      request: async () => undefined,
    });
    return {
      turnStates: () => seen.filter((s) => s.method === "$/zcode/turnState").map((s) => s.running),
    };
  }

  const flush = () => new Promise<void>((r) => setImmediate(r));

  const ACCEPTED = { response: "", compact: { state: "accepted" } };

  it("broadcasts running:true for the whole window and settles at the end", async () => {
    const { server, gate } = makeGatedServer({ compactResult: ACCEPTED });
    const client = attachClient(server);
    const running = compact(server, { sessionId: SID_A }, cx);
    await flush();
    await flush();
    // Mid-window: every client sees busy, and the in-flight flag (the prompt
    // path's hold gate) is registered BEFORE the RPC goes out.
    expect(client.turnStates()).toEqual([true]);
    expect(server.autoCompactInFlight.has(SID_Z)).toBe(true);
    gate.releaseCompact({ id: 1, result: ACCEPTED } as ZcodeResponse);
    await running;
    expect(client.turnStates()).toEqual([true, false]);
    expect(server.autoCompactInFlight.has(SID_Z)).toBe(false);
  });

  it("is visible to waitForAutoCompactIdle — a prompt sent mid-window queues", async () => {
    const { server, gate } = makeGatedServer({ compactResult: ACCEPTED });
    attachClient(server);
    const running = compact(server, { sessionId: SID_A }, cx);
    await flush();
    await flush();
    // Generous deadline: the assertion guards release-on-clear semantics, not
    // latency — a 2s wall clock expired twice on loaded 2-core CI runners
    // (the release publish job) while the flag removal was merely starved.
    const idle = waitForAutoCompactIdle(server, SID_Z, 30_000);
    gate.releaseCompact({ id: 1, result: ACCEPTED } as ZcodeResponse);
    await running;
    // The wait releases only once the manual compaction leaves the set —
    // runPrompt's hold sits on exactly this gate instead of erroring.
    expect(await idle).toBe(true);
  });

  it("settles and clears the flag even when the RPC itself fails", async () => {
    const { server, gate } = makeGatedServer({ compactResult: ACCEPTED });
    const client = attachClient(server);
    const running = compact(server, { sessionId: SID_A }, cx);
    await flush();
    await flush();
    gate.releaseCompact({ id: 1, error: { code: -32000, message: "boom" } } as ZcodeResponse);
    await expect(running).rejects.toThrow("compact failed");
    expect(client.turnStates()).toEqual([true, false]);
    expect(server.autoCompactInFlight.has(SID_Z)).toBe(false);
  });

  it("/compact opens the window with a status line — the verdict lands under the same id", async () => {
    const { server, gate } = makeGatedServer({ compactResult: ACCEPTED });
    const notify = vi.fn().mockResolvedValue(undefined);
    const textChunks = () =>
      notify.mock.calls
        .map(([, params]) => (params as { update?: TextChunkUpdate }).update)
        .filter((u) => u?.content?.text !== undefined)
        .map((u) => ({ messageId: u!.messageId, text: u!.content!.text! }));
    const running = handleSlashCommand(
      server,
      { notify } as unknown as acp.AgentContext,
      SID_A,
      SID_Z,
      "/compact",
    );
    await flush();
    await flush();
    // Mid-window, RPC still held: the line is already on the wire — the only
    // sign a V1 client gets between the command and its verdict (the busy
    // flag alone read as "nothing happened", the V1 desktop, 2026-12-02).
    expect(textChunks()).toEqual([
      { messageId: expect.any(String), text: messages().slashCompacting },
    ]);
    gate.releaseCompact({ id: 1, result: ACCEPTED } as ZcodeResponse);
    expect(await running).toEqual({ stopReason: "end_turn" });
    const chunks = textChunks();
    expect(chunks).toHaveLength(2);
    expect(chunks[1].messageId).toBe(chunks[0].messageId);
    // The gated server's occupancy never moves: 1 → 1 reads as notShrunk.
    expect(chunks[1].text).toBe(messages().slashCompactNotShrunk("1"));
  });
});

/**
 * The verdict: the RPC ack is only "accepted" — it says nothing about whether
 * the context shrank (the backend answers it for a compaction it SKIPPED as
 * well). compact() reads the occupancy before and after; the callers judge on
 * that pair.
 */
describe("compact() occupancy verdict", () => {
  const ACCEPTED = { response: "", compact: { state: "accepted" } };

  it("reports before → after and records where the compaction landed", async () => {
    const { server } = makeServer({
      compactResult: ACCEPTED,
      used: { before: 150_000, after: 40_000 },
    });
    const res = (await compact(server, { sessionId: SID_A }, cx)) as CompactOutcome;
    expect(res.__preUsed).toBe(150_000);
    expect(res.__postUsed).toBe(40_000);
    expect(judgeCompaction(res)).toEqual({ kind: "shrunk", before: 150_000, after: 40_000 });
    expect(server.autoCompactLast.get(SID_Z)?.postUsed).toBe(40_000);
  });

  it("confirms a lagging reading before calling the compaction a no-op", async () => {
    // Every read until the confirm still answers the OLD occupancy: without the
    // confirm re-read this compaction would be judged "not shrunk".
    const { server, postReadLog } = makeServer({
      compactResult: ACCEPTED,
      used: { before: 150_000, lag: 150_000, after: 40_000 },
    });
    const res = (await compact(server, { sessionId: SID_A }, cx)) as CompactOutcome;
    expect(res.__postUsed).toBe(40_000);
    expect(judgeCompaction(res)).toEqual({ kind: "shrunk", before: 150_000, after: 40_000 });
    // …and the branch really ran: the verdict's first read saw the old value,
    // only the re-read 300ms later saw the compacted one.
    expect(postReadLog().at(-2)).toBe(150_000);
    expect(postReadLog().at(-1)).toBe(40_000);
  });

  it("reports a compaction that left the context as large as a no-op, never a success", async () => {
    const { server } = makeServer({
      compactResult: ACCEPTED,
      used: { before: 150_000, after: 150_000 },
    });
    const res = (await compact(server, { sessionId: SID_A }, cx)) as CompactOutcome;
    expect(res.__compactFailed).toBe(false);
    expect(judgeCompaction(res)).toEqual({ kind: "notShrunk", used: 150_000 });
    expect(server.autoCompactLast.get(SID_Z)?.postUsed).toBe(150_000);
  });

  it("carries no verdict reading on a failed compaction — the context did not change", async () => {
    const { server } = makeServer({
      compactResult: ACCEPTED,
      outcome: { reason: "session_compact_failed" },
      used: { before: 150_000, after: 40_000 },
    });
    const res = (await compact(server, { sessionId: SID_A }, cx)) as CompactOutcome;
    expect(res.__postUsed).toBeUndefined();
    expect(judgeCompaction(res)).toEqual({ kind: "failed" });
    expect(server.autoCompactLast.has(SID_Z)).toBe(false);
  });
});

/**
 * session/compact is refused while a prompt is running. A stopped turn
 * finalises after its stop while the bridge's own turn is already gone, so a
 * manual /compact requested right behind one can land inside the unwind
 * window — that refusal must be waited out, not reported as a failed
 * compaction.
 */
describe("compact() busy retry", () => {
  const ACCEPTED = { response: "", compact: { state: "accepted" } };
  const BUSY = { code: -32010, message: "Cannot compact while a prompt is running" };

  it("waits out the unwind window of a just-stopped turn", async () => {
    const { server, compactRequests } = makeServer({
      compactResult: ACCEPTED,
      compactErrors: [BUSY],
    });
    const res = (await compact(server, { sessionId: SID_A }, cx)) as CompactOutcome;
    expect(compactRequests()).toBe(2);
    expect(res.__compactFailed).toBe(false);
  });

  it("fails fast while a bridge turn is still registered — that refusal is legitimate", async () => {
    const { server, compactRequests } = makeServer({
      compactResult: ACCEPTED,
      compactErrors: [BUSY, BUSY, BUSY],
    });
    server.pendingTurns.set(1, { zcodeSid: SID_Z, cancelled: false } as never);
    await expect(compact(server, { sessionId: SID_A }, cx)).rejects.toThrow(
      "Cannot compact while a prompt is running",
    );
    expect(compactRequests()).toBe(1);
  });
});

/**
 * A refused compaction must END the `compaction_update` lifecycle it began.
 * The backend refuses `session/compact` before it starts any background run
 * (prompt running, restore warning, model unavailable), so no state.updated
 * outcome can follow: the bridge is the only one left to settle it.
 */
describe("compact() refusal ends the compaction lifecycle", () => {
  const ACCEPTED = { response: "", compact: { state: "accepted" } };
  const BUSY = { code: -32010, message: "Cannot compact while a prompt is running" };

  /** A V1 connection that advertised `session.compaction`; reads its compaction updates. */
  function compactionClient(server: ZcodeAcpServer): () => Array<Record<string, unknown>> {
    const updates: Array<Record<string, unknown>> = [];
    const cx = {
      connectionContext: {},
      notify: async (method: string, params?: unknown) => {
        const update = (params as { update?: Record<string, unknown> } | undefined)?.update;
        if (method === "session/update" && update?.sessionUpdate === "compaction_update") {
          updates.push(update);
        }
      },
      request: async () => undefined,
    };
    server.clients.add(cx);
    server.clients.recordSessionCapabilities(cx, { compaction: {} });
    return () => updates;
  }

  it("ends as failed when the RPC itself fails, with the reason the caller reports", async () => {
    const { server } = makeServer({
      compactResult: ACCEPTED,
      compactErrors: [{ code: -32000, message: "boom" }],
    });
    const updates = compactionClient(server);

    await expect(compact(server, { sessionId: SID_A }, cx)).rejects.toThrow("compact failed: boom");

    await vi.waitFor(() => expect(updates()).toHaveLength(2));
    expect(updates()[0]).toMatchObject({
      sessionUpdate: "compaction_update",
      status: "in_progress",
    });
    expect(updates()[1]).toEqual({
      sessionUpdate: "compaction_update",
      compactionId: updates()[0]!.compactionId,
      status: "failed",
      error: "compact failed: boom",
    });
  });

  it("ends as failed on the prompt-running refusal (a bridge turn is registered)", async () => {
    const { server } = makeServer({ compactResult: ACCEPTED, compactErrors: [BUSY] });
    const updates = compactionClient(server);
    server.pendingTurns.set(1, { zcodeSid: SID_Z, cancelled: false } as never);

    await expect(compact(server, { sessionId: SID_A }, cx)).rejects.toThrow(
      "Cannot compact while a prompt is running",
    );

    await vi.waitFor(() => expect(updates()).toHaveLength(2));
    expect(updates()[1]).toEqual({
      sessionUpdate: "compaction_update",
      compactionId: updates()[0]!.compactionId,
      status: "failed",
      error: "compact failed: Cannot compact while a prompt is running",
    });
  });

  it("never ends an ACCEPTED compaction itself: the backend's outcome does, under the same id", async () => {
    const { server } = makeServer({ compactResult: ACCEPTED });
    server.wireBackendHooks(server.backend!);
    const updates = compactionClient(server);

    const res = (await compact(server, { sessionId: SID_A }, cx)) as CompactOutcome;
    expect(res.__compactFailed).toBe(false);

    // Accepted and the lock released, but no outcome yet: still in progress.
    await vi.waitFor(() => expect(updates()).toHaveLength(1));
    expect(updates()[0]).toMatchObject({ status: "in_progress" });

    // The backend's state.updated, through the wiring a spawned backend gets.
    server.backend!.onCompactOutcome?.(SID_Z, "session_compacted");
    await vi.waitFor(() => expect(updates()).toHaveLength(2));
    expect(updates()[1]).toEqual({
      sessionUpdate: "compaction_update",
      compactionId: updates()[0]!.compactionId,
      status: "completed",
    });
  });

  it("joins an in-flight compaction through another alias", async () => {
    const { server, compactRequests } = makeServer({ compactResult: ACCEPTED });
    server.registerSession("acp-alias", SID_Z);
    server.markBackendLoaded("acp-alias");
    server.wireBackendHooks(server.backend!);
    const updates = compactionClient(server);

    const first = compact(server, { sessionId: SID_A }, cx);
    await vi.waitFor(() => expect(compactRequests()).toBe(1));
    const second = compact(server, { sessionId: "acp-alias" }, cx);
    server.backend!.onCompactOutcome?.(SID_Z, "session_compacted");
    await expect(second).resolves.toMatchObject({ __alreadyRunning: true });
    await first;

    expect(compactRequests()).toBe(1);
    const id = updates()[0]!.compactionId;
    expect(updates().map((update) => [update.status, update.compactionId])).toEqual([
      ["in_progress", id],
      ["in_progress", id],
      ["completed", id],
      ["completed", id],
    ]);
  });

  it("ends the lifecycle when the backend reader closes after accepting", async () => {
    const { server } = makeServer({ compactResult: ACCEPTED });
    const backend = server.backend!;
    server.wireBackendHooks(backend);
    const updates = compactionClient(server);
    const request = backend.request.bind(backend);
    vi.spyOn(backend, "request").mockImplementation(async (id, method, params) => {
      if (method === "session/goal") {
        Object.defineProperty(backend, "isDead", { value: true });
        backend.onReaderDead?.();
        return { id, error: { message: "zcode backend reader exited (backend dead)" } };
      }
      return request(id, method, params);
    });

    await expect(compact(server, { sessionId: SID_A }, cx)).resolves.toMatchObject({
      __compactFailed: true,
      __lockTimeout: false,
    });
    expect(updates().map((update) => [update.status, update.compactionId])).toEqual([
      ["in_progress", updates()[0]!.compactionId],
      ["failed", updates()[0]!.compactionId],
    ]);
  });

  it("treats a broken-pipe probe after lockSeen as backend disconnect, not release", async () => {
    const { server } = makeServer({ compactResult: ACCEPTED });
    const backend = server.backend!;
    server.wireBackendHooks(backend);
    const updates = compactionClient(server);
    const request = backend.request.bind(backend);
    let probes = 0;
    vi.spyOn(backend, "request").mockImplementation(async (id, method, params) => {
      if (method === "session/goal") {
        probes++;
        if (probes === 1) {
          return {
            id,
            error: { code: -32010, message: "Cannot manage goals while a prompt is running" },
          };
        }
        Object.defineProperty(backend, "isDead", { value: true });
        backend.onReaderDead?.();
        return { id, error: { message: "zcode backend pipe broken: stdin closed" } };
      }
      return request(id, method, params);
    });

    await expect(compact(server, { sessionId: SID_A }, cx)).resolves.toMatchObject({
      __compactFailed: true,
      __lockTimeout: false,
    });
    expect(updates().map((update) => [update.status, update.compactionId])).toEqual([
      ["in_progress", updates()[0]!.compactionId],
      ["failed", updates()[0]!.compactionId],
    ]);
  });

  it("keeps the ID for a late outcome after the RPC response times out", async () => {
    const { server } = makeServer({ compactResult: ACCEPTED });
    const backend = server.backend!;
    server.wireBackendHooks(backend);
    const updates = compactionClient(server);
    const request = backend.request.bind(backend);
    vi.spyOn(backend, "request").mockImplementation((id, method, params) =>
      method === "session/compact"
        ? Promise.resolve({ id, error: { message: "timeout" }, transportError: "timeout" })
        : request(id, method, params),
    );

    await expect(compact(server, { sessionId: SID_A }, cx)).rejects.toThrow(
      "compact failed: timeout",
    );
    backend.onCompactOutcome?.(SID_Z, "session_compacted");
    expect(updates().map((update) => [update.status, update.compactionId])).toEqual([
      ["in_progress", updates()[0]!.compactionId],
      ["completed", updates()[0]!.compactionId],
    ]);
  });
});
