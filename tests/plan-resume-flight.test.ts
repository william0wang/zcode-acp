/**
 * The Plan switch across a resume flight (the "Plan mode is INVISIBLE to
 * every v3 read" hole): a load or reload that rebuilds the session's runtime
 * retires the bridge's Plan record, and the v3 wire carries no Plan flag to
 * read it back — so a Plan session came back advertised at, and on a reload
 * announced at, its base mode (observed live 2026-12-08: a session entered
 * Plan, the hub restarted, the reconnect's reload took a resume flight and
 * the mode chip showed the base mode until the session left Plan). The v4
 * conversation snapshot does carry the switch (`config.planEnabled`, seeded
 * from the runtime upstream), so the V2 face reads the record back from it.
 *
 * Harness: the real router over an in-memory transport (tests/v2-helpers.ts)
 * on a fake backend that answers `v4/conversation/subscribe` and then pushes
 * the snapshot frame, the way the backend does.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ZcodeBackend } from "../src/backend/client.js";
import { reloadBackendSession } from "../src/handlers/session.js";
import { ZcodeAcpServer } from "../src/server.js";
import { ingestV4Frame, resetV4TrackerForTests } from "../src/v2/queue.js";
import { connect, connectV2, faces, type TestClient } from "./v2-helpers.js";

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

vi.mock("../src/config/initial-model-catalog.js", () => ({
  probeInitialModelCatalog: async () => null,
}));

const ACP = "sess_ac";
const ZSID = "zs_ac";

/** What the fake backend's v4 face does: a snapshot carrying the switch, none, or a silent ACK. */
type V4 =
  | { kind: "snapshot"; planEnabled?: boolean; mode?: string }
  | { kind: "none" }
  | { kind: "silent" };

/** session/read and session/resume on the v3 wire: `mode` carries `current` ALONE. */
function settings() {
  return {
    mode: { current: "guarded" },
    model: { current: { providerId: "fixture", modelId: "GLM-5.4" } },
    thoughtLevel: { current: "high", available: [{ value: "high", label: "high" }] },
  };
}

/** The fake's pending snapshot pushes — cleared after each test so none lands in a later one. */
const timers = new Set<ReturnType<typeof setTimeout>>();

function makeBackend(v4: V4): { backend: ZcodeBackend; counts: Map<string, number> } {
  const counts = new Map<string, number>();
  let subscriptions = 0;
  const backend = {
    isDead: false,
    request: async (_id: number, method: string) => {
      counts.set(method, (counts.get(method) ?? 0) + 1);
      switch (method) {
        case "session/read":
          return { result: { projection: { status: "idle" }, settings: settings() } };
        case "session/resume":
          return { result: { session: { sessionId: ZSID }, settings: settings() } };
        case "session/messages":
          return { result: { messages: [] } };
        case "v4/conversation/subscribe": {
          if (v4.kind === "none") {
            return { error: { code: -32601, message: "Method not found" } };
          }
          subscriptions += 1;
          if (v4.kind === "snapshot") {
            timers.add(
              setTimeout(
                () =>
                  ingestV4Frame({
                    frame: {
                      topic: `conversation/${ZSID}`,
                      payload: {
                        kind: "snapshot",
                        snapshot: {
                          logEpoch: "epoch-1",
                          revision: 1,
                          config: { mode: v4.mode ?? "guarded", planEnabled: v4.planEnabled },
                        },
                      },
                    },
                  }),
                5,
              ),
            );
          }
          return {
            result: { ack: { subscriptionId: `sub-${subscriptions}`, mode: "snapshot" } },
          };
        }
        default:
          return { result: {} };
      }
    },
    send: () => {},
    pollServerRequests: () => [],
    registerEventListener: () => {},
    unregisterEventListener: () => {},
  } as unknown as ZcodeBackend;
  return { backend, counts };
}

const cwd = () => `${process.env.HOME}/ws`;

