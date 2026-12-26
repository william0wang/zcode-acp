import * as sessions from "../src/engines/pi/sessions.js";
import { TestClient, duplex } from "./v2-helpers.js";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  mkdirSync,
  mkdtempSync,
  renameSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { PiAgent } from "../src/engines/pi/agent.js";
import { PiRpcProcess } from "../src/engines/pi/rpc.js";
import { homedir } from "node:os";
import path from "node:path";

// Exercise the ACP handler and real JSONL discovery. Only the initialize probe needs pi.
async function fixture(shared = true) {
  const root = mkdtempSync(path.join(homedir(), "pi-list-"));
  const project = path.join(root, "a-b");
  const other = path.join(root, "a", "b");
  const store = path.join(root, "history");
  const env: NodeJS.ProcessEnv = { PI_CODING_AGENT_DIR: root };
  if (shared) env.PI_CODING_AGENT_SESSION_DIR = store;
  mkdirSync(project);
  mkdirSync(other, { recursive: true });

  function save(id: string, cwd: string, order = 0, dir = store) {
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, id + ".jsonl");
    writeFileSync(file, JSON.stringify({ type: "session", version: 3, id, cwd }) + "\n");
    utimesSync(file, 1700000000 + order, 1700000000 + order);
    return file;
  }

  vi.spyOn(sessions, "findExecutable").mockReturnValue(process.execPath);
  vi.spyOn(PiRpcProcess, "launch").mockReturnValue({
    request: async () => ({ models: [{ provider: "test", id: "model" }] }),
    close: async () => {},
  } as unknown as PiRpcProcess);
  const agent = new PiAgent({
    env,
    launch: () => ({ command: process.execPath, args: [], env: {} }),
  });
  const stream = duplex();
  agent.buildApp().connect(stream.agentSide as never);
  const client = new TestClient(stream.clientSide);
  onTestFinished(async () => {
    client.close();
    await agent.shutdown();
    vi.restoreAllMocks();
  });
  const init = await client.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
  expect(init.error).toBeUndefined();
  async function list(cwd?: string | null, cursor?: string) {
    const reply = await client.request("session/list", { cwd, cursor });
    expect(reply.error).toBeUndefined();
    const { sessions: rows, nextCursor } = reply.result as {
      sessions: { sessionId: string }[];
      nextCursor?: string;
    };
    return { ids: rows.map((row) => row.sessionId), nextCursor };
  }
  return { project, other, root, env, save, list, client };
}

it("filters a shared store before computing either page or the continuation", async () => {
  const { project, other, save, list } = await fixture();
  const ids = Array.from({ length: 51 }, (_, i) => "own-" + i);
  ids.forEach((id, i) => save(id, project, 51 - i));
  for (let i = 0; i < 50; i++) save("foreign-" + i, other, 100 + i);
  const first = await list(project);
  expect(first.ids).toEqual(ids.slice(0, 50));
  expect(first.nextCursor).toBeTruthy();
  expect(await list(project, first.nextCursor)).toEqual({
    ids: ids.slice(50),
    nextCursor: undefined,
  });
  const secondProject = await list(other);
  expect(secondProject.ids).toHaveLength(50);
  expect(secondProject.nextCursor).toBeUndefined();
});

it("keeps both workspaces visible without a cwd filter", async () => {
  const { project, other, save, list } = await fixture();
  save("one", project, 1);
  save("two", other, 2);
  expect((await list()).ids).toEqual(["two", "one"]);
  expect((await list(null)).ids).toEqual(["two", "one"]);
});

it("distinguishes two working directories with the same pi directory encoding", async () => {
  const { project, other, root, save, list } = await fixture(false);
  const dir = path.join(root, "sessions", sessions.encodedCwdDir(project));
  expect(sessions.encodedCwdDir(project)).toBe(sessions.encodedCwdDir(other));
  save("one", project, 1, dir);
  save("two", other, 2, dir);
  expect((await list(project)).ids).toEqual(["one"]);
  expect((await list(other)).ids).toEqual(["two"]);
});

it("matches a directory alias but not a nested or missing working directory", async () => {
  const { project, root, save, list } = await fixture();
  const alias = path.join(root, "alias");
  symlinkSync(project, alias, process.platform === "win32" ? "junction" : "dir");
  save("real", project, 1);
  save("nested", path.join(project, "child"), 2);
  save("unknown", "", 3);
  expect((await list(alias)).ids).toEqual(["real"]);
});

