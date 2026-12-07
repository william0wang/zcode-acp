/**
 * The engine settings API (ADR-0040): `/settings/backends` (one probe per
 * engine of the live config) and the custom-engine CRUD over the `backends`
 * section of the user config.
 *
 * Same harness idea as settings-parity.test.ts: the REAL handler factory on a
 * loopback server, the probe injected (the default spawns real agents), and
 * the user config pointed at a scratch XDG root so the writes touch only test
 * files.
 */

import { createServer } from "node:http";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The hub imports tasks-index (sqlite); mock the module so no real store is
// touched by the one test that mounts the routes through the hub.
const { listKnownWorkspacesMock, isTaskDeletedMock } = vi.hoisted(() => ({
  listKnownWorkspacesMock: vi.fn(),
  isTaskDeletedMock: vi.fn(async () => false),
}));
vi.mock("../src/tasks-index.js", () => ({
  listKnownWorkspaces: listKnownWorkspacesMock,
  isTaskDeleted: isTaskDeletedMock,
}));

import type { EngineProbe } from "../src/engines/probe.js";
import type { EngineProfile } from "../src/engines/registry.js";
import { isKnownEngineKind, loadEngineRegistry } from "../src/engines/registry.js";
import { startHub, type HubHandle } from "../src/remote/hub-server.js";
import { createSettingsHandler } from "../src/remote/settings-endpoint.js";

const TOKEN = "test-hub-token";

let xdg: string;
let configFile: string;
let base: string;
let http: ReturnType<typeof createServer>;
let probe: ReturnType<typeof makeProbe>;

/** A recording stand-in for the handshake: `ready` with a version, per kind. */
function makeProbe() {
  return vi.fn(async (profile: EngineProfile): Promise<EngineProbe> => {
    const status = statusByKind[profile.kind] ?? "ready";
    return {
      kind: profile.kind,
      label: profile.label,
      builtin: profile.builtin,
      probe: { status, checkedAt: 1, ...(status === "ready" ? { version: "9.9.9" } : {}) },
      capabilities: null,
    };
  });
}

/** Which engines the stand-in answers with other than `ready`. */
let statusByKind: Record<string, "warning" | "error">;

type Answer = { status: number; json: Record<string, unknown> };

beforeEach(async () => {
  xdg = await mkdtemp(path.join(tmpdir(), "zacp-engines-settings-"));
  configFile = path.join(xdg, "zcode-acp", "config.json");
  vi.stubEnv("XDG_CONFIG_HOME", xdg);
  statusByKind = {};
  probe = makeProbe();
  const handler = createSettingsHandler(undefined, { probeEngine: probe });
  http = createServer((req, res) => handler(req, res));
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const address = http.address();
  base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => http.close(() => resolve()));
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(xdg, { recursive: true, force: true });
});

async function call(
  method: string,
  route: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<Answer> {
  const resp = await fetch(base + route, {
    method,
    headers,
    ...(body !== undefined
      ? { "Content-Type": "application/json", body: JSON.stringify(body) }
      : {}),
  });
  return {
    status: resp.status,
    json: (await resp.json().catch(() => ({}))) as Record<string, unknown>,
  };
}

async function writeConfig(value: unknown): Promise<void> {
  await mkdir(path.join(xdg, "zcode-acp"), { recursive: true });
  await writeFile(configFile, typeof value === "string" ? value : JSON.stringify(value));
}

async function readConfig(): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(configFile, "utf8")) as Record<string, unknown>;
}

/** Seed the file with sections other writers own; they must survive a write. */
const seedOthers = () => writeConfig({ session: { mode: "plan" }, lang: "zh" });

const GEMINI = {
  id: "gemini",
  label: "Gemini CLI",
  command: "gemini",
  args: ["acp"],
  env: { GEMINI_API_KEY: "k" },
};

