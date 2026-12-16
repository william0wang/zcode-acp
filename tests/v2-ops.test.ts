import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import type * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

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

import { setSessionArchived } from "../src/archive-store.js";
import type { ZcodeBackend } from "../src/backend/client.js";
import { ZcodeAcpServer } from "../src/server.js";
import { zcodeHomeDir } from "../src/utils.js";
import { connectV2 } from "./v2-helpers.js";

const WORKSPACE = "/test/project";

interface BackendRow {
  sessionId: string;
  workspace: { workspacePath: string };
  title?: string;
  updatedAt?: number;
}

function archiveStoreFile(): string {
  return path.join(zcodeHomeDir(), "v2", "acp-archived-sessions.json");
}

function writeRawArchiveStore(content: string): void {
  const file = archiveStoreFile();
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content, "utf8");
}

function makeServer(rows: BackendRow[]): ZcodeAcpServer {
  const server = new ZcodeAcpServer();
  onTestFinished(() => server.dispose());
  const request = vi.fn(async (id: number, method: string, params: Record<string, unknown>) => {
    expect(method).toBe("session/list");
    const limit = (params.limit as number | undefined) ?? 50;
    return { id, result: { sessions: rows.slice(0, limit) } };
  });
  vi.spyOn(server, "ensureBackend").mockResolvedValue({ request } as unknown as ZcodeBackend);
  return server;
}

async function listV2(
  client: Awaited<ReturnType<typeof connectV2>>,
  params: Record<string, unknown> = {},
): Promise<v2.ListSessionsResponse> {
  const response = await client.request("session/list", { cwd: WORKSPACE, ...params });
  expect(response.error).toBeUndefined();
  return response.result as v2.ListSessionsResponse;
}

beforeEach(() => {
  rmSync(archiveStoreFile(), { force: true });
  archiveReads.count = 0;
});

