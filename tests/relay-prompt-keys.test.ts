import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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

async function seedFullScope(): Promise<void> {
  const scope = Object.fromEntries(
    Array.from({ length: 200 }, (_, i) => [`key-${i}`, { messageId: `message-${i}` }]),
  );
  await mkdir(path.dirname(storePath()));
  await writeFile(storePath(), JSON.stringify({ scope }));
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

  it("replays a numeric key's full response after rollover without creating another job", async () => {
    await seedFullScope();
    const queued = { messageId: "seven", _meta: { zcode: { delivery: "queued" } } };
    await getOrCreateRelayPromptResponse("scope", "7", () => queued);
    const create = vi.fn(() => ({ messageId: "unexpected" }));
    expect(await getOrCreateRelayPromptResponse("scope", "7", create)).toEqual(queued);
    await getOrCreateRelayPromptResponse("other", "7", () => ({ messageId: "other-seven" }));
    await getOrCreateRelayPromptResponse("scope", "2", () => ({ messageId: "two" }));
    await getOrCreateRelayPromptResponse("scope", "$order", () => ({ messageId: "real" }));

    expect(await getOrCreateRelayPromptResponse("scope", "7", create)).toEqual(queued);
    expect(await getOrCreateRelayPromptResponse("scope", "2", create)).toEqual({
      messageId: "two",
    });
    expect(create).not.toHaveBeenCalled();
    const { scope, other } = JSON.parse(await readFile(storePath(), "utf8"));
    expect(other["7"]).toEqual({ messageId: "other-seven" });
    expect(scope["7"]).toEqual(queued);
    expect(scope.$order).toEqual({ messageId: "real" });
    expect(scope["key-2"]).toBeUndefined();
    expect(scope["key-3"]).toEqual({ messageId: "message-3" });
    const responses = Object.values(scope).filter(
      (value) => typeof value === "object" && value !== null && "messageId" in value,
    );
    expect(responses).toHaveLength(200);
  });

  it("evicts the oldest key even after a retry and keeps ordinary tables flat", async () => {
    await seedFullScope();
    const create = vi.fn(() => ({ messageId: "new-message" }));
    await getOrCreateRelayPromptResponse("scope", "key-0", create);
    expect(create).not.toHaveBeenCalled();
    await getOrCreateRelayPromptResponse("scope", "key-200", create);

    const { scope } = JSON.parse(await readFile(storePath(), "utf8"));
    expect(Object.keys(scope)).toEqual(Array.from({ length: 200 }, (_, i) => `key-${i + 1}`));
    await getOrCreateRelayPromptResponse("scope", "key-0", create);
    expect(create).toHaveBeenCalledTimes(2);
  });
});