describe("GET /settings/backends", () => {
  it("answers the built-ins alone when the config holds no custom engine", async () => {
    const { status, json } = await call("GET", "/settings/backends");

    expect(status).toBe(200);
    expect(json).toEqual({
      ok: true,
      engines: [
        {
          kind: "zcode",
          label: "ZCode",
          builtin: true,
          probe: { status: "ready", checkedAt: 1, version: "9.9.9" },
          capabilities: null,
        },
        {
          kind: "antigravity",
          label: "Antigravity",
          builtin: true,
          probe: { status: "ready", checkedAt: 1, version: "9.9.9" },
          capabilities: null,
        },
        {
          kind: "pi",
          label: "Pi",
          builtin: true,
          probe: { status: "ready", checkedAt: 1, version: "9.9.9" },
          capabilities: null,
        },
        {
          kind: "dsh",
          label: "DeepSeek Harness",
          builtin: true,
          probe: { status: "ready", checkedAt: 1, version: "9.9.9" },
          capabilities: null,
        },
      ],
      rejected: [],
    });
    // A plain read takes the engines as they are: nothing is forced.
    expect(probe.mock.calls.map(([, options]) => options)).toEqual([
      { force: false },
      { force: false },
      { force: false },
      { force: false },
    ]);
  });

  it("lists a custom engine with the built-ins, and the config entries that were refused", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true); // the refusal warns
    await writeConfig({
      backends: {
        custom: [
          { id: "claude", label: "Claude Code", command: "claude-code-acp" },
          { id: "Bad Id", command: "x" },
        ],
      },
    });

    const { status, json } = await call("GET", "/settings/backends");

    expect(status).toBe(200);
    const engines = json["engines"] as EngineProbe[];
    expect(engines.map((e) => [e.kind, e.label, e.builtin])).toEqual([
      ["zcode", "ZCode", true],
      ["antigravity", "Antigravity", true],
      ["pi", "Pi", true],
      ["dsh", "DeepSeek Harness", true],
      ["custom:claude", "Claude Code", false],
    ]);
    expect(json["rejected"]).toEqual([{ id: "Bad Id", reason: expect.any(String) }]);
  });

  it("an engine whose probe fails never fails the list — its row carries the verdict", async () => {
    statusByKind = { antigravity: "error", "custom:claude": "warning" };
    await writeConfig({ backends: { custom: [{ id: "claude", command: "x" }] } });

    const { status, json } = await call("GET", "/settings/backends");

    expect(status).toBe(200);
    const byKind = Object.fromEntries(
      (json["engines"] as EngineProbe[]).map((e) => [e.kind, e.probe.status]),
    );
    expect(byKind).toEqual({
      zcode: "ready",
      antigravity: "error",
      pi: "ready",
      dsh: "ready",
      "custom:claude": "warning",
    });
  });
});

describe("POST /settings/backends/refresh", () => {
  it("asks every engine again — forced", async () => {
    const { status, json } = await call("POST", "/settings/backends/refresh", {});

    expect(status).toBe(200);
    expect((json["engines"] as EngineProbe[]).map((e) => e.kind)).toEqual([
      "zcode",
      "antigravity",
      "pi",
      "dsh",
    ]);
    expect(probe.mock.calls.map(([, options]) => options)).toEqual([
      { force: true },
      { force: true },
      { force: true },
      { force: true },
    ]);
  });
});

