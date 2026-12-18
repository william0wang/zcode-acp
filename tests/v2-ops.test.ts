import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import type * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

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
});

describe("V2 session/list archive flags", () => {
  it("filters, sorts and pages by the archive flags", async () => {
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

    const page1 = await listV2(client, { archived: "include" });
    expect(page1.sessions).toHaveLength(50);
    expect(page1.nextCursor).toBe("offset_50");
    // Among tied timestamps (48..51), ascending sessionId puts sid-48, sid-49 on page 1.
    expect(page1.sessions.slice(48).map((s) => s.sessionId)).toEqual(["sid-48", "sid-49"]);
    expect(page1.sessions.find((s) => s.sessionId === "sid-01")?.archived).toBe(true);
    expect(page1.sessions.find((s) => s.sessionId === "sid-02")?.archived).toBe(false);

    const page2 = await listV2(client, { archived: "include", cursor: page1.nextCursor });
    expect(page2.sessions.map((s) => s.sessionId)).toEqual([
      "sid-50",
      "sid-51",
      "sid-52",
      "sid-53",
      "sid-54",
    ]);
    expect(page2.sessions.find((s) => s.sessionId === "sid-50")?.archived).toBe(true);
    expect(page2.nextCursor).toBeUndefined();

    const excluded = await listV2(client);
    expect(excluded.sessions.some((s) => s.sessionId === "sid-01")).toBe(false);
    expect(excluded.nextCursor).toBe("offset_50");

    const only = await listV2(client, { archived: "only" });
    expect(only.sessions.map((s) => s.sessionId)).toEqual(["sid-01", "sid-50"]);
    expect(only.nextCursor).toBeUndefined();
  });

  it("resolves an alias, isolates engines, never archives an empty id, and survives a corrupt or replaced store", async () => {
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
    const flags = async () =>
      (await listV2(client, { archived: "include" })).sessions.map((s) => [
        s.sessionId,
        s.archived,
      ]);

    expect(await flags()).toEqual([
      ["acp-alias", true],
      ["other-sid", false],
      ["", false],
    ]);

    // A corrupt store falls back to unarchived rows.
    writeRawArchiveStore("{not valid json");
    expect(await flags()).toEqual([
      ["acp-alias", false],
      ["other-sid", false],
      ["", false],
    ]);

    // Another bridge's write to the shared file shows on the next request.
    writeRawArchiveStore(JSON.stringify({ archived: ["other-sid"] }));
    expect(await flags()).toEqual([
      ["acp-alias", false],
      ["other-sid", true],
      ["", false],
    ]);
  });
});
