import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { probeInitialModelCatalog } from "../src/config/initial-model-catalog.js";
import { newSession } from "../src/handlers/session.js";
import { ZcodeAcpServer } from "../src/server.js";
import { ZCODE_CREDS_PATH } from "../src/utils.js";

/**
 * A REAL custom-install bundle entry that is not an audited release: the
 * published shape under the hermetic HOME with a version below every
 * capability floor. Pointing ZCODE_BIN at it is the deterministic way to say
 * "a bundle the bridge cannot verify" on every host — a bogus path stopped
 * working for that once a non-entry override fell back to the published list
 * (proposal 0004: the env var's CLI meaning keeps main's fallback behavior).
 */
function writeUnverifiedEntry(name: string): string {
  const resources = path.join(process.env.HOME!, name, "resources");
  mkdirSync(path.join(resources, "glm"), { recursive: true });
  const entry = path.join(resources, "glm", "zcode.cjs");
  writeFileSync(entry, "console.log('unverified')");
  const pkgBytes = Buffer.from(
    JSON.stringify({ name: "@zcode/desktop", version: "3.0.0" }),
    "utf8",
  );
  const headerJson = Buffer.from(
    JSON.stringify({ files: { "package.json": { size: pkgBytes.length, offset: "0" } } }),
    "utf8",
  );
  const alignedLen = (headerJson.length + 3) & ~3;
  const sizeBuf = Buffer.alloc(16);
  sizeBuf.writeUInt32LE(4, 0);
  sizeBuf.writeUInt32LE(8 + alignedLen, 4);
  sizeBuf.writeUInt32LE(4 + alignedLen, 8);
  sizeBuf.writeUInt32LE(headerJson.length, 12);
  writeFileSync(
    path.join(resources, "app.asar"),
    Buffer.concat([sizeBuf, headerJson, Buffer.alloc(alignedLen - headerJson.length), pkgBytes]),
  );
  return entry;
}

it("never starts an unverified backend that would silently persist a deferred create", async () => {
  vi.stubEnv("ZCODE_BIN", writeUnverifiedEntry("unverified-a"));
  const persist = vi.fn();
  const legacyBackend = {
    request: vi.fn(async () => {
      persist();
      return { result: { session: { sessionId: "persisted" } } };
    }),
  };
  const factory = vi.fn(
    async () => ({ ensureBackend: async () => legacyBackend }) as unknown as ZcodeAcpServer,
  );
  expect(await probeInitialModelCatalog(process.env.HOME!, factory)).toBeNull();
  expect(factory).not.toHaveBeenCalled();
  expect(legacyBackend.request).not.toHaveBeenCalled();
  expect(persist).not.toHaveBeenCalled();
  vi.unstubAllEnvs();
});

it("retains local model fallback without spawning an unverified backend after the flight settles", async () => {
  vi.stubEnv("ZCODE_BIN", writeUnverifiedEntry("unverified-b"));
  expect(ZCODE_CREDS_PATH.startsWith(`${process.env.HOME}/`)).toBe(true);
  mkdirSync(path.dirname(ZCODE_CREDS_PATH), { recursive: true });
  writeFileSync(
    ZCODE_CREDS_PATH,
    JSON.stringify({
      provider: {
        "local-fixture": {
          enabled: true,
          options: { apiKeyRequired: false },
          models: { "local-model": {} },
        },
      },
    }),
  );
  const server = new ZcodeAcpServer();
  const spawn = vi.spyOn(ZcodeAcpServer.prototype, "ensureBackend");
  try {
    const cwd = process.env.HOME!;
    // #491: the response WAITS for the flight, so once it resolves the probe has
    // already settled null (unverified backend declined) and the entry is gone.
    const response = await newSession(server, { cwd, mcpServers: [] });
    expect(server.initialCatalogFlights.has(cwd)).toBe(false);
    expect(response.sessionId).toBeTruthy();
    expect(response.configOptions?.find((option) => option.id === "model")).toMatchObject({
      id: "model",
      type: "select",
      currentValue: "local-fixture\\local-model",
    });
    expect(server.backend).toBeNull();
    expect(spawn).not.toHaveBeenCalled();
    expect(server.initialCatalogCache.size).toBe(0);
  } finally {
    server.dispose();
    spawn.mockRestore();
    vi.unstubAllEnvs();
  }
});
