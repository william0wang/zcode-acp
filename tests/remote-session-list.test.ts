import { once } from "node:events";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";

import { beforeEach, expect, it, onTestFinished, vi } from "vitest";

const archiveReads = vi.hoisted(() => ({ count: 0 }));
const listSessionsHook = vi.hoisted(() => ({
  override: null as
    | null
    | (() => Promise<{
        sessions: Array<{
          sessionId: string;
          cwd: string;
          title?: string;
          updatedAt?: string | null;
        }>;
      }>),
}));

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

vi.mock("../src/handlers/session.js", async (getOriginal) => {
  const original = await getOriginal<typeof import("../src/handlers/session.js")>();
  return {
    ...original,
    listSessions(...args: Parameters<typeof original.listSessions>) {
      if (listSessionsHook.override) {
        return listSessionsHook.override() as ReturnType<typeof original.listSessions>;
      }
      return original.listSessions(...args);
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
  listSessionsHook.override = null;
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

it("pre-parses updatedAt once per resumable row instead of inside sort comparisons", async () => {
  const { server } = historyFixture();
  const endpoint = await bootHistory(server);
  const parseSpy = vi.spyOn(Date, "parse");
  onTestFinished(() => parseSpy.mockRestore());

  parseSpy.mockClear();
  const page1 = await fetchPage(endpoint, 10);
  expect(page1.sessions).toHaveLength(10);
  expect(page1.nextCursor).not.toBeNull();
  expect(parseSpy.mock.calls.length).toBeLessThanOrEqual(52);

  parseSpy.mockClear();
  const page2 = await fetchPage(endpoint, 10, page1.nextCursor);
  expect(page2.sessions).toHaveLength(10);
  expect(parseSpy.mock.calls.length).toBeLessThanOrEqual(52);
});

it("sorts tied and invalid/missing updatedAt deterministically across composite and bare cursors", async () => {
  const tiedIso = "2026-12-15T08:00:00.000Z";
  const tiedMs = Date.parse(tiedIso);
  const newerIso = "2026-12-15T09:00:00.000Z";
  const newerMs = Date.parse(newerIso);

  const syntheticRows: Array<{
    sessionId: string;
    cwd: string;
    title?: string;
    updatedAt?: string | null;
  }> = [
    // Mix order deliberately so sorting must arrange everything cleanly.
    { sessionId: "inv-b", cwd: WORKSPACE, updatedAt: "not-a-date" },
    { sessionId: "tied-05", cwd: WORKSPACE, updatedAt: tiedIso },
    { sessionId: "inv-d", cwd: WORKSPACE, updatedAt: undefined },
    { sessionId: "newer-a", cwd: WORKSPACE, updatedAt: newerIso },
    { sessionId: "inv-a", cwd: WORKSPACE, updatedAt: "" },
    { sessionId: "inv-c", cwd: WORKSPACE, updatedAt: null },
    ...Array.from({ length: 24 }, (_, i) => ({
      sessionId: `tied-${String(i === 5 ? 24 : i).padStart(2, "0")}`,
      cwd: WORKSPACE,
      updatedAt: tiedIso,
    })),
  ];

  listSessionsHook.override = async () => ({ sessions: syntheticRows });
  const server = new ZcodeAcpServer();
  onTestFinished(() => server.dispose());
  server.sessionCwds.set("project", WORKSPACE);
  const endpoint = await bootHistory(server);

  // Expected total order: newer-a, then tied-24..tied-00 (descending ID), then inv-d..inv-a (all 0ms, descending ID).
  const expectedIds = [
    "newer-a",
    ...Array.from({ length: 25 }, (_, i) => `tied-${String(24 - i).padStart(2, "0")}`),
    "inv-d",
    "inv-c",
    "inv-b",
    "inv-a",
  ];

  const collected: string[] = [];
  let cursor: BridgeHistoryPage["nextCursor"] = null;
  let pages = 0;
  do {
    const page = await fetchPage(endpoint, 7, cursor);
    collected.push(...page.sessions.map((s) => s.sessionId));
    cursor = page.nextCursor;
    pages += 1;
    // Page 1 ends inside the tied millisecond; page 4 ends inside the 0ms invalid/missing group.
    if (pages === 1) {
      expect(page.nextCursor).toEqual({ before: tiedMs, beforeId: "tied-19" });
    }
    if (pages === 4) {
      expect(page.nextCursor).toEqual({ before: 0, beforeId: "inv-c" });
    }
  } while (cursor !== null);

  expect(collected).toEqual(expectedIds);

  // Bare ?before=<ms> without beforeId conservatively drops rows tied at that millisecond.
  const bareUrl = new URL(endpoint);
  bareUrl.searchParams.set("limit", "10");
  bareUrl.searchParams.set("before", String(tiedMs));
  const bareResp = await fetch(bareUrl);
  expect(bareResp.status).toBe(200);
  const barePage = (await bareResp.json()) as BridgeHistoryPage;
  expect(barePage.sessions.map((s) => s.sessionId)).toEqual(["inv-d", "inv-c", "inv-b", "inv-a"]);
  expect(barePage.nextCursor).toBeNull();

  // Bare ?before=<newerMs> skips newer-a and starts at tied-24.
  const bareNewerUrl = new URL(endpoint);
  bareNewerUrl.searchParams.set("limit", "2");
  bareNewerUrl.searchParams.set("before", String(newerMs));
  const bareNewerResp = await fetch(bareNewerUrl);
  expect(bareNewerResp.status).toBe(200);
  const bareNewerPage = (await bareNewerResp.json()) as BridgeHistoryPage;
  expect(bareNewerPage.sessions.map((s) => s.sessionId)).toEqual(["tied-24", "tied-23"]);
  expect(bareNewerPage.nextCursor).toEqual({ before: tiedMs, beforeId: "tied-23" });
});
