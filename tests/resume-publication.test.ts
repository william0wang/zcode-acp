import { randomUUID } from "node:crypto";

import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { ZcodeBackend, type EventListener } from "../src/backend/client.js";
import { lookupLazySession, recordMaterializedSession } from "../src/lazy-sessions.js";
import { ZcodeAcpServer } from "../src/server.js";
import { resetV4TrackerForTests } from "../src/v2/queue.js";
import { connect, connectV2, faces, type TestClient } from "./v2-helpers.js";

const sessionId = "editor-alias";
const params = { sessionId, cwd: process.cwd(), mcpServers: [] };
const A = "sess_old";
const B = "sess_new";
const C = "sess_chosen";
const workspace = { workspacePath: params.cwd };
const routes = ["V1 load", "V1 resume", "V2 resume"] as const;
type Route = (typeof routes)[number] | "V2 sync";

function gate() {
  let enter!: () => void;
  let release!: () => void;
  let fail!: (error: Error) => void;
  const entered = new Promise<void>((resolve) => (enter = resolve));
  const pending = new Promise<void>((resolve, reject) => {
    release = resolve;
    fail = reject;
  });
  onTestFinished(() => release());
  return {
    entered,
    release,
    fail,
    wait() {
      enter();
      return pending;
    },
  };
}

function serve() {
  const server = new ZcodeAcpServer({ serveMode: true });
  onTestFinished(() => server.dispose());
  const gates = new Map<string, ReturnType<typeof gate>>();
  function pause(sid: string, method = "session/resume") {
    const block = gate();
    gates.set(`${sid}:${method}`, block);
    return block;
  }
  const resumes: string[] = [];
  const empty = new Set<string>();
  const unloaded = new Set<string>();
  function unload(sid: string) {
    unloaded.add(sid);
    server.applyLifecycleSnapshot({ sessionId: sid, state: "unloaded" });
  }
  const sent: [string, unknown][] = [];
  const listeners = new Map<EventListener, string>();
  server.backend = {
    isDead: false,
    request: async (_id: number, method: string, p: Record<string, unknown> = {}) => {
      const sid = String(p.sessionId);
      const current = { providerId: "fixture", modelId: sid };
      const settings = {
        mode: { current: sid === A ? "yolo" : "build" },
        model: { current, available: [{ ref: current }] },
      };
      if (method === "session/resume") resumes.push(sid);
      const key = `${sid}:${method}`;
      const block = gates.get(key);
      if (block) {
        gates.delete(key);
        await block.wait();
      }
      if (unloaded.has(sid) && (method === "session/messages" || method === "session/read")) {
        return { error: { code: -32004, message: "Session is not active" } };
      }
      switch (method) {
        case "session/list":
          return { result: { sessions: [A, B, C].map((sessionId) => ({ sessionId, workspace })) } };
        case "session/resume":
          unloaded.delete(sid);
          return { result: { session: { sessionId: sid, workspace }, settings } };
        case "session/read":
          return { result: { projection: { status: "idle" }, settings } };
        case "session/messages": {
          const row = { info: { id: sid, role: "user" }, parts: [{ type: "text", text: sid }] };
          return { result: { messages: empty.has(sid) ? [] : [row] } };
        }
        case "session/subscribe":
          return { result: { eventSeq: 0 } };
        case "session/send": {
          sent.push([sid, p.content]);
          const turn = { sessionId: sid, turnId: "turn" };
          for (const [listener, target] of listeners) {
            if (sid !== target) continue;
            listener.handleEvent({
              ...turn,
              seq: 1,
              type: "turn.started",
              payload: { messageId: "msg", input: p.content },
            });
            listener.handleEvent({
              ...turn,
              seq: 2,
              type: "model.streaming",
              payload: { kind: "text_delta", delta: "ok", assistantMessageId: "reply" },
            });
            listener.handleEvent({
              ...turn,
              seq: 3,
              type: "turn.completed",
              payload: { resultType: "success" },
            });
          }
          return { result: { accepted: true } };
        }
        default:
          return { result: {} };
      }
    },
    send: () => {},
    pollServerRequests: () => [],
    registerEventListener: (sid: string, listener: EventListener) => listeners.set(listener, sid),
    unregisterEventListener: (_sid: string, listener: EventListener) => listeners.delete(listener),
  } as unknown as ZcodeBackend;
  async function expectNextPrompt(client: TestClient, target: string) {
    const response = await client.request("session/prompt", input("next"));
    await vi.waitFor(() => expect(server.pendingTurns.size).toBe(0));
    expect(sent).toEqual([[target, "next"]]);
    expect(response.result).toMatchObject({ messageId: "msg" });
  }
  return { server, pause, resumes, empty, unloaded, unload, expectNextPrompt };
}