describe("V2 session/list archive reads", () => {
  it("reads the archive store once per request while preserving filtering, sorting, and pagination", async () => {
    const rows: BackendRow[] = Array.from({ length: 55 }, (_, i) => ({
      sessionId: `sid-${String(i).padStart(2, "0")}`,
      workspace: { workspacePath: WORKSPACE },
      // Tie across the 50-row page boundary to verify ascending sessionId tiebreak.
      updatedAt: 1_700_000_000_000 - (i >= 48 && i <= 51 ? 48 : i),
    }));
    await setSessionArchived("sid-01", true);
    await setSessionArchived("sid-50", true);
    const server = makeServer(rows);
    const client = await connectV2(server);

    archiveReads.count = 0;
    const page1 = await listV2(client, { archived: "include" });
    expect(archiveReads.count).toBe(1);
    expect(page1.sessions).toHaveLength(50);
    expect(page1.nextCursor).toBe("offset_50");
    // Among tied timestamps (48..51), ascending sessionId puts sid-48, sid-49 on page 1.
    expect(page1.sessions.slice(48).map((s) => s.sessionId)).toEqual(["sid-48", "sid-49"]);
    expect(page1.sessions.find((s) => s.sessionId === "sid-01")?.archived).toBe(true);
    expect(page1.sessions.find((s) => s.sessionId === "sid-02")?.archived).toBe(false);

    archiveReads.count = 0;
    const page2 = await listV2(client, { archived: "include", cursor: page1.nextCursor });
    expect(archiveReads.count).toBe(1);
    expect(page2.sessions.map((s) => s.sessionId)).toEqual([
      "sid-50",
      "sid-51",
      "sid-52",
      "sid-53",
      "sid-54",
    ]);
    expect(page2.sessions.find((s) => s.sessionId === "sid-50")?.archived).toBe(true);
    expect(page2.nextCursor).toBeUndefined();

    archiveReads.count = 0;
    const excluded = await listV2(client);
    expect(archiveReads.count).toBe(1);
    expect(excluded.sessions.some((s) => s.sessionId === "sid-01")).toBe(false);
    expect(excluded.nextCursor).toBe("offset_50");

    archiveReads.count = 0;
    const only = await listV2(client, { archived: "only" });
    expect(archiveReads.count).toBe(1);
    expect(only.sessions.map((s) => s.sessionId)).toEqual(["sid-01", "sid-50"]);
    expect(only.nextCursor).toBeUndefined();
  });

  it("skips reading the archive store when the backend returns no sessions", async () => {
    const server = makeServer([]);
    const client = await connectV2(server);

    archiveReads.count = 0;
    const page = await listV2(client, { archived: "include" });
    expect(page).toEqual({ sessions: [] });
    expect(archiveReads.count).toBe(0);
  });

  it("preserves resolveSid alias lookup, multi-engine isolation, and empty ID behavior in one read", async () => {
    writeRawArchiveStore(
      JSON.stringify({ archived: ["", "zcode-real", "pi:other-sid", "antigravity:other-sid"] }),
    );
    const rows: BackendRow[] = [
      { sessionId: "acp-alias", workspace: { workspacePath: WORKSPACE }, updatedAt: 3_000 },
      { sessionId: "other-sid", workspace: { workspacePath: WORKSPACE }, updatedAt: 2_000 },
      { sessionId: "", workspace: { workspacePath: WORKSPACE }, updatedAt: 1_000 },
    ];
    const server = makeServer(rows);
    server.registerSession("acp-alias", "zcode-real");
    const client = await connectV2(server);

    archiveReads.count = 0;
    const page = await listV2(client, { archived: "include" });
    expect(archiveReads.count).toBe(1);
    expect(page.sessions.map((s) => ({ id: s.sessionId, archived: s.archived }))).toEqual([
      { id: "acp-alias", archived: true },
      { id: "other-sid", archived: false },
      { id: "", archived: false },
    ]);
  });

  it("falls back to unarchived rows on a corrupt archive store in a single read", async () => {
    writeRawArchiveStore("{not valid json");
    const rows: BackendRow[] = [
      { sessionId: "sid-1", workspace: { workspacePath: WORKSPACE }, updatedAt: 2_000 },
      { sessionId: "sid-2", workspace: { workspacePath: WORKSPACE }, updatedAt: 1_000 },
    ];
    const server = makeServer(rows);
    const client = await connectV2(server);

    archiveReads.count = 0;
    const page = await listV2(client, { archived: "include" });
    expect(archiveReads.count).toBe(1);
    expect(page.sessions.map((s) => ({ id: s.sessionId, archived: s.archived }))).toEqual([
      { id: "sid-1", archived: false },
      { id: "sid-2", archived: false },
    ]);
  });

  it("observes external bridge writes on the very next request without cross-request caching", async () => {
    const rows: BackendRow[] = [
      { sessionId: "sid-1", workspace: { workspacePath: WORKSPACE }, updatedAt: 2_000 },
      { sessionId: "sid-2", workspace: { workspacePath: WORKSPACE }, updatedAt: 1_000 },
    ];
    const server = makeServer(rows);
    const client = await connectV2(server);

    archiveReads.count = 0;
    const before = await listV2(client, { archived: "include" });
    expect(archiveReads.count).toBe(1);
    expect(before.sessions.map((s) => s.archived)).toEqual([false, false]);

    // Simulate another bridge writing the shared archive file directly.
    writeRawArchiveStore(JSON.stringify({ archived: ["sid-1"] }));
    archiveReads.count = 0;
    const afterArchive = await listV2(client, { archived: "include" });
    expect(archiveReads.count).toBe(1);
    expect(afterArchive.sessions.map((s) => s.archived)).toEqual([true, false]);

    writeRawArchiveStore(JSON.stringify({ archived: [] }));
    archiveReads.count = 0;
    const afterUnarchive = await listV2(client, { archived: "include" });
    expect(archiveReads.count).toBe(1);
    expect(afterUnarchive.sessions.map((s) => s.archived)).toEqual([false, false]);
  });
});
