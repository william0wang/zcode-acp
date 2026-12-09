/**
 * Hub route POST /api/maintenance/orphan-archives — a real hub on an
 * ephemeral port, a fake bridge serving the loopback probe, and the
 * tasks-index reads and the row write mocked.
 *
 * Only the hub's half of the sweep is pinned here (the verdict logic lives in
 * tests/remote-orphan-archive.test.ts): ONE bridge is asked for every
 * candidate in upstream-sized chunks, a verdict for an id this hub did not
 * ask about is ignored, nothing is written on a dry run, and a missing or
 * unreachable bridge skips every row instead of inventing verdicts.
 */
import { createServer, type Server } from "node:http";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const tasksMock = vi.hoisted(() => ({
  rows: [] as Array<{ taskId: string; workspacePath: string; title: string; archived: boolean }>,
  scopes: [] as Array<{ includeLive?: boolean }>,
  deleted: [] as string[][],
  workspaces: [] as Array<{ workspacePath: string; sessions: number; lastActive: number }>,
}));
vi.mock("../src/tasks-index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/tasks-index.js")>();
  return {
    ...actual,
    maintenanceTaskRows: async (opts: { includeLive?: boolean }) => {
      tasksMock.scopes.push(opts);
      return tasksMock.rows;
    },
    deleteTaskRows: async (ids: string[]) => {
      tasksMock.deleted.push(ids);
      return ids.length;
    },
    listKnownWorkspaces: async () => tasksMock.workspaces,
  };
});

import { startHub, type HubHandle } from "../src/remote/hub-server.js";

const TOKEN = "test-hub-token";

type Item = { sessionId: string; workspacePath: string };
type Verdict = { sessionId: string; verdict: string; reason?: string };

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length) {
    const stop = cleanups.pop()!;
    await stop();
  }
});

beforeEach(() => {
  tasksMock.rows = [];
  tasksMock.scopes = [];
  tasksMock.deleted = [];
  tasksMock.workspaces = [];
});

function track<T>(value: T, stop: (v: T) => Promise<void> | void): T {
  cleanups.push(() => stop(value));
  return value;
}

async function startTestHub(): Promise<HubHandle> {
  const hub = await startHub({ port: 0, host: "127.0.0.1", token: TOKEN });
  cleanups.push(() => hub.close());
  return hub;
}

/** Fake serve bridge: the loopback liveness route, recording every ask. */
function startProbeBridge(answer: (items: Item[]) => Verdict[]): Promise<{
  server: Server;
  port: number;
  calls: Item[][];
}> {
  return new Promise((resolve) => {
    const calls: Item[][] = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        if (req.method === "POST" && req.url === "/sessions/orphan-archives") {
          const items = (JSON.parse(Buffer.concat(chunks).toString("utf8")) as { items: Item[] })
            .items;
          calls.push(items);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ results: answer(items) }));
          return;
        }
        // The hub's liveness probe and anything else: the bridge is up.
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end("ok");
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, port: typeof addr === "object" && addr ? addr.port : 0, calls });
    });
  });
}