function input(text: string) {
  return { sessionId, idempotencyKey: randomUUID(), prompt: [{ type: "text", text }] };
}

function restore(client: TestClient, route: Route) {
  const method = route === "V1 load" ? "session/load" : "session/resume";
  const replayFrom = route === "V2 resume" ? { type: "start" } : undefined;
  return send(client, method, { ...params, replayFrom });
}

// Start polling only once the backend gate has been released.
async function send(client: TestClient, method: string, params: unknown) {
  const id = randomUUID();
  await client.send({ jsonrpc: "2.0", id, method, params });
  return () =>
    vi.waitFor(() => {
      const reply = client.received.find((m) => m.id === id);
      expect(reply).toBeDefined();
      return reply!;
    });
}

afterEach(() => {
  vi.restoreAllMocks();
  resetV4TrackerForTests();
});

async function startBoth(route: Route, blockAt?: string) {
  const fixture = serve();
  const { server, pause } = fixture;
  const old = pause(A, blockAt);
  const replacement = pause(B);
  const first = route.startsWith("V2") ? await connectV2(server) : connect(faces(server));
  if (route.startsWith("V1")) await first.request("initialize", { protocolVersion: 1 });
  const peer = await connectV2(server);
  await recordMaterializedSession(sessionId, A, params.cwd);
  const answerA = await restore(first, route);
  await old.entered;
  expect(server.resolveSid(sessionId)).toBeUndefined();

  // The editor bridge's /resume has persisted B while the serve bridge is restoring A.
  await recordMaterializedSession(sessionId, B, params.cwd);
  const answerB = await restore(peer, "V2 sync");
  await replacement.entered;
  return { ...fixture, first, peer, old, replacement, answerA, answerB };
}

describe.each(routes)("%s restoring a shared alias", (route) => {
  it("still restores A if B fails before publication", async () => {
    const { server, old, replacement, answerA, answerB } = await startBoth(route);
    replacement.fail(new Error("resume refused"));
    expect((await answerB()).error).toBeDefined();
    expect(server.resolveSid(sessionId)).toBeUndefined();
    old.release();
    expect((await answerA()).error).toBeUndefined();
    expect(server.resolveSid(sessionId)).toBe(A);
  });

  it.each(["B first", "B during model repair", "A first"])(
    "routes the next prompt to B: %s",
    async (order) => {
      const { server, first, peer, old, replacement, answerA, answerB, expectNextPrompt } =
        await startBoth(
          route,
          order === "B during model repair" ? "session/read" : "session/resume",
        );
      if (order === "A first") {
        old.release();
        expect((await answerA()).error).toBeUndefined();
        expect(server.resolveSid(sessionId)).toBe(A);
      }
      replacement.release();
      expect((await answerB()).error).toBeUndefined();
      expect(server.resolveSid(sessionId)).toBe(B);
      expect(server.isBackendSessionLive(sessionId)).toBe(true);
      if (order !== "A first") {
        const stamp = vi.spyOn(server, "markBackendLoaded");
        old.release();
        const late = await answerA();
        expect
          .soft(late.error)
          .toMatchObject({ code: -32002, message: expect.stringContaining("session changed") });
        expect.soft(first.updateKinds(sessionId)).not.toContain("user_message_chunk");
        expect.soft(first.updateKinds(sessionId)).not.toContain("replay_complete");
        const holders = server.clients.holdersOf([sessionId]);
        expect.soft(holders).toHaveLength(1);
        expect.soft(holders.includes(server.clients.v2Handles().at(-1)!)).toBe(true);
        expect.soft(stamp).not.toHaveBeenCalledWith(sessionId);
      }
      expect.soft(server.resolveSid(sessionId)).toBe(B);
      expect.soft(server.resolveAcpSid(A)).toBeUndefined();
      expect.soft(server.resolveAcpSid(B)).toBe(sessionId);
      expect.soft(server.lastMode.get(sessionId)).toBe("build");
      expect.soft(server.sessionCwds.get(sessionId)).toBe(params.cwd);
      expect.soft(lookupLazySession(sessionId)?.zcodeSid).toBe(B);
      await expectNextPrompt(peer, B);
    },
  );
});

