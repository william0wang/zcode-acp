import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { createdBackends } = vi.hoisted(() => ({
  createdBackends: [] as Array<{
    argv: string[];
    env: NodeJS.ProcessEnv;
    sanitizeWatchdog: boolean;
    isDead: boolean;
    onV4Frame?: (params: unknown) => void;
    onLifecycleChanged?: (snap: unknown) => void;
    onCompactOutcome?: (sid: string, reason: string) => void;
    onReaderDead?: () => void;
    onStartupProgress?: (method: string, params: Record<string, unknown>) => void;
    providerRuntimeHeadersResponder?: unknown;
    officialMcpAuthHeadersResponder?: unknown;
    credentialCipherResponder?: unknown;
    agentAlwaysBackgroundEnabled?: boolean;
    memoryEnabled?: boolean;
    pollServerRequests: () => unknown[];
    close: () => Promise<void>;
  }>,
}));

vi.mock("../src/backend/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/backend/index.js")>();
  class FakeZcodeBackend {
    isDead = false;
    onV4Frame?: (params: unknown) => void;
    onLifecycleChanged?: (snap: unknown) => void;
    onCompactOutcome?: (sid: string, reason: string) => void;
    onReaderDead?: () => void;
    onStartupProgress?: (method: string, params: Record<string, unknown>) => void;
    providerRuntimeHeadersResponder?: unknown;
    officialMcpAuthHeadersResponder?: unknown;
    credentialCipherResponder?: unknown;
    agentAlwaysBackgroundEnabled?: boolean;
    memoryEnabled?: boolean;
    constructor(
      public argv: string[],
      public env: NodeJS.ProcessEnv,
      public sanitizeWatchdog = false,
    ) {
      createdBackends.push(this);
    }
    pollServerRequests(): unknown[] {
      return [];
    }
    async close(): Promise<void> {
      this.isDead = true;
    }
  }
  return {
    ...actual,
    ZcodeBackend: FakeZcodeBackend,
    resolveZcodeCommand: () => ["fake-node", "fake-zcode.cjs"],
    backendRuntimeProblem: () => null,
    loadZcodeCredentials: () => ({}),
    mergeEnvWithCreds: () => ({}),
    builtinProviderEnv: () => ({}),
    zcodeDataBaseDirEnv: () => ({}),
  };
});

vi.mock("../src/config/deferred-probe-capability.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../src/config/deferred-probe-capability.js")>();
  return {
    ...actual,
    boundDeferredProbeCommand: (argv: string[]) => argv,
    desktopBundleAtLeast: () => false,
  };
});

vi.mock("../src/config/workflow-gate.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/config/workflow-gate.js")>();
  return {
    ...actual,
    resolveWorkflowGate: async () => ({ mode: "disabled", enabled: false, source: "test" }),
    ensureWorkflowPolicyPushed: () => undefined,
  };
});

vi.mock("../src/remote/login-shell-env.js", () => ({
  envWithLoginShell: async () => ({}),
}));

vi.mock("../src/backend/sandbox.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/backend/sandbox.js")>();
  return {
    ...actual,
    ensureGlobalSandboxConfig: async () => undefined,
    sandboxActive: () => false,
  };
});

import { ZcodeAcpServer } from "../src/server.js";
import {
  conversationOf,
  ingestV4Frame,
  onV4StateReleased,
  resetV4TrackerForTests,
  revisionSource,
} from "../src/v2/queue.js";

const ZSID = "zs_live";
const OTHER_ZSID = "zs_other";
const ACP_SID = "sess_live";

function snapshotFrame(
  sessionId: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    frame: {
      topic: `conversation/${sessionId}`,
      payload: {
        kind: "snapshot",
        snapshot: {
          sessionId,
          logEpoch: "epoch-live",
          revision: 7,
          control: { phase: "running" },
          queue: { items: [{ queueItemId: "q1", text: "queued" }], autoDrain: true },
          ...extra,
        },
      },
    },
  };
}

let releaseCalls: Array<string | undefined> = [];
let recordReleases = false;
onV4StateReleased((zcodeSid) => {
  if (recordReleases) releaseCalls.push(zcodeSid);
});