/** Register a headless ZCode serve bridge — what the sweep is allowed to ask. */
async function registerServeBridge(hub: HubHandle, port: number): Promise<void> {
  const res = await fetch(`http://127.0.0.1:${hub.port}/api/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      token: TOKEN,
      id: "sweeper-bridge",
      port,
      pid: process.pid,
      workspace: "/tmp/sweeper-project",
      sessions: [],
      origin: "serve",
    }),
  });
  expect(res.status).toBe(200);
}

async function sweep(
  hub: HubHandle,
  body: Record<string, unknown> = {},
  token: string | null = TOKEN,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`http://127.0.0.1:${hub.port}/api/maintenance/orphan-archives`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  // A refusal is plain text ("unauthorized"); only an accepted request has a body.
  const text = await res.text();
  return {
    status: res.status,
    body: res.ok ? (JSON.parse(text) as Record<string, unknown>) : { text },
  };
}

/** `count` rows spread over three workspaces; every fifth row is dead. */
function seedRows(count: number): void {
  tasksMock.rows = Array.from({ length: count }, (_, i) => ({
    taskId: `sess_${String(i).padStart(4, "0")}`,
    workspacePath: `/proj/${["a", "b", "c"][i % 3]}`,
    title: "",
    archived: i % 2 === 0,
  }));
}
const isDead = (sessionId: string) => Number(sessionId.slice(5)) % 5 === 0;
const answerByRule = (items: Item[]): Verdict[] =>
  items.map((item) =>
    isDead(item.sessionId)
      ? { sessionId: item.sessionId, verdict: "dead", reason: "not-found" }
      : { sessionId: item.sessionId, verdict: "alive" },
  );

describe("POST /api/maintenance/orphan-archives", () => {
  it("requires the hub token", async () => {
    const hub = await startTestHub();
    expect((await sweep(hub, {}, null)).status).toBe(401);
    expect((await sweep(hub, {}, "wrong")).status).toBe(401);
  });

  it("asks ONE bridge for every row in upstream-sized chunks, and writes nothing on a dry run", async () => {
    const hub = await startTestHub();
    seedRows(250);
    // The bridge's own workspace is none of the rows': the store is
    // machine-wide, so its project must not matter.
    const bridge = track(
      await startProbeBridge(answerByRule),
      ({ server }) => new Promise<void>((resolve) => server.close(() => resolve())),
    );
    await registerServeBridge(hub, bridge.port);

    const { status, body } = await sweep(hub, { dryRun: true, includeLive: true });
    expect(status).toBe(200);
    expect(body).toMatchObject({ ok: true, dryRun: true, checked: 250, removed: 50 });
    expect(body).not.toHaveProperty("overflow");
    expect((body["kept"] as unknown[]).length).toBe(200);
    expect(body["skipped"]).toEqual([]);
    expect(tasksMock.scopes).toEqual([{ includeLive: true }]);
    expect(tasksMock.deleted).toEqual([]);

    expect(bridge.calls.map((c) => c.length)).toEqual([100, 100, 50]);
    // Row order is kept across the chunks, each under its OWN workspace path.
    expect(bridge.calls.flat()).toEqual(
      tasksMock.rows.map((row) => ({
        sessionId: row.taskId,
        workspacePath: row.workspacePath,
      })),
    );
  });

  it("removes only the dead rows on a real run, in the default archived scope", async () => {
    const hub = await startTestHub();
    seedRows(120);
    const bridge = track(
      await startProbeBridge(answerByRule),
      ({ server }) => new Promise<void>((resolve) => server.close(() => resolve())),
    );
    await registerServeBridge(hub, bridge.port);

    const { status, body } = await sweep(hub, {});
    expect(status).toBe(200);
    expect(body).toMatchObject({ ok: true, dryRun: false, checked: 120, removed: 24 });
    expect(tasksMock.scopes).toEqual([{ includeLive: false }]);
    const dead = tasksMock.rows.map((r) => r.taskId).filter(isDead);
    expect(dead).toHaveLength(24);
    expect(tasksMock.deleted).toEqual([dead]);
  });

  it("ignores a dead verdict for an id it never asked about", async () => {
    const hub = await startTestHub();
    seedRows(10);
    const bridge = track(
      await startProbeBridge((items) => [
        ...answerByRule(items),
        { sessionId: "sess_not_a_candidate", verdict: "dead", reason: "not-found" },
      ]),
      ({ server }) => new Promise<void>((resolve) => server.close(() => resolve())),
    );
    await registerServeBridge(hub, bridge.port);

    const { body } = await sweep(hub, {});
    expect(body["removed"]).toBe(2);
    expect(tasksMock.deleted).toEqual([["sess_0000", "sess_0005"]]);
  });

  it("skips every row when no bridge can be had, inventing no verdict", async () => {
    const hub = await startTestHub();
    seedRows(3);
    // No bridge registered, and the rows' workspaces do not exist on disk,
    // so there is nothing to incubate either.
    const { status, body } = await sweep(hub, {});
    expect(status).toBe(200);
    expect(body).toMatchObject({ ok: true, checked: 3, removed: 0, kept: [] });
    expect(body["skipped"]).toEqual([
      { id: "sess_0000", reason: "no serve bridge" },
      { id: "sess_0001", reason: "no serve bridge" },
      { id: "sess_0002", reason: "no serve bridge" },
    ]);
    expect(tasksMock.deleted).toEqual([]);
  });

  it("reports an unreachable bridge as skipped and removes nothing", async () => {
    const hub = await startTestHub();
    seedRows(3);
    // A port that just closed: nothing listens there any more.
    const gone = track(
      await startProbeBridge(answerByRule),
      ({ server }) => new Promise<void>((resolve) => server.close(() => resolve())),
    );
    await new Promise<void>((resolve) => gone.server.close(() => resolve()));
    await registerServeBridge(hub, gone.port);

    const { status, body } = await sweep(hub, {});
    expect(status).toBe(200);
    expect(body).toMatchObject({ ok: true, checked: 3, removed: 0, kept: [] });
    expect((body["skipped"] as Array<{ reason: string }>).map((s) => s.reason)).toEqual([
      "bridge unreachable",
      "bridge unreachable",
      "bridge unreachable",
    ]);
    expect(tasksMock.deleted).toEqual([]);
  });
});