it.each(["sync", "replay", "reload after eviction"])(
  "a mapped %s of A cannot supersede the pending restore of B",
  async (refresh) => {
    const run = await startBoth("V2 sync");
    const { server, first, peer, old, replacement, answerA, answerB } = run;
    old.release();
    expect((await answerA()).error).toBeUndefined();
    expect(server.resolveSid(sessionId)).toBe(A);

    const reload = refresh === "reload after eviction" ? run.pause(A) : undefined;
    if (reload) server.applyLifecycleSnapshot({ sessionId: A, state: "unloaded" });
    const refreshed = await restore(first, refresh === "sync" ? "V2 sync" : "V2 resume");
    if (reload) await reload.entered;
    else expect((await refreshed()).error).toBeUndefined();
    expect(run.resumes).toEqual(reload ? [A, B, A] : [A, B]);
    if (refresh === "replay") expect(first.updateKinds(sessionId)).toContain("replay_complete");

    replacement.release();
    expect.soft((await answerB()).error).toBeUndefined();
    if (reload) {
      expect(server.resolveSid(sessionId)).toBe(B);
      reload.release();
      expect.soft((await refreshed()).error).toMatchObject({ code: -32002 });
      expect.soft(first.updateKinds(sessionId)).not.toContain("replay_complete");
    }
    expect.soft(server.resolveSid(sessionId)).toBe(B);
    expect.soft(server.resolveAcpSid(A)).toBeUndefined();
    expect.soft(server.lastMode.get(sessionId)).toBe("build");
    expect.soft(lookupLazySession(sessionId)?.zcodeSid).toBe(B);
    await run.expectNextPrompt(reload ? peer : first, B);
  },
);

it("a fresh disk resolution of A still supersedes B even when it joins the original flight", async () => {
  const { server, old, replacement, answerA, answerB, resumes, expectNextPrompt } =
    await startBoth("V1 resume");
  const latest = await connectV2(server);
  await recordMaterializedSession(sessionId, A, params.cwd);
  const joined = vi.spyOn(server.resumeInFlight, "get");
  const newestA = await restore(latest, "V2 sync");
  await vi.waitFor(() => expect(joined).toHaveBeenCalledWith(A));
  old.release();
  expect((await answerA()).error).toBeUndefined();
  expect((await newestA()).error).toBeUndefined();
  replacement.release();
  expect((await answerB()).error).toMatchObject({ code: -32002 });
  expect(resumes).toEqual([A, B]);
  await expectNextPrompt(latest, A);
});