/**
 * A session this bridge process knows, as its id mapping was recovered from
 * the store: `resident` marks it loaded in this backend (true) or leaves the
 * stamp unset, the state a fresh bridge process starts from (false).
 */
function setup(
  v4: V4,
  { resident = true }: { resident?: boolean } = {},
): { server: ZcodeAcpServer; counts: Map<string, number> } {
  const server = new ZcodeAcpServer();
  const { backend, counts } = makeBackend(v4);
  server.backend = backend;
  server.registerSession(ACP, ZSID);
  server.sessionCwds.set(ACP, cwd());
  if (resident) server.markBackendLoaded(ACP);
  return { server, counts };
}

/** A V2 connection holding the session, the way the desktop client attaches. */
async function attach(server: ZcodeAcpServer): Promise<TestClient> {
  const client = await connectV2(server);
  server.clients.v2Handles().at(-1)!.attached.add(ACP);
  return client;
}

/** The current value of the `mode` option in a config option list. */
function modeOf(options: unknown): string | undefined {
  const list = Array.isArray(options) ? (options as Array<Record<string, unknown>>) : [];
  const mode = list.find((o) => o && (o.configId === "mode" || o.id === "mode"));
  return mode ? String(mode.currentValue) : undefined;
}

/** A request the harness may take longer than its usual 1s to answer. */
async function slowRequest(
  client: TestClient,
  method: string,
  params: unknown,
): Promise<Record<string, unknown>> {
  const id = 9_000 + Math.floor(Math.random() * 1_000);
  await client.send({ jsonrpc: "2.0", id, method, params });
  await vi.waitFor(() => expect(client.received.some((m) => m.id === id)).toBe(true), {
    timeout: 8_000,
  });
  return client.received.find((m) => m.id === id)!;
}

/** Age the session's resident stamp past the liveness TTL: the next load takes a resume flight. */
function goStale(server: ZcodeAcpServer): void {
  server.backendLoadedSessions.set(ACP, Date.now() - 10 * 60_000);
}

beforeEach(() => vi.stubEnv("ZCODE_ACP_LANG", "en"));
afterEach(() => {
  vi.unstubAllEnvs();
  for (const timer of timers) clearTimeout(timer);
  timers.clear();
  resetV4TrackerForTests();
});

