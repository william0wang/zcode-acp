/**
 * Orphan-index sweep: the bridge-side read-only liveness probe
 * (POST /sessions/orphan-archives) plus the candidate reader it feeds.
 *
 * The premise worth pinning, because it is why the feature exists at all:
 * the desktop App's archive management can only permanently delete a session
 * the CLI store still holds — its preview answers `not-found` otherwise, and
 * upstream has no "bytes are gone, drop the index row" path. So a rebuilt or
 * migrated store leaves task-index rows that can never be removed from the
 * App. The sweep asks the backend instead of guessing at the store's schema.
 *
 * And it asks CHEAPLY: the v4 deletion preview runs upstream's artifact
 * reference scan (13 synchronous full-table scans) for any root that still
 * holds artifact files, so a session the store still lists must never reach
 * it — only ids `session/list` no longer answers do.
 */
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

// CI stability: node:sqlite is experimental on Node 22.x and absent on some
// runners — inject a fake that answers the one SELECT the reader issues, the
// same strategy as tests/tasks-index.test.ts.
let fakeRows: Array<Record<string, unknown>> = [];
let fakeQueries: Array<{ sql: string; args: unknown[] }> = [];
vi.mock("node:sqlite", () => {
  class DatabaseSync {
    prepare(sql: string) {
      return {
        all: (...args: unknown[]) => {
          fakeQueries.push({ sql, args });
          return fakeRows;
        },
      };
    }
    close() {}
  }
  return { DatabaseSync };
});

import {
  createOrphanArchiveHandler,
  inspectSessionLiveness,
} from "../src/remote/orphan-archive-endpoint.js";
import { maintenanceTaskRows } from "../src/tasks-index.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  fakeRows = [];
  fakeQueries = [];
  while (cleanups.length) {
    const stop = cleanups.pop()!;
    await stop();
  }
});

/** One upstream batch entry: `{ preview }` or `{ error: { code } }`. */
type PreviewEntry =
  | { preview: { revision?: string; blockedReason?: string; completed?: boolean } }
  | { error: { code: string } };

/**
 * A scripted world: which ids the store still lists (`session/list`), what
 * the preview batch answers per id, and whether the batch RPC fails outright.
 * Records every backend frame.
 */
function world(
  opts: {
    listed?: string[];
    preview?: (sessionId: string) => PreviewEntry;
    failPreview?: string;
    /** Truncate every batch answer to this many entries. */
    answerLength?: number;
  } = {},
): {
  server: Parameters<typeof inspectSessionLiveness>[0];
  frames: Array<{ method: string; params: Record<string, unknown> }>;
} {
  const frames: Array<{ method: string; params: Record<string, unknown> }> = [];
  const listed = new Set(opts.listed ?? []);
  let seq = 0;
  return {
    frames,
    server: {
      ensureBackend: async () => ({
        isDead: false,
        request: async (_id, method, params) => {
          frames.push({ method, params });
          if (method !== "v4/storage/sessionData/deletionPreviewBatch")
            throw new Error(`unexpected method ${method}`);
          if (opts.failPreview) return { error: { message: opts.failPreview } };
          const items = params["items"] as Array<{ sessionId: string }>;
          const results = items.map(
            (item) => opts.preview?.(item.sessionId) ?? { preview: { revision: "rev-1" } },
          );
          return { result: { results: results.slice(0, opts.answerLength ?? results.length) } };
        },
      }),
      nextId: () => ++seq,
      probeGoneBackendSessions: async (ids: string[]) =>
        new Set(ids.filter((id) => !listed.has(id))),
    },
  };
}