it("an explicit switch away and back to A supersedes the pending restore of B", async () => {
  const run = await startBoth("V2 sync");
  const { server, first, old, replacement, answerA, answerB } = run;
  run.empty.add(A).add(C);
  old.release();
  expect((await answerA()).error).toBeUndefined();
  for (const target of [C, A]) {
    const result = await first.request("session/prompt", input(`/resume ${target}`));
    expect(result.error).toBeUndefined();
    expect(server.resolveSid(sessionId)).toBe(target);
    expect(lookupLazySession(sessionId)?.zcodeSid).toBe(target);
  }
  replacement.release();
  expect.soft((await answerB()).error).toMatchObject({ code: -32002 });
  expect.soft(server.resolveSid(sessionId)).toBe(A);
  expect.soft(server.resolveAcpSid(B)).toBeUndefined();
  await run.expectNextPrompt(first, A);
});

it("an explicit switch to B can share the pending restore of B", async () => {
  const run = await startBoth("V2 sync");
  const { server, first, old, replacement, answerA, answerB } = run;
  run.empty.add(A);
  old.release();
  expect((await answerA()).error).toBeUndefined();
  const joined = vi.spyOn(server.resumeInFlight, "get");
  const switched = await send(first, "session/prompt", input(`/resume ${B}`));
  await vi.waitFor(() => expect(joined).toHaveBeenCalledWith(B));
  replacement.release();
  expect((await answerB()).error).toBeUndefined();
  expect((await switched()).error).toBeUndefined();
  expect(run.resumes).toEqual([A, B]);
  await run.expectNextPrompt(first, B);
});

async function switchFromBToC() {
  const run = await startBoth("V2 sync");
  const { server, peer, replacement, answerB } = run;
  run.empty.add(B);
  replacement.release();
  expect((await answerB()).error).toBeUndefined();
  expect(server.resolveSid(sessionId)).toBe(B);
  const other = await connectV2(server);
  expect((await other.request("session/resume", params)).error).toBeUndefined();
  const switching = run.pause(C);
  const switched = await send(peer, "session/prompt", input(`/resume ${C}`));
  await switching.entered;
  expect(server.resolveSid(sessionId)).toBeUndefined();
  expect(lookupLazySession(sessionId)?.zcodeSid).toBe(B);
  return { ...run, other, switching, switched };
}

it("A cannot take a prompt while /resume has dropped B but has yet to register C", async () => {
  const { server, other, old, answerA, switching, switched, expectNextPrompt } =
    await switchFromBToC();
  old.release();
  expect.soft((await answerA()).error).toMatchObject({ code: -32002 });
  expect.soft(server.resolveSid(sessionId)).toBeUndefined();
  const gap = await other.request("session/prompt", input("during switch"));
  expect.soft(gap.error).toMatchObject({ code: -32002 });
  switching.release();
  expect((await switched()).error).toBeUndefined();
  expect(server.resolveSid(sessionId)).toBe(C);
  expect(lookupLazySession(sessionId)?.zcodeSid).toBe(C);
  await expectNextPrompt(other, C);
});

it("a failed switch lets a fresh restore recover B without reviving the obsolete A", async () => {
  const { server, other, old, answerA, switching, switched, expectNextPrompt } =
    await switchFromBToC();
  // Disk still says B. It becomes eligible again once the switch fails.
  const gap = await other.request("session/resume", params);
  expect.soft(gap.error).toMatchObject({ code: -32002 });
  switching.fail(new Error("adoption failed"));
  await switched();
  old.release();
  expect.soft((await answerA()).error).toMatchObject({ code: -32002 });
  expect.soft(server.resolveSid(sessionId)).toBeUndefined();
  expect((await other.request("session/resume", params)).error).toBeUndefined();
  expect(server.resolveSid(sessionId)).toBe(B);
  await expectNextPrompt(other, B);
});

