import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";

import type * as acp from "@agentclientprotocol/sdk/unstable";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";

import { emitConfigOptionUpdate } from "../src/config/options.js";
import { dispatchEvent } from "../src/handlers/dispatch.js";
import { setConfigOptionHandler } from "../src/handlers/session.js";
import {
  loadAliasesByZcodeSid,
  lookupLazySession,
  lookupModelChoiceByZcodeSid,
  recordAdvertisedModel,
  recordMaterializedSession,
  recordModelChoice,
  rememberLazySession,
  resolveMaterializedSessionIds,
} from "../src/lazy-sessions.js";
import { retireSession } from "../src/remote/session-close-endpoint.js";
import { ZcodeAcpServer } from "../src/server.js";
import * as lock from "../src/settings/file-lock.js";
import { startSavedWorkflow } from "../src/settings/workflow.js";

// Exercise the real lock and atomic rename under the suite's hermetic HOME.
let home: string;
let file: string;
beforeEach(() => {
  home = mkdtempSync(path.join(homedir(), "aliases-"));
  file = path.join(home, "v2", "acp-lazy-sessions.json");
  vi.stubEnv("ZCODE_HOME", home);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it.each(["new", "materialize", "advertise", "choice"] as const)(
  "%s waits for the holder and merges its latest records at the original path",
  async (operation) => {
    const a = { cwd: "/a", createdAt: Date.now() };
    const b = { cwd: "/b", createdAt: 1, zcodeSid: "z_b" };
    const patch = { thought: "", at: 42 };
    const latest = { ...a, modelChoice: { model: "p\\m", thought: "high", at: 41 } };
    let pending: Promise<void>;
    await lock.withFileLock(file, async () => {
      const before = JSON.stringify({ a, b: { ...a, cwd: "/b" } });
      writeFileSync(file, before);
      const write = {
        new: () => rememberLazySession("c", "/c"),
        materialize: () => recordMaterializedSession("a", "z_a", "/other"),
        advertise: () => recordAdvertisedModel("a", "menu"),
        choice: () => recordModelChoice("a", patch),
      };
      pending = write[operation]();
      patch.thought = "changed";
      vi.stubEnv("ZCODE_HOME", path.join(home, "other"));
      await rememberLazySession("other", "/other");
      expect.soft(readFileSync(file, "utf8")).toBe(before);
      writeFileSync(file, JSON.stringify({ a: latest, b }));
    });
    await pending!;
    expect(lookupLazySession("other")?.cwd).toBe("/other");
    expect(lookupLazySession("a")).toBeUndefined();
    vi.stubEnv("ZCODE_HOME", home);
    expect(lookupLazySession("b")).toEqual(b);
    expect(loadAliasesByZcodeSid().get("z_b")).toBe("b");
    if (operation === "new") expect(lookupLazySession("c")?.cwd).toBe("/c");
    if (operation === "materialize") expect(loadAliasesByZcodeSid().get("z_a")).toBe("a");
    expect(lookupLazySession("a")).toEqual({
      ...latest,
      ...(operation === "materialize" ? { zcodeSid: "z_a" } : {}),
      ...(operation === "advertise" ? { advertisedModel: "menu" } : {}),
      ...(operation === "choice" ? { modelChoice: { model: "p\\m", thought: "", at: 42 } } : {}),
    });
    expect(existsSync(file + ".lock")).toBe(false);
  },
);

it("filters immediately but prunes only still-unused aliases under the lock", async () => {
  const expired = { cwd: "/old", createdAt: 1 };
  const used = { ...expired, zcodeSid: "z_b" };
  const legacy = { cwd: "/added", zcodeSid: "z_c" };
  await lock.withFileLock(file, async () => {
    const before = JSON.stringify({ a: expired, b: expired });
    writeFileSync(file, before);
    const acquire = vi.spyOn(lock, "withFileLock");
    expect(resolveMaterializedSessionIds(["a", "b"])).toEqual([]);
    expect(acquire).not.toHaveBeenCalled();
    expect(lookupLazySession("b")).toBeUndefined();
    expect(lookupLazySession("a")).toBeUndefined();
    expect.soft(acquire).toHaveBeenCalledTimes(1);
    await setImmediate();
    expect.soft(readFileSync(file, "utf8")).toBe(before);
    writeFileSync(file, JSON.stringify({ a: expired, b: used, broken: null, c: legacy }));
  });
  // Join the FIFO behind the cleanup without triggering another lookup.
  await lock.withFileLock(file, async () => {
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ b: used, c: legacy });
  });
});

