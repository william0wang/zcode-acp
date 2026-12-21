import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";

import { afterEach, expect, it, vi } from "vitest";

import {
  engineAliasOf,
  readEngineAliases,
  recordEngineAlias,
  removeEngineAlias,
} from "../src/relay/engine-aliases.js";
import * as lock from "../src/settings/file-lock.js";

const original = { kind: "pi", sessionId: "first", cwd: "/work", at: 1 };
const foreign = { ...original, sessionId: "other" };

function store() {
  const env = { ZCODE_HOME: mkdtempSync(path.join(homedir(), "bindings-")) };
  return { env, file: path.join(env.ZCODE_HOME, "v2", "acp-engine-aliases.json") };
}

afterEach(() => {
  vi.restoreAllMocks();
});

it.each(["record", "replace", "start", "remove"])(
  "%s merges the lock holder's addition and removal",
  async (operation) => {
    const { env, file } = store();
    const before = operation === "record" ? {} : { local: original };
    const alias =
      operation === "start"
        ? { ...original, started: true as const }
        : { ...original, sessionId: "new" };
    const expected = { ...alias };
    const writer = { ...env };
    let pending: Promise<boolean>;
    await lock.withFileLock(file, async () => {
      writeFileSync(file, JSON.stringify({ ...before, deleted: foreign }));
      pending =
        operation === "remove"
          ? removeEngineAlias("local", writer)
          : recordEngineAlias("local", alias, writer);
      writer.ZCODE_HOME = path.join(env.ZCODE_HOME, "elsewhere");
      alias.sessionId = "changed while waiting";
      await setImmediate();
      expect.soft(readEngineAliases(env)).toEqual({ ...before, deleted: foreign });
      writeFileSync(file, JSON.stringify({ ...before, added: foreign }));
    });
    await pending!;
    expect(existsSync(`${file}.lock`)).toBe(false);
    expect(readEngineAliases(env)).toEqual(
      operation === "remove" ? { added: foreign } : { local: expected, added: foreign },
    );
    expect(engineAliasOf("added", { ...env })).toEqual(foreign);
  },
);

it("does not rewrite a missing key or bypass a failed lock", async () => {
  const { env, file } = store();
  await recordEngineAlias("keep", original, env);
  const raw = JSON.stringify({ keep: original });
  writeFileSync(file, raw);
  await removeEngineAlias("missing", env);
  expect(readFileSync(file, "utf8")).toBe(raw);
  vi.spyOn(lock, "withFileLock").mockRejectedValueOnce(new Error("lock timeout"));
  await removeEngineAlias("keep", env);
  expect(readFileSync(file, "utf8")).toBe(raw);
});

it("keeps unreadable contents intact when recording a binding", async () => {
  const { env, file } = store();
  await lock.withFileLock(file, async () => writeFileSync(file, "{"));
  await recordEngineAlias("new", original, env);
  expect(readEngineAliases(env)).toEqual({});
  expect(readFileSync(file, "utf8")).toBe("{");
});

it.each([false, true])(
  "undoes only its own unsent start on lock release (prior history: %s)",
  async (started) => {
    const { env } = store();
    const before = started ? { ...original, started: true as const } : original;
    await recordEngineAlias("local", before, env);
    const alive = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
    await recordEngineAlias("local", { ...original, started: true }, env, alive);
    expect(engineAliasOf("local", env)).toEqual(before);
  },
);