it.each([{ evicted: [A, B] }, { evicted: [B] }, { evicted: [A] }, { evicted: [] }])(
  "replays B after unloading $evicted while B is still in model repair",
  async ({ evicted }) => {
    const { server, pause, resumes, old, replacement, answerA, answerB, unload } =
      await startBoth("V2 sync");
    const repair = pause(B, "session/read");
    replacement.release();
    await repair.entered;
    old.release();
    expect((await answerA()).error).toBeUndefined();
    expect(server.resolveSid(sessionId)).toBe(A);
    for (const sid of evicted) unload(sid);
    repair.release();
    expect((await answerB()).error).toBeUndefined();
    expect(server.resolveSid(sessionId)).toBe(B);
    expect.soft(server.isBackendSessionLive(sessionId)).toBe(!evicted.includes(B));

    const reader = await connectV2(server);
    const replay = await restore(reader, "V2 resume");
    expect.soft((await replay()).error).toBeUndefined();
    expect.soft(resumes).toEqual(evicted.includes(B) ? [A, B, B] : [A, B]);
    const history = reader
      .sessionUpdates(sessionId)
      .filter((m) => m.update.sessionUpdate === "user_message_chunk");
    expect(history).toMatchObject([{ update: { content: { text: B } } }]);
  },
);

it.each([false, true])(
  "respects lifecycle frames in the resume reply's chunk (teardown after success = %s)",
  async (teardown) => {
    const { server, resumes, unloaded } = serve();
    const fake = server.backend!;
    const wire = new ZcodeBackend([process.execPath, "-e", "process.stdin.resume()"], process.env);
    onTestFinished(() => wire.close());
    server.backend = wire;
    server.wireBackendHooks(wire);
    const request = wire.request.bind(wire);
    vi.spyOn(wire, "request").mockImplementation(async (...args) => {
      const reply = await fake.request(...args);
      if (args[1] !== "session/resume" || resumes.length !== 1) return reply;

      // Feed one data event to the real NDJSON reader. The entire chunk is
      // processed before the promise for the matching response resumes.
      const pending = request(...args);
      const lifecycle = (state: string) => ({
        method: "session/lifecycle/changed",
        params: { sessionId: B, state },
      });
      const success = { ...reply, id: args[0] };
      const frames = [lifecycle("starting"), lifecycle("ready"), success];
      if (teardown) {
        unloaded.add(B);
        // A duplicate response for the retired request must be ignored.
        frames.push(lifecycle("stopping"), lifecycle("unloaded"), success);
      }
      wire.proc.stdout!.emit("data", frames.map((f) => JSON.stringify(f) + "\n").join(""));
      return pending;
    });

    await recordMaterializedSession(sessionId, B, params.cwd);
    const first = await connectV2(server);
    expect((await first.request("session/resume", params)).error).toBeUndefined();
    expect(server.resolveSid(sessionId)).toBe(B);
    expect.soft(server.isBackendSessionLive(sessionId)).toBe(!teardown);
    const reader = await connectV2(server);
    const replay = await restore(reader, "V2 resume");
    expect.soft((await replay()).error).toBeUndefined();
    expect.soft(resumes).toEqual(teardown ? [B, B] : [B]);
    expect(reader.updateKinds(sessionId)).toContain("user_message_chunk");
  },
);

