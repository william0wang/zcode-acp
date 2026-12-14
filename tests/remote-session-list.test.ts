import { once } from "node:events";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";

import { beforeEach, expect, it, onTestFinished, vi } from "vitest";

const archiveReads = vi.hoisted(() => ({ count: 0 }));

vi.mock("node:fs", async (getOriginal) => {
  const original = await getOriginal<typeof import("node:fs")>();
  return {
    ...original,
    readFileSync(file: Parameters<typeof original.readFileSync>[0], ...rest: unknown[]) {
      if (
        typeof file === "string" &&
        (file.endsWith("/acp-archived-sessions.json") ||
          file.endsWith("\\acp-archived-sessions.json"))
      ) {
        archiveReads.count += 1;
      }
      return (original.readFileSync as (...args: unknown[]) => unknown)(file, ...rest);
    },
  };
});

import type { ZcodeBackend } from "../src/backend/client.js";
import { listSessions } from "../src/handlers/session.js";
import type { BridgeHistoryPage } from "../src/remote/bridge-target.js";
import { zcodeBridgeTarget } from "../src/remote/endpoint.js";
import { createSessionListHandler } from "../src/remote/session-list-endpoint.js";
import { ZcodeAcpServer } from "../src/server.js";
import { zcodeHomeDir } from "../src/utils.js";

const WORKSPACE = "/test/project";

function archiveStoreFile(): string {
  return path.join(zcodeHomeDir(), "v2", "acp-archived-sessions.json");
}

function writeRawArchiveStore(content: string): void {
  const file = archiveStoreFile();
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content, "utf8");
}

beforeEach(() => {
  rmSync(archiveStoreFile(), { force: true });
  archiveReads.count = 0;
});

function historyFixture() {
  const rows = Array.from({ length: 52 }, (_, i) => ({
    sessionId: `sid-${String(i).padStart(2, "0")}`,
    workspace: { workspacePath: WORKSPACE },
    // The tie spans both the backend's default cutoff and an HTTP page boundary.
    updatedAt: 1_700_000_000_000 - (i >= 48 && i <= 50 ? 48 : i),
  }));
  const request = vi.fn(async (id: number, method: string, params: Record<string, unknown>) => {
    expect(method).toBe("session/list");
    expect(params.workspace).toEqual({ workspacePath: WORKSPACE, workspaceKey: WORKSPACE });
    const limit = (params.limit as number | undefined) ?? 50;
    return { id, result: { sessions: rows.slice(0, limit) } };
  });
  const server = new ZcodeAcpServer();
  onTestFinished(() => server.dispose());
  server.sessionCwds.set("project", WORKSPACE);
  vi.spyOn(server, "ensureBackend").mockResolvedValue({ request } as ZcodeBackend);
  return { server, request, rows };
}

async function bootHistory(server: ZcodeAcpServer): Promise<string> {
  const http = createServer(createSessionListHandler(zcodeBridgeTarget(server)));
  await once(http.listen(0, "127.0.0.1"), "listening");
  onTestFinished(() => new Promise<void>((resolve) => http.close(() => resolve())));
  return `http://127.0.0.1:${(http.address() as AddressInfo).port}/sessions`;
}

async function fetchPage(
  endpoint: string,
  limit: number,
  cursor: BridgeHistoryPage["nextCursor"] = null,
): Promise<BridgeHistoryPage> {
  const url = new URL(endpoint);
  url.searchParams.set("limit", String(limit));
  if (cursor) {
    url.searchParams.set("before", String(cursor.before));
    url.searchParams.set("beforeId", cursor.beforeId);
  }
  const response = await fetch(url);
  const body = await response.text();
  expect(response.status, body).toBe(200);
  return JSON.parse(body) as BridgeHistoryPage;
}

it("lists all native history in timestamp and descending ID order across composite cursors", async () => {
  const { server, request, rows } = historyFixture();
  const endpoint = await bootHistory(server);
  const ordered = [...rows.slice(0, 48), rows[50]!, rows[49]!, rows[48]!, rows[51]!];
  const limit = 10;
  let cursor: BridgeHistoryPage["nextCursor"] = null;

  for (let start = 0; start < ordered.length; start += limit) {
    const page = await fetchPage(endpoint, limit, cursor);
    const expected = ordered.slice(start, start + limit);
    expect(page.sessions.map((row) => row.sessionId)).toEqual(expected.map((row) => row.sessionId));
    const last = expected.at(-1)!;
    expect(page.nextCursor).toEqual(
      start + limit < ordered.length ? { before: last.updatedAt, beforeId: last.sessionId } : null,
    );
    cursor = page.nextCursor;
  }
  expect(request).toHaveBeenCalledTimes(Math.ceil(ordered.length / limit));
});

