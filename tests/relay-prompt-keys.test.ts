import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getOrCreateRelayPromptResponse } from "../src/relay/prompt-keys.js";
import { withFileLock } from "../src/settings/file-lock.js";

let home: string;

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "relay-prompt-keys-test-"));
  vi.stubEnv("ZCODE_HOME", home);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

function storePath(): string {
  return path.join(home, "v2", "acp-relay-prompt-keys.json");
}

describe("Relay prompt key persistence", () => {
  it("keeps full responses separate by engine/workspace/session scope", async () => {
    const first = { messageId: "m1", _meta: { zcode: { delivery: "queued" } } } as const;
    const second = { messageId: "m2", _meta: { zcode: { delivery: "running" } } } as const;
    const third = { messageId: "m3", _meta: { zcode: { delivery: "running" } } } as const;
    const a = await getOrCreateRelayPromptResponse('["pi","/work/a","s1"]', "same", () => first);
    const b = await getOrCreateRelayPromptResponse('["pi","/work/b","s1"]', "same", () => second);
    const c = await getOrCreateRelayPromptResponse(
      '["antigravity","/work/a","s1"]',
      "same",
      () => third,
    );
    const retry = await getOrCreateRelayPromptResponse('["pi","/work/a","s1"]', "same", () => {
      throw new Error("cached response should win");
    });

    expect(a).toEqual(first);
    expect(b).toEqual(second);
    expect(c).toEqual(third);
    expect(retry).toEqual(first);
  });

  it("merges concurrent writes after re-reading under the shared file lock", async () => {
    const lockFile = storePath();
    const staleForeignView = JSON.stringify({
      "other-scope": { foreign: { messageId: "foreign" } },
    });
    let releaseHolder!: () => void;
    let lockAcquired!: () => void;
    const held = new Promise<void>((resolve) => (lockAcquired = resolve));
    const holder = withFileLock(lockFile, async () => {
      lockAcquired();
      await new Promise<void>((resolve) => (releaseHolder = resolve));
    });
    await held;

    const pending = Promise.all(
      Array.from({ length: 16 }, (_, index) =>
        getOrCreateRelayPromptResponse("engine/workspace/session", `key-${index}`, () => ({
          messageId: `message-${index}`,
          _meta: { zcode: { delivery: "queued" } },
        })),
      ),
    );
    await writeFile(lockFile, staleForeignView, "utf8");
    releaseHolder();
    await holder;
    await pending;

    const table = JSON.parse(await readFile(lockFile, "utf8")) as Record<string, unknown>;
    expect(Object.keys(table["engine/workspace/session"] as object)).toHaveLength(16);
    expect(table["other-scope"]).toEqual({ foreign: { messageId: "foreign" } });
  });

  it("serves the current response when the durable store cannot be opened", async () => {
    const blockedHome = path.join(home, "file-as-home");
    await writeFile(blockedHome, "not a directory", "utf8");
    vi.stubEnv("ZCODE_HOME", blockedHome);

    await expect(
      getOrCreateRelayPromptResponse("scope", "key", () => ({
        messageId: "in-memory-response",
        _meta: { zcode: { delivery: "running" } },
      })),
    ).resolves.toEqual({
      messageId: "in-memory-response",
      _meta: { zcode: { delivery: "running" } },
    });
  });

  it("evicts the oldest key after the per-session retention limit", async () => {
    for (let index = 0; index < 201; index++) {
      await getOrCreateRelayPromptResponse("scope", `key-${index}`, () => ({
        messageId: `message-${index}`,
      }));
    }

    let recreated = false;
    await getOrCreateRelayPromptResponse("scope", "key-0", () => {
      recreated = true;
      return { messageId: "new-message" };
    });
    expect(recreated).toBe(true);
  });
});