it.each([
  { timing: "no teardown", saved: true },
  { timing: "before success", saved: true },
  { timing: "after success", saved: true },
  { timing: "after success", saved: false },
  { timing: "during reassertion", saved: true },
  { timing: "during read", saved: false },
  { timing: "valid repair", saved: false },
  { timing: "failed replacement", saved: false },
])(
  "only the restored runtime can repair the model for the next send: $timing, saved=$saved",
  async ({ timing, saved }) => {
    const { server, expectNextPrompt, resumes, pause } = serve();
    const backend = server.backend!;
    const request = backend.request.bind(backend);
    const providerId = "account:bigmodel-individual-coding-plan";
    const flash = { providerId, modelId: "GLM-5.3-Flash" };
    const fallback = { providerId, modelId: "GLM-5.3" };
    const needsRepair = timing === "valid repair" || timing === "failed replacement";
    const retired = timing === "during read" || needsRepair;
    const available = (retired ? [fallback] : [flash, fallback]).map((ref) => ({
      ref,
      reasoning: { defaultLevel: "high" },
    }));
    let current = flash;
    const writes: string[] = [];
    const sentModels: string[] = [];
    function reactivate() {
      for (const state of ["stopping", "unloaded", "starting", "ready"] as const) {
        server.applyLifecycleSnapshot({ sessionId: B, state });
      }
    }
    if (saved) {
      server.sessionModelChoices.set(B, {
        model: providerId + "\\" + flash.modelId,
        thought: "high",
      });
    }
    let firstRead = true;
    vi.spyOn(backend, "request").mockImplementation(async (...args) => {
      const [id, method, p, , success] = args;
      const reply = await request(...args);
      if (p?.sessionId !== B) return reply;
      if (method === "session/resume") {
        if (timing === "before success") reactivate();
        success?.();
        if (timing === "after success") reactivate();
        const settings = { model: { current, available } };
        return { id, result: { session: { sessionId: B, workspace }, settings } };
      }
      if (method === "session/read") {
        if (firstRead && timing === "during read") reactivate();
        firstRead = false;
        return { id, result: { settings: { model: { current } }, projection: { status: "idle" } } };
      }
      if (method === "session/lifecycle/getState") return { id, result: { state: "ready" } };
      if (method === "session/setModel") {
        writes.push(method);
        if (timing === "during reassertion" && writes.length === 1) {
          reactivate();
          return { id, error: { message: 'Reasoning effort "high" is not supported by Flash' } };
        }
        current = p.model as typeof flash;
      }
      if (method === "session/setThoughtLevel") writes.push(method);
      if (method === "session/send") sentModels.push(current.modelId);
      return reply;
    });

    await recordMaterializedSession(sessionId, B, params.cwd);
    const client = await connectV2(server);
    const reading = timing === "failed replacement" ? pause(B, "session/read") : undefined;
    const answer = await restore(client, "V2 sync");
    if (reading) {
      await reading.entered;
      const second = pause(B);
      const retry = await restore(await connectV2(server), "V2 sync");
      await second.entered;
      second.fail(new Error("resume refused"));
      expect((await retry()).error).toBeDefined();
      reading.release();
    }
    expect((await answer()).error).toBeUndefined();
    const invalid = timing === "after success" || timing.startsWith("during");
    expect(server.isBackendSessionLive(sessionId)).toBe(!invalid);
    if (invalid)
      expect.soft(writes).toEqual(timing === "during reassertion" ? ["session/setModel"] : []);
    await expectNextPrompt(client, B);
    expect(resumes).toEqual(reading ? [B, B] : [B]);
    expect(sentModels).toEqual([needsRepair ? fallback.modelId : flash.modelId]);
  },
);

it("an unload between waiters of one resume invalidates both pending registrations", async () => {
  const { server, pause, resumes, unload } = serve();
  await recordMaterializedSession(sessionId, B, params.cwd);
  const first = await connectV2(server);
  const peer = connect(faces(server));
  await peer.request("initialize", { protocolVersion: 1 });
  const rpc = pause(B);
  const answer = await restore(first, "V2 sync");
  await rpc.entered;
  // Queue the teardown after the first waiter but before the second.
  const teardown = server.resumeInFlight.get(B)!.promise.then(() => unload(B));
  const joined = vi.spyOn(server.resumeInFlight, "get");
  const other = await restore(peer, "V1 resume");
  await vi.waitFor(() => expect(joined).toHaveBeenCalledWith(B));
  rpc.release();
  await teardown;
  expect((await answer()).error).toBeUndefined();
  expect((await other()).error).toBeUndefined();
  expect(server.isBackendSessionLive(sessionId)).toBe(false);
  expect((await first.request("session/resume", params)).error).toBeUndefined();
  expect(resumes).toEqual([B, B]);
});

