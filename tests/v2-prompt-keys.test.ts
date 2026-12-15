/**
 * prompt-keys.ts cross-process write tests.
 *
 * The store file (~/.zcode/v2/acp-prompt-keys.json) is shared by EVERY bridge
 * process, so two writers must not erase each other: a remember has to
 * re-read the latest disk state INSIDE the file lock and merge into it, not
 * write a table captured before the lock. These run against real temp files —
 * the invariant under test IS the lock + merge behaviour (same reasoning as
 * tests/settings-atomic-write.test.ts).
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { withFileLock } from "../src/settings/file-lock.js";
import { lookupPromptKey, rememberPromptKey } from "../src/v2/prompt-keys.js";

let home: string;

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "prompt-keys-test-"));
  vi.stubEnv("ZCODE_HOME", home);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

function storePath(): string {
  return path.join(home, "v2", "acp-prompt-keys.json");
}

async function readStore(): Promise<string> {
  try {
    return await readFile(storePath(), "utf8");
  } catch {
    return "{}";
  }
}

describe("rememberPromptKey cross-writer safety", () => {
  it("keeps every key written by concurrent rememberPromptKey calls", async () => {
    await Promise.all(
      Array.from({ length: 16 }, (_, i) => rememberPromptKey("sess", `key-${i}`, `msg-${i}`)),
    );
    for (let i = 0; i < 16; i++) {
      expect(lookupPromptKey("sess", `key-${i}`)).toBe(`msg-${i}`);
    }
  });

  it("merges with a foreign bridge's write that lands while the lock is held", async () => {
    // The foreign bridge read the store before our key existed and writes its
    // stale view back: without an in-lock re-read + merge that write erases
    // the key this bridge just remembered (last-writer-wins).
    const staleForeignView = JSON.stringify({ "other-sess": { foreign: "foreign-msg" } }, null, 2);

    let releaseHolder: () => void = () => {};
    let lockAcquired: () => void = () => {};
    const held = new Promise<void>((resolve) => (lockAcquired = resolve));
    const holder = withFileLock(storePath(), async () => {
      lockAcquired();
      await new Promise<void>((resolve) => (releaseHolder = resolve));
    });
    await held;

    // Queues on the held lock (and on the old sync code: writes immediately).
    const remembered = rememberPromptKey("sess", "ours", "ours-msg");
    // The foreign bridge's stale write lands inside the lock window.
    await mkdir(path.dirname(storePath()), { recursive: true });
    await writeFile(storePath(), staleForeignView, "utf8");
    releaseHolder();
    await holder;
    await remembered;

    expect(lookupPromptKey("sess", "ours")).toBe("ours-msg");
    expect(lookupPromptKey("other-sess", "foreign")).toBe("foreign-msg");
    expect(JSON.parse(await readStore())).toEqual({
      sess: { ours: "ours-msg" },
      "other-sess": { foreign: "foreign-msg" },
    });
  });
});