describe("Plan switch across a resume flight (V2 face)", () => {
  it("a load that takes a flight answers a Plan session at `plan`", async () => {
    // The live 15:11 shape: the record existed, the flight retired it.
    const { server, counts } = setup({ kind: "snapshot", planEnabled: true });
    server.notePlanState(ZSID, true);
    const client = await attach(server);
    goStale(server);

    const response = await client.request("session/resume", { sessionId: ACP, cwd: cwd() });

    expect(response.error).toBeUndefined();
    expect(counts.get("session/resume")).toBe(1);
    expect(modeOf((response.result as { configOptions?: unknown }).configOptions)).toBe("plan");
    expect(server.planStateOf(ZSID)).toBe(true);
  });

  it("a cold bridge reads the switch the running session was resumed with", async () => {
    // A fresh bridge process holds no stamp and no Plan record: its first
    // load of the session takes the flight.
    const { server } = setup({ kind: "snapshot", planEnabled: true }, { resident: false });
    const client = await attach(server);

    const response = await client.request("session/resume", { sessionId: ACP, cwd: cwd() });

    expect(response.error).toBeUndefined();
    expect(modeOf((response.result as { configOptions?: unknown }).configOptions)).toBe("plan");
    expect(server.planStateOf(ZSID)).toBe(true);
  });

  it("a session that is not in Plan keeps its base mode, confirmed off", async () => {
    const { server } = setup({ kind: "snapshot", planEnabled: false });
    const client = await attach(server);
    goStale(server);

    const response = await client.request("session/resume", { sessionId: ACP, cwd: cwd() });

    expect(modeOf((response.result as { configOptions?: unknown }).configOptions)).toBe("guarded");
    expect(server.planStateOf(ZSID)).toBe(false);
  });

  it("a backend without the v4 face keeps the v3 answer and does not wait", async () => {
    const { server, counts } = setup({ kind: "none" });
    const client = await attach(server);
    goStale(server);
    const started = Date.now();

    const response = await client.request("session/resume", { sessionId: ACP, cwd: cwd() });

    expect(response.error).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(1_500);
    expect(modeOf((response.result as { configOptions?: unknown }).configOptions)).toBe("guarded");
    expect(server.planStateOf(ZSID)).toBeUndefined();
    // The load's own read, and the attach's regular subscription after it.
    expect(counts.get("v4/conversation/subscribe")).toBe(2);
  });

  it("a subscription that never delivers its snapshot is abandoned within the bound", async () => {
    const { server } = setup({ kind: "silent" });
    const client = await attach(server);
    goStale(server);
    const started = Date.now();

    const response = await slowRequest(client, "session/resume", {
      sessionId: ACP,
      cwd: cwd(),
    });

    // Bounded: the load answers shortly after the 2s wait, never hanging.
    expect(Date.now() - started).toBeLessThan(6_000);
    expect(response.error).toBeUndefined();
    expect(modeOf((response.result as { configOptions?: unknown }).configOptions)).toBe("guarded");
    expect(server.planStateOf(ZSID)).toBeUndefined();
  }, 10_000);

  it("a V1 load keeps its v3-only path: no v4 subscription", async () => {
    const { server, counts } = setup({ kind: "snapshot", planEnabled: true });
    const client = connect(faces(server));
    await client.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
    goStale(server);

    const response = await client.request("session/load", { sessionId: ACP, cwd: cwd() });

    expect(response.error).toBeUndefined();
    expect(counts.get("session/resume")).toBe(1);
    expect(counts.get("v4/conversation/subscribe")).toBeUndefined();
    expect(modeOf((response.result as { configOptions?: unknown }).configOptions)).toBe("guarded");
  });
});

describe("Plan switch across an eviction reload", () => {
  it("with a V2 holder the reload announces the Plan session at `plan`", async () => {
    const { server } = setup({ kind: "snapshot", planEnabled: true });
    server.notePlanState(ZSID, true);
    server.lastMode.set(ACP, "build"); // a stale display: the broadcast must correct it
    const client = await attach(server);

    await reloadBackendSession(server, ACP, ZSID);

    const frames = client
      .sessionUpdates(ACP)
      .filter((p) => p.update.sessionUpdate === "config_option_update");
    expect(modeOf(frames.at(-1)?.update.configOptions)).toBe("plan");
    expect(server.lastMode.get(ACP)).toBe("plan");
    expect(server.planStateOf(ZSID)).toBe(true);
  });

  it("leaves a display already on `plan` alone", async () => {
    const { server } = setup({ kind: "snapshot", planEnabled: true });
    server.notePlanState(ZSID, true);
    server.lastMode.set(ACP, "plan");
    const client = await attach(server);

    await reloadBackendSession(server, ACP, ZSID);

    const modes = client
      .sessionUpdates(ACP)
      .filter((p) => p.update.sessionUpdate === "config_option_update")
      .map((p) => modeOf(p.update.configOptions));
    expect(modes).not.toContain("guarded");
    expect(server.lastMode.get(ACP)).toBe("plan");
  });

  it("a V1-only session keeps the v3 answer: the base mode is announced", async () => {
    // No V2 holder → no v4 subscription for a face that never asked for it.
    const { server, counts } = setup({ kind: "snapshot", planEnabled: true });
    server.notePlanState(ZSID, true);
    server.lastMode.set(ACP, "plan");

    await reloadBackendSession(server, ACP, ZSID);

    expect(counts.get("v4/conversation/subscribe")).toBeUndefined();
    expect(server.lastMode.get(ACP)).toBe("guarded");
    expect(server.planStateOf(ZSID)).toBeUndefined();
  });
});
