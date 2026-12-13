import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import { expect, it, onTestFinished, vi } from "vitest";

import type { ZcodeBackend } from "../src/backend/client.js";
import { listSessions } from "../src/handlers/session.js";
import type { BridgeHistoryPage } from "../src/remote/bridge-target.js";
import { zcodeBridgeTarget } from "../src/remote/endpoint.js";
import { createSessionListHandler } from "../src/remote/session-list-endpoint.js";
import { ZcodeAcpServer } from "../src/server.js";

const WORKSPACE = "/test/project";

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
