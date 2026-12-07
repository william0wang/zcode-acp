import * as acp from "@agentclientprotocol/sdk/unstable";
import { expect, it, vi } from "vitest";
const state = vi.hoisted(() => ({ probe: vi.fn() }));
vi.mock("../src/config/initial-model-catalog.js", () => ({
  probeInitialModelCatalog: state.probe,
}));
vi.mock("../src/lazy-sessions.js", () => ({
  rememberLazySession: () => {},
  recordAdvertisedModel: () => {},
  lookupLazySession: () => undefined,
}));
vi.mock("../src/tasks-index.js", () => ({ reviveTombstonesOnActivity: async () => 0 }));
import { newSession } from "../src/handlers/session.js";
import { ZcodeAcpServer } from "../src/server.js";
const snapshot = {
  session: { sessionId: "probe" },
  settings: {
    model: {
      current: { providerId: "p", modelId: "m" },
      available: [{ ref: { providerId: "p", modelId: "m" } }],
    },
  },
};
const snapshotB = {
  session: { sessionId: "probe-b" },
  settings: {
    model: {
      current: { providerId: "q", modelId: "n" },
      available: [{ ref: { providerId: "q", modelId: "n" } }],
    },
  },
};
function client() {
  const notify = vi.fn(async (_method: string, _params?: unknown) => {});
  return { notify, context: { notify, connectionContext: {} } as unknown as acp.AgentContext };
}
function deferred() {
  let release!: (value: typeof snapshot | null) => void;
  const promise = new Promise<typeof snapshot | null>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

it("withholds the first responses until the shared cold flight lands, deduplicates per cwd and caches", async () => {
  state.probe.mockReset();
  const releases: Array<(value: typeof snapshot) => void> = [];
  state.probe.mockImplementation(() => new Promise((resolve) => releases.push(resolve)));
  const server = new ZcodeAcpServer();
  const cwd = process.env.HOME!;
  const one = client();
  const two = client();
  const cold = [
    newSession(server, { cwd, mcpServers: [] }, one.context),
    newSession(server, { cwd, mcpServers: [] }, two.context),
  ];
  // Concurrent cold sessions of one workspace share ONE probe flight.
  await vi.waitFor(() => expect(state.probe).toHaveBeenCalledTimes(1));
  let settled = false;
  void cold[0]!.then(() => {
    settled = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  // #491: the response waits for the probe — T3 Code validates only the first
  // response's menu, so it must not answer before the authoritative snapshot.
  expect(settled).toBe(false);
  releases[0]!(snapshot);
  const [r1, r2] = await Promise.all(cold);
  for (const r of [r1, r2]) {
    expect(r.configOptions?.find((o) => o.id === "model")).toMatchObject({
      currentValue: "p\\m",
    });
  }
  await vi.waitFor(() => expect(server.initialCatalogCache.has(cwd)).toBe(true));
  // The probe result rides the response — no follow-up notification exists.
  expect(one.notify).not.toHaveBeenCalled();
  expect(two.notify).not.toHaveBeenCalled();
  // A warm cwd answers from the cache without a second probe.
  const warm = await newSession(server, { cwd, mcpServers: [] }, client().context);
  expect(warm.configOptions?.find((o) => o.id === "model")).toMatchObject({
    currentValue: "p\\m",
  });
  expect(state.probe).toHaveBeenCalledTimes(1);
  server.dispose();
});

it.each(["generation", "disposed", "failure"])(
  "answers a cold session/new (degraded, uncached) when the flight dies of %s",
  async (scenario) => {
    state.probe.mockReset();
    const probe = deferred();
    state.probe.mockReturnValue(probe.promise);
    const server = new ZcodeAcpServer();
    const c = client();
    const cwd = process.env.HOME!;
    const creating = newSession(server, { cwd, mcpServers: [] }, c.context);
    await vi.waitFor(() => expect(state.probe).toHaveBeenCalledOnce());
    if (scenario === "generation") server.resetBackendGeneration();
    if (scenario === "disposed") server.dispose();
    probe.release(scenario === "failure" ? null : snapshot);
    // The stale-generation / disposed / failed flight resolves null inside the
    // request, so the response still answers — with the local projection.
    const resp = await creating;
    expect(resp.sessionId).toBeTruthy();
    expect(server.initialCatalogCache.has(cwd)).toBe(false);
    expect(c.notify).not.toHaveBeenCalled();
    server.dispose();
  },
);

it("delivers each workspace's result only to its own sessions", async () => {
  state.probe.mockReset();
  const a = deferred();
  const b = deferred();
  state.probe.mockImplementation((cwd: string) =>
    cwd === process.env.HOME ? a.promise : b.promise,
  );
  const server = new ZcodeAcpServer();
  const sa = newSession(server, { cwd: process.env.HOME!, mcpServers: [] }, client().context);
  const sb = newSession(server, { cwd: process.cwd(), mcpServers: [] }, client().context);
  await vi.waitFor(() => expect(state.probe).toHaveBeenCalledTimes(2));
  b.release(snapshotB);
  const rb = await sb;
  expect(rb.configOptions?.find((o) => o.id === "model")).toMatchObject({
    currentValue: "q\\n",
  });
  let aSettled = false;
  void sa.then(() => {
    aSettled = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  expect(aSettled).toBe(false);
  a.release(snapshot);
  const ra = await sa;
  expect(ra.configOptions?.find((o) => o.id === "model")).toMatchObject({
    currentValue: "p\\m",
  });
  server.dispose();
});