function linkedWorkspaces(project: string, other: string) {
  const inner = path.join(other, "inner");
  const actual = path.join(other, "work");
  const nominal = path.join(project, "work");
  const link = path.join(project, "link");
  mkdirSync(inner);
  mkdirSync(actual);
  mkdirSync(nominal);
  symlinkSync(inner, link);
  const raw = link + "/../work"; // path.join would erase the symlink traversal.
  return { actual, nominal, raw };
}

it.skipIf(process.platform === "win32")(
  "follows a symlink before a parent step in either cwd",
  async () => {
    const { project, other, save, list } = await fixture();
    const { actual, nominal, raw } = linkedWorkspaces(project, other);
    const via = path.join(project, "via");
    symlinkSync(raw, via);
    save("physical", actual, 3);
    save("alias", raw, 2);
    save("unrelated", nominal, 1);
    for (const cwd of [raw, via, actual]) {
      expect((await list(cwd)).ids).toEqual(["physical", "alias"]);
    }
    expect((await list(nominal)).ids).toEqual(["unrelated"]);
    renameSync(nominal, path.join(project, "moved"));
    expect((await list(nominal)).ids).toEqual(["unrelated"]);
    expect((await list(raw)).ids).toEqual(["physical", "alias"]);
  },
);

it.skipIf(process.platform === "win32")(
  "excludes a moved workspace before paginating a live directory alias",
  async () => {
    const { project, other, save, list } = await fixture();
    const { actual, nominal, raw } = linkedWorkspaces(project, other);
    save("live", actual);
    for (let i = 0; i < 50; i++) save("old-" + i, nominal, i + 1);
    renameSync(nominal, path.join(project, "moved"));
    expect(await list(raw)).toEqual({ ids: ["live"], nextCursor: undefined });
    writeFileSync(nominal, "");
    expect(await list(raw)).toEqual({ ids: ["live"], nextCursor: undefined });
  },
);

it.skipIf(process.platform !== "win32").each([false, true])(
  "recognizes Windows aliases without merging colliding workspaces (shared=%s)",
  async (shared) => {
    const { project, other, root, save, list } = await fixture(shared);
    const dir = shared ? undefined : path.join(root, "sessions", sessions.encodedCwdDir(project));
    save("one", project, 1, dir);
    save("two", other, 2, dir);
    const drive =
      project[0] === project[0].toUpperCase() ? project[0].toLowerCase() : project[0].toUpperCase();
    expect((await list(drive + project.slice(1))).ids).toEqual(["one"]);
    expect((await list(path.join(root, "A-B"))).ids).toEqual(["one"]);
    if (shared) expect((await list(path.toNamespacedPath(project))).ids).toEqual(["one"]);
  },
);

it("rechecks a recorded alias on each request and falls back to paths for missing directories", async () => {
  const { project, other, root, save, list } = await fixture();
  const alias = path.join(root, "alias");
  const type = process.platform === "win32" ? "junction" : "dir";
  const missing = path.join(root, "missing");
  save("one", alias, 2);
  save("two", alias, 1);
  save("missing", missing);
  save("another", path.join(root, "another"));
  expect((await list(missing + path.sep + ".")).ids).toEqual(["missing"]);
  symlinkSync(project, alias, type);
  expect((await list(project)).ids).toEqual(["one", "two"]);
  renameSync(alias, path.join(root, "previous"));
  symlinkSync(other, alias, type);
  expect((await list(project)).ids).toEqual([]);
  expect((await list(other)).ids).toEqual(["one", "two"]);
});

it("keeps a moved project file reachable by id even if listing omits it", async () => {
  const { project, other, env, save, list } = await fixture(false);
  mkdirSync(path.join(project, ".pi"));
  writeFileSync(
    path.join(project, ".pi", "settings.json"),
    JSON.stringify({ sessionDir: "history" }),
  );
  const file = save("moved", other, 1, path.join(project, "history"));
  expect(sessions.findSessionRow("moved", env, project)?.file).toBe(file);
  expect((await list(project)).ids).toEqual([]);
});

it.each(["", "relative"])(
  "rejects an invalid cwd %j instead of listing the shared store",
  async (cwd) => {
    const { project, save, client } = await fixture();
    save("one", project);
    expect(await client.request("session/list", { cwd })).toMatchObject({
      error: { code: -32602 },
    });
  },
);