/** Boot the handler on an ephemeral port; returns its base URL. */
async function bootHandler(
  target: Parameters<typeof createOrphanArchiveHandler>[0],
): Promise<string> {
  const handler = createOrphanArchiveHandler(target);
  const httpServer: Server = createServer((req, res) => {
    const match = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (match === "/sessions/orphan-archives") handler(req, res);
    else {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("not found");
    }
  });
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => httpServer.close(() => resolve())));
  const addr = httpServer.address();
  return `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
}

describe("orphan liveness verdicts", () => {
  it("calls not-found dead and completed dead, everything else alive", async () => {
    const { server, frames } = world({
      preview: (sessionId) => {
        if (sessionId === "sess_gone") return { preview: { blockedReason: "not-found" } };
        if (sessionId === "sess_done") return { preview: { completed: true } };
        if (sessionId === "sess_busy") return { preview: { blockedReason: "running" } };
        return { preview: { revision: "rev-1" } };
      },
    });
    const outcome = await inspectSessionLiveness(server, [
      { sessionId: "sess_gone", workspacePath: "/p" },
      { sessionId: "sess_done", workspacePath: "/p" },
      { sessionId: "sess_busy", workspacePath: "/p" },
      { sessionId: "sess_real", workspacePath: "/p" },
    ]);
    expect(outcome.results).toEqual([
      { sessionId: "sess_gone", verdict: "dead", reason: "not-found" },
      { sessionId: "sess_done", verdict: "dead", reason: "completed" },
      { sessionId: "sess_busy", verdict: "alive", reason: "running" },
      { sessionId: "sess_real", verdict: "alive" },
    ]);
    expect(frames).toHaveLength(1);
  });

  it("never previews a session the store still lists — that one answers alive at once", async () => {
    const { server, frames } = world({
      listed: ["sess_here"],
      // The preview would call it dead; it must never be asked.
      preview: () => ({ preview: { blockedReason: "not-found" } }),
    });
    const outcome = await inspectSessionLiveness(server, [
      { sessionId: "sess_here", workspacePath: "/proj/live" },
      { sessionId: "sess_gone", workspacePath: "/proj/one" },
      { sessionId: "sess_gone", workspacePath: "/proj/one" },
    ]);
    expect(outcome.results).toEqual([
      { sessionId: "sess_here", verdict: "alive" },
      { sessionId: "sess_gone", verdict: "dead", reason: "not-found" },
      { sessionId: "sess_gone", verdict: "dead", reason: "not-found" },
    ]);
    // One batch, the listed id absent, the duplicate asked once, and every
    // candidate judged under its OWN workspace path.
    expect(frames).toHaveLength(1);
    expect(frames[0]!.params).toEqual({
      items: [{ sessionId: "sess_gone", workspace: { workspacePath: "/proj/one" } }],
    });
  });

  it("a preview failure never destroys a row — it answers alive with the reason", async () => {
    const rpc = world({ failPreview: "gateway went away" });
    const byRpc = await inspectSessionLiveness(rpc.server, [
      { sessionId: "sess_flaky", workspacePath: "/p" },
    ]);
    expect(byRpc.results[0]).toMatchObject({ sessionId: "sess_flaky", verdict: "alive" });
    expect(byRpc.results[0]!.reason).toMatch(/preview failed/);

    const item = world({
      preview: () => ({ error: { code: "session-data.identity-mismatch" } }),
    });
    const byItem = await inspectSessionLiveness(item.server, [
      { sessionId: "sess_foreign", workspacePath: "/p" },
    ]);
    expect(byItem.results).toEqual([
      {
        sessionId: "sess_foreign",
        verdict: "alive",
        reason: "preview failed: session-data.identity-mismatch",
      },
    ]);
  });

  it("batches gone ids at upstream's per-call cap and keeps the input order", async () => {
    const { server, frames } = world({
      preview: () => ({ preview: { blockedReason: "not-found" } }),
    });
    const items = Array.from({ length: 250 }, (_, i) => ({
      sessionId: `sess_${String(i).padStart(3, "0")}`,
      workspacePath: "/p",
    }));
    const outcome = await inspectSessionLiveness(server, items);
    expect(frames.map((f) => (f.params["items"] as unknown[]).length)).toEqual([100, 100, 50]);
    expect(outcome.results.map((r) => r.sessionId)).toEqual(items.map((i) => i.sessionId));
    expect(outcome.results.every((r) => r.verdict === "dead")).toBe(true);
  });

  it("answers an id upstream's strict schema would reject alive, unsent", async () => {
    const { server, frames } = world();
    const outcome = await inspectSessionLiveness(server, [
      { sessionId: "sess_odd.id:1", workspacePath: "/p" },
      { sessionId: "sess_gone", workspacePath: "/p" },
    ]);
    expect(outcome.results).toEqual([
      { sessionId: "sess_odd.id:1", verdict: "alive", reason: "unsupported session id" },
      { sessionId: "sess_gone", verdict: "alive" },
    ]);
    expect(frames[0]!.params).toEqual({
      items: [{ sessionId: "sess_gone", workspace: { workspacePath: "/p" } }],
    });
  });

  it("a short batch answer leaves the unjudged alive", async () => {
    const { server } = world({ answerLength: 1 });
    const outcome = await inspectSessionLiveness(server, [
      { sessionId: "sess_a", workspacePath: "/p" },
      { sessionId: "sess_b", workspacePath: "/p" },
    ]);
    expect(outcome.results).toEqual([
      { sessionId: "sess_a", verdict: "alive" },
      { sessionId: "sess_b", verdict: "alive", reason: "preview failed: no answer" },
    ]);
  });
});

describe("POST /sessions/orphan-archives", () => {
  it("answers the verdict list for a valid body", async () => {
    const { server } = world({
      listed: ["sess_here"],
      preview: () => ({ preview: { blockedReason: "not-found" } }),
    });
    const base = await bootHandler({
      inspectSessions: (items) => inspectSessionLiveness(server, items),
    });
    const res = await fetch(`${base}/sessions/orphan-archives`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        items: [
          { sessionId: "sess_gone", workspacePath: "/p" },
          { sessionId: "sess_here", workspacePath: "/p" },
        ],
      }),
    });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      results: [
        { sessionId: "sess_gone", verdict: "dead", reason: "not-found" },
        { sessionId: "sess_here", verdict: "alive" },
      ],
    });
  });

  it("rejects malformed bodies and non-POST methods", async () => {
    const base = await bootHandler({
      inspectSessions: async () => ({ results: [] }),
    });

    const empty = await fetch(`${base}/sessions/orphan-archives`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ items: [] }),
    });
    expect(empty.status).toBe(400);

    const noWorkspace = await fetch(`${base}/sessions/orphan-archives`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ items: [{ sessionId: "sess_a" }] }),
    });
    expect(noWorkspace.status).toBe(400);

    const get = await fetch(`${base}/sessions/orphan-archives`);
    expect(get.status).toBe(405);
  });

  it("answers 404 when the target does not advertise the capability", async () => {
    const base = await bootHandler({});
    const res = await fetch(`${base}/sessions/orphan-archives`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ items: [{ sessionId: "sess_a", workspacePath: "/p" }] }),
    });
    expect(res.status).toBe(404);
  });
});

describe("maintenanceTaskRows", () => {
  /** A real (empty) file so the existsSync guard passes; rows come from the fake. */
  function fixture(): string {
    const dir = mkdtempSync(path.join(tmpdir(), "zcode-maint-"));
    const dbPath = path.join(dir, "tasks-index.sqlite");
    writeFileSync(dbPath, "");
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    return dbPath;
  }

  it("maps rows to candidates, skipping malformed ids and paths", async () => {
    const dbPath = fixture();
    fakeRows = [
      { id: "sess_arch", ws: "/p", t: "old", a: 1 },
      { id: "sess_live", ws: "/p", t: null, a: 0 },
      { id: "", ws: "/p", t: "x", a: 1 },
      { id: "sess_nows", ws: "", t: "x", a: 1 },
    ];
    const rows = await maintenanceTaskRows({}, dbPath);
    expect(rows).toEqual([
      { taskId: "sess_arch", workspacePath: "/p", title: "old", archived: true },
      { taskId: "sess_live", workspacePath: "/p", title: "", archived: false },
    ]);
  });

  it("scopes to archived rows unless includeLive, and never offers a day-old row", async () => {
    const dbPath = fixture();
    fakeRows = [];
    await maintenanceTaskRows({}, dbPath);
    await maintenanceTaskRows({ includeLive: true }, dbPath);
    const [archivedOnly, live] = fakeQueries.map((q) => q.sql.replace(/\s+/g, " "));
    expect(archivedOnly).toMatch(
      /deleted=0 AND coalesce\(created_at,0\) <= \? AND \(archived=1\)$/,
    );
    expect(live).toMatch(/AND \(archived=1 OR archived=0\)$/);
    // The cutoff is a bound parameter about a day behind now.
    const cutoff = fakeQueries[0]!.args[0] as number;
    expect(Date.now() - cutoff).toBeGreaterThan(23 * 60 * 60 * 1000);
    expect(Date.now() - cutoff).toBeLessThan(25 * 60 * 60 * 1000);
  });

  it("a missing index answers no candidates instead of throwing", async () => {
    await expect(maintenanceTaskRows({}, "/nonexistent/tasks-index.sqlite")).resolves.toEqual([]);
  });
});