describe("custom engines", () => {
  it("GET lists them exactly as the config holds them", async () => {
    expect(await call("GET", "/settings/backends/custom")).toEqual({
      status: 200,
      json: { ok: true, custom: [] },
    });

    await writeConfig({
      backends: { custom: [{ id: "claude", command: "claude-code-acp", args: [] }] },
    });
    expect(await call("GET", "/settings/backends/custom")).toEqual({
      status: 200,
      json: {
        ok: true,
        custom: [{ id: "claude", command: "claude-code-acp", args: [] }],
      },
    });
  });

  it("POST stores the engine beside the other writers' sections, backed up — routable at once", async () => {
    await seedOthers();

    const { status, json } = await call("POST", "/settings/backends/custom", {
      ...GEMINI,
      label: " Gemini CLI ",
      command: " gemini ",
    });

    expect(status).toBe(200);
    expect(json).toEqual({ ok: true, effect: "immediate", custom: GEMINI });
    // The other writers' sections survive, and the previous content is backed up.
    expect(await readConfig()).toEqual({
      session: { mode: "plan" },
      lang: "zh",
      backends: { custom: [GEMINI] },
    });
    expect(
      (await readdir(path.join(xdg, "zcode-acp"))).some((n) => n.startsWith("config.json.bak-")),
    ).toBe(true);
    // The registry reads the file live: no restart, the engine is routable now.
    expect(loadEngineRegistry().get("custom:gemini")).toEqual({
      kind: "custom:gemini",
      label: "Gemini CLI",
      shortName: "gemini",
      builtin: false,
      spawn: { command: "gemini", args: ["acp"], env: { GEMINI_API_KEY: "k" } },
    });
    expect(isKnownEngineKind("custom:gemini")).toBe(true);
  });

  it("defaults what the request leaves out: the id is the label, no args, no env", async () => {
    const { status, json } = await call("POST", "/settings/backends/custom", {
      id: "codex",
      command: "codex",
    });

    expect(status).toBe(200);
    expect(json["custom"]).toEqual({ id: "codex", command: "codex", args: [] });
    expect(await readConfig()).toEqual({
      backends: { custom: [{ id: "codex", command: "codex", args: [] }] },
    });
  });

  it("refuses what the loader would drop or a shell would make sense of — and writes nothing", async () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ id: "Bad Id", command: "x" }, "id must match"],
      [{ id: "zcode", command: "x" }, "reserved"],
      [{ id: "antigravity", command: "x" }, "reserved"],
      [{ id: "pi", command: "x" }, "reserved"],
      [{ id: "agy", command: "x" }, "reserved"], // a built-in's short name
      [{ id: "dsh", command: "x" }, "reserved"], // a built-in's kind and short name
      [{ command: "x" }, "id must match"],
      [{ id: "ok" }, "command"],
      [{ id: "ok", command: "   " }, "command"],
      [{ id: "ok", command: "agy | cat" }, "executable"],
      [{ id: "ok", command: "$(which agy)" }, "executable"],
      [{ id: "ok", command: "agy;rm" }, "executable"],
      [{ id: "ok", command: "agy\n--evil" }, "executable"], // an embedded control char
      [{ id: "ok", command: "x", args: "acp" }, "args"],
      [{ id: "ok", command: "x", args: ["acp", 1] }, "args"],
      [{ id: "ok", command: "x", env: "x" }, "env must be an object"],
      [{ id: "ok", command: "x", env: { "BAD=NAME": "1" } }, "env.BAD=NAME"],
      [{ id: "ok", command: "x", env: { OK: 1 } }, "env.OK"],
      [{ id: "ok", command: "x", label: "" }, "label"],
      [{ id: "ok", command: "x", extra: 1 }, "unknown field"],
    ];
    for (const [body, reason] of cases) {
      const { status, json } = await call("POST", "/settings/backends/custom", body);
      expect(status, JSON.stringify(body)).toBe(400);
      expect(json["error"], JSON.stringify(body)).toContain(reason);
    }
    // Not one refusal laid a hand on the file.
    await expect(readFile(configFile, "utf8")).rejects.toThrow();
  });

  it("refuses a duplicate id — adding never replaces a launch line", async () => {
    const first = await call("POST", "/settings/backends/custom", { id: "codex", command: "x" });
    expect(first.status).toBe(200);

    const again = await call("POST", "/settings/backends/custom", {
      id: "codex",
      command: "other",
    });

    expect(again.status).toBe(400);
    expect(again.json["error"]).toContain("already exists");
    expect(await readConfig()).toEqual({
      backends: { custom: [{ id: "codex", command: "x", args: [] }] },
    });
  });

  it("DELETE removes the engine; an unknown id is a 404 that touches nothing", async () => {
    await call("POST", "/settings/backends/custom", GEMINI);
    await call("POST", "/settings/backends/custom", { id: "codex", command: "codex" });

    const removed = await call("DELETE", "/settings/backends/custom/gemini");

    expect(removed).toEqual({ status: 200, json: { ok: true, effect: "immediate" } });
    expect(await readConfig()).toEqual({
      backends: { custom: [{ id: "codex", command: "codex", args: [] }] },
    });
    expect(isKnownEngineKind("custom:gemini")).toBe(false);

    const unknown = await call("DELETE", "/settings/backends/custom/gemini");
    expect(unknown.status).toBe(404);
    expect(unknown.json["error"]).toBe('unknown custom engine "gemini"');
    expect(await readConfig()).toEqual({
      backends: { custom: [{ id: "codex", command: "codex", args: [] }] },
    });
  });

  it("a corrupt config is never rewritten from an empty base: 500, and the file stays as it is", async () => {
    const broken = "{ not json";
    vi.spyOn(process.stderr, "write").mockImplementation(() => true); // the reads warn
    await writeConfig(broken);

    const create = await call("POST", "/settings/backends/custom", {
      id: "codex",
      command: "codex",
    });
    expect(create.status).toBe(500);
    expect(create.json["error"]).toContain("not valid JSON");

    // Reads degrade to the built-ins, and nothing that writes goes through.
    const list = await call("GET", "/settings/backends");
    expect(list.status).toBe(200);
    expect((list.json["engines"] as EngineProbe[]).map((e) => e.kind)).toEqual([
      "zcode",
      "antigravity",
      "pi",
      "dsh",
    ]);
    expect((await call("DELETE", "/settings/backends/custom/codex")).status).toBe(404);

    expect(await readFile(configFile, "utf8")).toBe(broken);
  });
});

describe("the hub's machine-level mount", () => {
  let hub: HubHandle | undefined;

  afterEach(async () => {
    await hub?.close();
    hub = undefined;
  });

  it("serves the same routes under /api/settings, behind the token, with its own probe", async () => {
    hub = await startHub({ port: 0, host: "127.0.0.1", token: TOKEN, probeEngine: probe });
    const root = `http://127.0.0.1:${hub.port}/api/settings/backends`;

    expect((await fetch(root)).status).toBe(401);

    const listed = await fetch(root, { headers: { Authorization: `Bearer ${TOKEN}` } });
    expect(await listed.json()).toMatchObject({ ok: true, rejected: [] });
    // One probe per engine of the registry, the four built-ins.
    expect(probe).toHaveBeenCalledTimes(4);

    const created = await fetch(`${root}/custom`, {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ id: "codex", command: "codex" }),
    });
    expect(await created.json()).toMatchObject({ ok: true, effect: "immediate" });
    expect(isKnownEngineKind("custom:codex")).toBe(true);
  });
});