it("a reconnect after teardown cannot join the previous runtime's pending history read", async () => {
  const { server, pause, resumes } = serve();
  const first = await connectV2(server);
  const peer = await connectV2(server);
  await recordMaterializedSession(sessionId, A, params.cwd);
  const history = pause(A, "session/messages");
  const answer = await restore(first, "V2 resume");
  await history.entered;
  server.applyLifecycleSnapshot({ sessionId: A, state: "stopping" });
  server.applyLifecycleSnapshot({ sessionId: A, state: "ready" });
  expect(server.resumeInFlight.has(A)).toBe(false);
  expect((await peer.request("session/resume", params)).error).toBeUndefined();
  expect(resumes).toEqual([A, A]);

  const stamp = vi.spyOn(server, "markBackendLoaded");
  history.release();
  expect((await answer()).error).toBeUndefined();
  expect(stamp).not.toHaveBeenCalled();
  expect(server.isBackendSessionLive(sessionId)).toBe(true);
});

it.each([
  ["old", false],
  ["new", false],
  ["old", true],
  ["new", true],
] as const)(
  "A restored across a restart, %s generation registers first, unload between registrations = %s",
  async (first, unload) => {
    const { server, pause, resumes } = serve();
    async function pauseDuringRepair(client: TestClient) {
      const repair = pause(A, "session/read");
      const answer = await restore(client, "V2 sync");
      await repair.entered;
      return async () => {
        repair.release();
        expect((await answer()).error).toBeUndefined();
      };
    }
    await recordMaterializedSession(sessionId, A, params.cwd);
    const old = await pauseDuringRepair(await connectV2(server));
    server.resetBackendGeneration();
    const stamp = vi.spyOn(server, "markBackendLoaded");
    const peer = await connectV2(server);
    const current = await pauseDuringRepair(peer);
    expect(server.resolveSid(sessionId)).toBeUndefined();

    const [finishFirst, finishLast] = first === "old" ? [old, current] : [current, old];
    await finishFirst();
    if (unload) server.applyLifecycleSnapshot({ sessionId: A, state: "unloaded" });
    await finishLast();
    expect.soft(server.isBackendSessionLive(sessionId)).toBe(!unload);
    expect.soft(stamp).toHaveBeenCalledTimes(1);
    expect((await peer.request("session/resume", params)).error).toBeUndefined();
    expect(resumes).toEqual(unload ? [A, A, A] : [A, A]);
  },
);

it("B cannot inherit A's loaded stamp after the backend restarts during B's model repair", async () => {
  const { server, pause, resumes } = serve();
  const first = await connectV2(server);
  const peer = await connectV2(server);
  // Resolve A first but keep its backend RPC in the next generation.
  server.notifyTurnActiveSince.set(A, Date.now());
  const waiting = vi.spyOn(server.notifyTurnActiveSince, "get");
  await recordMaterializedSession(sessionId, A, params.cwd);
  const answerA = await restore(first, "V2 sync");
  await vi.waitFor(() => expect(waiting).toHaveBeenCalledWith(A));
  const repair = pause(B, "session/read");
  await recordMaterializedSession(sessionId, B, params.cwd);
  const answerB = await restore(peer, "V2 sync");
  await repair.entered;
  server.resetBackendGeneration();
  server.notifyTurnActiveSince.delete(A);
  expect((await answerA()).error).toBeUndefined();
  expect(server.resolveSid(sessionId)).toBe(A);
  expect(server.isBackendSessionLive(sessionId)).toBe(true);
  repair.release();
  expect((await answerB()).error).toBeUndefined();
  expect(server.resolveSid(sessionId)).toBe(B);
  expect.soft(server.isBackendSessionLive(sessionId)).toBe(false);
  expect((await peer.request("session/resume", params)).error).toBeUndefined();
  expect(resumes).toEqual([B, A, B]);
});