it("skips missing aliases and timestamp-only patches without rewriting the file", async () => {
  const row = { cwd: "/a", zcodeSid: "z", modelChoice: { thought: "", at: 1 } };
  const before = JSON.stringify({ constructor: row, broken: null });
  await lock.withFileLock(file, async () => writeFileSync(file, before));
  await recordModelChoice("constructor", { thought: "", at: 2 });
  await recordModelChoice("toString", { model: "absent" });
  expect(readFileSync(file, "utf8")).toBe(before);
});

it("keeps an unreadable store and never bypasses a failed lock", async () => {
  await lock.withFileLock(file, async () => writeFileSync(file, "{"));
  await rememberLazySession("a", "/a");
  expect.soft(readFileSync(file, "utf8")).toBe("{");
  writeFileSync(file, "{}");
  vi.spyOn(lock, "withFileLock").mockRejectedValueOnce(new Error("lock timeout"));
  await rememberLazySession("b", "/b");
  expect(readFileSync(file, "utf8")).toBe("{}");
});

it("dispatches a workflow before close and keeps the caller's alias", async (ctx) => {
  const server = new ZcodeAcpServer();
  ctx.onTestFinished(() => server.dispose());
  server.backendWorkflowGate = Promise.resolve({
    enabled: true,
    mode: "alwaysOn",
    source: "remote",
  });
  const events: string[] = [];
  server.backend = {
    isDead: false,
    send: (method: string) => events.push(method),
    registerEventListener: () => {},
    unregisterEventListener: () => {},
    request: async (_id: number, method: string, params: { type: string }) => {
      if (method === "session/create") return { result: { session: { sessionId: "z" } } };
      if (method === "v4/command") {
        events.push(params.type);
        return { result: { status: "accepted", result: { runId: "run" } } };
      }
      return { result: {} };
    },
  } as unknown as ZcodeAcpServer["backend"];
  server.pendingSessions.set("a", { cwd: home });
  await rememberLazySession("a", home);
  let done = false;
  let response: Promise<unknown>;
  await lock.withFileLock(file, async () => {
    response = startSavedWorkflow(server, { acpSessionId: "a", name: "example" }).then((result) => {
      done = true;
      return result;
    });
    await vi.waitFor(() => expect(server.workflowRunNames.get("run")).toBe("example"));
    await retireSession(server, "a", { force: true });
    expect(done).toBe(false);
  });
  expect(await response!).toEqual({ acpSessionId: "a", runId: "run" });
  expect(events).toEqual(["startSavedWorkflow", "session/close"]);
  expect(server.resolveSid("a")).toBe("z");
  expect(server.resolveAcpSid("z")).toBe("a");
  expect(lookupLazySession("a")?.zcodeSid).toBe("z");
  expect(server.isBackendSessionLive("a")).toBe(false);
});

it("discards a workflow closed while saving its new session", async (ctx) => {
  const server = new ZcodeAcpServer();
  ctx.onTestFinished(() => server.dispose());
  vi.spyOn(server, "projectCwd").mockReturnValue(home);
  server.backendWorkflowGate = Promise.resolve({
    enabled: true,
    mode: "alwaysOn",
    source: "remote",
  });
  const calls: string[] = [];
  let retired: Promise<void> | undefined;
  server.backend = {
    isDead: false,
    send: (method: string) => calls.push(method),
    registerEventListener: () => {},
    unregisterEventListener: () => {},
    request: async (_id: number, method: string) => {
      calls.push(method);
      if (method === "session/create") {
        // Queue ahead of the mapping write, after the placeholder was saved.
        retired = lock.withFileLock(file, async () => {
          const sid = await vi.waitFor(() => {
            const alias = server.resolveAcpSid("z")!;
            expect(server.isBackendSessionLive(alias)).toBe(true);
            return alias;
          });
          await retireSession(server, sid, { force: true });
        });
        return { result: { session: { sessionId: "z" } } };
      }
      return { result: {} };
    },
  } as unknown as ZcodeAcpServer["backend"];
  await expect(startSavedWorkflow(server, { name: "example" })).rejects.toThrow(/closed/);
  await retired;
  expect(calls.filter((method) => method === "session/close")).toHaveLength(1);
  expect(calls).not.toContain("v4/command");
  expect(server.sessionMap.size).toBe(0);
  expect(server.acpSidByZcodeSid.size).toBe(0);
  expect(server.backendLoadedSessions.size).toBe(0);
  expect(server.pendingAliasWrites.size).toBe(0);
  expect(server.remoteCreatedSessions.size).toBe(0);
});