it("lists both older resumable sessions one per page when the first 50 are live or running", async () => {
  const { server, request, rows } = historyFixture();
  for (const row of rows.slice(0, 49)) {
    const acpSid = `acp-${row.sessionId}`;
    server.registerSession(acpSid, row.sessionId);
    server.markSessionActive(acpSid);
  }
  server.pendingTurns.set("turn", { zcodeSid: rows[49]!.sessionId, cancelled: false });
  const endpoint = await bootHistory(server);
  const first = await fetchPage(endpoint, 1);
  expect(first.sessions.map((row) => row.sessionId)).toEqual([rows[50]!.sessionId]);
  expect(first.nextCursor).toEqual({ before: rows[50]!.updatedAt, beforeId: rows[50]!.sessionId });

  const second = await fetchPage(endpoint, 1, first.nextCursor);
  expect(second.sessions.map((row) => row.sessionId)).toEqual([rows[51]!.sessionId]);
  expect(second.nextCursor).toBeNull();
  expect(request).toHaveBeenCalledTimes(2);
});

it("leaves the backend limit omitted for an ordinary ACP V1 session listing", async () => {
  const { server, request } = historyFixture();
  const response = await listSessions(server, { cwd: WORKSPACE });
  expect(response.sessions).toHaveLength(50);
  expect(request).toHaveBeenCalledTimes(1);
  expect(request.mock.calls[0]![2]).not.toHaveProperty("limit");
});

it("reads the archive store once per HTTP history page, isolates engines, and sees cross-request writes", async () => {
  writeRawArchiveStore(
    JSON.stringify({ archived: ["sid-01", "sid-03", "pi:sid-02", "antigravity:sid-04"] }),
  );
  const { server } = historyFixture();
  const endpoint = await bootHistory(server);

  archiveReads.count = 0;
  const page1 = await fetchPage(endpoint, 10);
  expect(archiveReads.count).toBe(1);
  expect(
    page1.sessions.slice(0, 5).map((s) => ({ id: s.sessionId, archived: s.archived })),
  ).toEqual([
    { id: "sid-00", archived: false },
    { id: "sid-01", archived: true },
    { id: "sid-02", archived: false },
    { id: "sid-03", archived: true },
    { id: "sid-04", archived: false },
  ]);

  // Simulate another bridge updating the archive file between requests.
  writeRawArchiveStore(JSON.stringify({ archived: ["sid-00"] }));
  archiveReads.count = 0;
  const page1Again = await fetchPage(endpoint, 10);
  expect(archiveReads.count).toBe(1);
  expect(
    page1Again.sessions.slice(0, 4).map((s) => ({ id: s.sessionId, archived: s.archived })),
  ).toEqual([
    { id: "sid-00", archived: true },
    { id: "sid-01", archived: false },
    { id: "sid-02", archived: false },
    { id: "sid-03", archived: false },
  ]);
});

it("preserves empty ID behavior, corrupt store fallback, and skips reading on an empty HTTP page", async () => {
  const rows = [
    { sessionId: "sid-live", workspace: { workspacePath: WORKSPACE }, updatedAt: 4_000 },
    { sessionId: "sid-ok", workspace: { workspacePath: WORKSPACE }, updatedAt: 3_000 },
    { sessionId: "sid-other", workspace: { workspacePath: WORKSPACE }, updatedAt: 2_000 },
    { sessionId: "", workspace: { workspacePath: WORKSPACE }, updatedAt: 1_000 },
  ];
  const request = vi.fn(async (id: number, method: string) => {
    expect(method).toBe("session/list");
    return { id, result: { sessions: rows } };
  });
  const server = new ZcodeAcpServer();
  onTestFinished(() => server.dispose());
  server.sessionCwds.set("project", WORKSPACE);
  server.registerSession("acp-live", "sid-live");
  server.markSessionActive("acp-live");
  vi.spyOn(server, "ensureBackend").mockResolvedValue({ request } as unknown as ZcodeBackend);
  const endpoint = await bootHistory(server);

  // Empty ID in store must never mark an empty-id row as archived; live session stays excluded.
  writeRawArchiveStore(JSON.stringify({ archived: ["", "sid-ok"] }));
  archiveReads.count = 0;
  const page = await fetchPage(endpoint, 10);
  expect(archiveReads.count).toBe(1);
  expect(page.sessions.map((s) => ({ id: s.sessionId, archived: s.archived }))).toEqual([
    { id: "sid-ok", archived: true },
    { id: "sid-other", archived: false },
    { id: "", archived: false },
  ]);

  // Corrupt store falls back to unarchived in one read across multiple rows.
  writeRawArchiveStore("{corrupt");
  archiveReads.count = 0;
  const fallback = await fetchPage(endpoint, 10);
  expect(archiveReads.count).toBe(1);
  expect(fallback.sessions.map((s) => ({ id: s.sessionId, archived: s.archived }))).toEqual([
    { id: "sid-ok", archived: false },
    { id: "sid-other", archived: false },
    { id: "", archived: false },
  ]);

  // When cursor leaves an empty page, the archive store is not read at all.
  archiveReads.count = 0;
  const empty = await fetchPage(endpoint, 10, { before: 1, beforeId: "sid-00" });
  expect(empty.sessions).toEqual([]);
  expect(empty.nextCursor).toBeNull();
  expect(archiveReads.count).toBe(0);
});