describe("catalogProbe v4 tracker isolation", () => {
  let homeDir: string;
  let servers: ZcodeAcpServer[];

  const track = (server: ZcodeAcpServer) => {
    servers.push(server);
    return server;
  };

  beforeEach(() => {
    homeDir = mkdtempSync(join(tmpdir(), "zcode-acp-probe-isolation-"));
    vi.stubEnv("HOME", homeDir);
    vi.stubEnv("USERPROFILE", homeDir);
    vi.stubEnv("ZCODE_HOME", join(homeDir, ".zcode"));
    vi.stubEnv("XDG_CONFIG_HOME", join(homeDir, ".config"));
    vi.stubEnv("ZCODE_ACP_LANG", "en");
    createdBackends.length = 0;
    servers = [];
    releaseCalls = [];
    recordReleases = true;
    ingestV4Frame(snapshotFrame(ZSID));
    releaseCalls = [];
  });

  afterEach(() => {
    recordReleases = false;
    for (const server of servers) server.dispose();
    resetV4TrackerForTests();
    vi.unstubAllEnvs();
    rmSync(homeDir, { recursive: true, force: true });
  });

  it("probe resetBackendGeneration leaves live v4 state and release hooks untouched", () => {
    const probe = track(new ZcodeAcpServer({ catalogProbe: true }));
    const beforeGen = probe.backendGeneration;
    probe.markBackendLoaded("probe-session");

    probe.resetBackendGeneration();

    expect(probe.backendGeneration).toBe(beforeGen + 1);
    expect(probe.isBackendSessionLive("probe-session")).toBe(false);
    expect(conversationOf(ZSID)).toMatchObject({
      sessionId: ZSID,
      logEpoch: "epoch-live",
      revision: 7,
      control: { phase: "running" },
      queue: { items: [{ queueItemId: "q1", text: "queued" }], autoDrain: true },
    });
    expect(revisionSource(ZSID)()).toEqual({ revision: 7, logEpoch: "epoch-live" });
    expect(releaseCalls).toEqual([]);
  });

  it("probe applyLifecycleSnapshot leaves live v4 state and release hooks untouched", () => {
    const probe = track(new ZcodeAcpServer({ catalogProbe: true }));

    probe.applyLifecycleSnapshot({ sessionId: ZSID, state: "unloaded" });

    expect(conversationOf(ZSID)).toMatchObject({
      sessionId: ZSID,
      logEpoch: "epoch-live",
      revision: 7,
      control: { phase: "running" },
      queue: { items: [{ queueItemId: "q1", text: "queued" }], autoDrain: true },
    });
    expect(revisionSource(ZSID)()).toEqual({ revision: 7, logEpoch: "epoch-live" });
    expect(releaseCalls).toEqual([]);
  });

  it("probe ensureBackend does not wipe live v4 state or wire onV4Frame into the tracker", async () => {
    const probe = track(new ZcodeAcpServer({ catalogProbe: true }));
    const backend = await probe.ensureBackend();

    expect(createdBackends).toHaveLength(1);
    expect(backend.onV4Frame).toBeUndefined();
    expect(conversationOf(ZSID)).toMatchObject({
      sessionId: ZSID,
      logEpoch: "epoch-live",
      revision: 7,
      control: { phase: "running" },
      queue: { items: [{ queueItemId: "q1", text: "queued" }], autoDrain: true },
    });
    expect(revisionSource(ZSID)()).toEqual({ revision: 7, logEpoch: "epoch-live" });
    expect(releaseCalls).toEqual([]);
    expect(conversationOf(OTHER_ZSID)).toBeUndefined();
  });

  it("normal ensureBackend still wires onV4Frame into the global v4 tracker", async () => {
    const normal = track(new ZcodeAcpServer());
    const backend = await normal.ensureBackend();

    expect(createdBackends).toHaveLength(1);
    expect(backend.onV4Frame).toBeTypeOf("function");
    expect(backend.credentialCipherResponder).toBeTypeOf("function");
    expect(conversationOf(ZSID)).toBeUndefined();
    expect(releaseCalls).toEqual([undefined]);

    backend.onV4Frame?.(
      snapshotFrame(OTHER_ZSID, {
        logEpoch: "epoch-normal",
        revision: 11,
        control: { phase: "idle" },
      }),
    );
    expect(conversationOf(OTHER_ZSID)).toMatchObject({
      sessionId: OTHER_ZSID,
      logEpoch: "epoch-normal",
      revision: 11,
      control: { phase: "idle" },
    });
    expect(revisionSource(OTHER_ZSID)()).toEqual({ revision: 11, logEpoch: "epoch-normal" });
  });

  it("normal resetBackendGeneration still clears global v4 state and fires release hooks", () => {
    const normal = track(new ZcodeAcpServer());
    normal.resetBackendGeneration();

    expect(conversationOf(ZSID)).toBeUndefined();
    expect(revisionSource(ZSID)()).toBeUndefined();
    expect(releaseCalls).toEqual([undefined]);
  });

  it("normal applyLifecycleSnapshot still clears the session v4 state and fires release hooks", () => {
    const normal = track(new ZcodeAcpServer());
    normal.registerSession(ACP_SID, ZSID);
    normal.markBackendLoaded(ACP_SID);
    ingestV4Frame(snapshotFrame(OTHER_ZSID, { logEpoch: "epoch-other", revision: 2 }));

    normal.applyLifecycleSnapshot({ sessionId: ZSID, state: "unloaded" });

    expect(normal.isBackendSessionLive(ACP_SID)).toBe(false);
    expect(conversationOf(ZSID)).toBeUndefined();
    expect(revisionSource(ZSID)()).toBeUndefined();
    expect(releaseCalls).toEqual([ZSID]);
    expect(conversationOf(OTHER_ZSID)).toMatchObject({
      sessionId: OTHER_ZSID,
      logEpoch: "epoch-other",
      revision: 2,
    });
  });
});