it("publishes the model immediately but answers only after saving the same choice", async (ctx) => {
  await recordMaterializedSession("a", "z_a", "/a");
  const server = new ZcodeAcpServer();
  ctx.onTestFinished(() => server.dispose());
  server.backend = {
    isDead: false,
    request: async () => ({ result: { settings: {} } }),
  } as unknown as ZcodeAcpServer["backend"];
  server.registerSession("a", "z_a");
  server.markBackendLoaded("a");
  const notify = vi.fn(async () => {});
  const cx = { notify } as unknown as acp.AgentContext;
  const params = { sessionId: "a", configId: "model", value: "p\\first" };
  let done = false;
  let response: Promise<void>;
  await lock.withFileLock(file, async () => {
    response = setConfigOptionHandler(server, params, cx).then(() => {
      done = true;
    });
    await vi.waitFor(() => expect(notify).toHaveBeenCalled());
    expect(server.sessionModelChoices.get("z_a")?.model).toBe(params.value);
    await setImmediate();
    expect.soft(done).toBe(false);
    expect.soft(lookupModelChoiceByZcodeSid("z_a")).toBeUndefined();
  });
  await response!;
  expect(lookupModelChoiceByZcodeSid("z_a")).toEqual(server.sessionModelChoices.get("z_a"));
});

it.each([
  ["before", "rebind", "switch"],
  ["before", "restart", "switch"],
  ["after", "rebind", "switch"],
  ["after", "restart", "switch"],
  ["after", "rebind", "event"],
  ["after", "restart", "event"],
])("keeps a menu published %s a %s despite a late %s read", async (when, change, source) => {
  const server = new ZcodeAcpServer();
  onTestFinished(() => server.dispose());
  await recordMaterializedSession("a", "old", "/a");
  server.registerSession("a", "old");
  server.markBackendLoaded("a");
  let release: (() => void) | undefined;
  let hold = false;
  let mode = "yolo";
  server.backend = {
    isDead: false,
    request: async (_id: number, method: string) => {
      const settings = { mode: { current: mode, planEnabled: false } };
      if (method === "session/read" && hold) {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
      return { result: { settings } };
    },
  } as unknown as ZcodeAcpServer["backend"];
  const notify = vi.fn(async () => {});
  const cx = { notify } as unknown as acp.AgentContext;
  const params = { sessionId: "a", configId: "model", value: "p\\first" };
  const { response } = await lock.withFileLock(file, async () => {
    const response = setConfigOptionHandler(server, params, cx);
    await vi.waitFor(() => expect(notify).toHaveBeenCalled());
    hold = true;
    const old =
      source === "event"
        ? dispatchEvent(server, cx, "a", { kind: "ConfigChanged", thought: "low" }, "late")
        : emitConfigOptionUpdate(server, cx, "a", "old", "thought");
    await vi.waitFor(() => expect(release).toBeDefined());
    mode = "build";
    hold = false;
    const publish = () =>
      emitConfigOptionUpdate(server, cx, "a", server.resolveSid("a")!, "thought");
    if (when === "before") await publish();
    if (change === "rebind") server.registerSession("a", "new");
    else server.resetBackendGeneration();
    if (when === "after") await publish();
    notify.mockClear();
    release!();
    await old;
    return { response };
  });
  const { configOptions } = await response;
  expect(configOptions.find((option) => option.id === "mode")?.currentValue).toBe("build");
  expect(notify).not.toHaveBeenCalled();
});
