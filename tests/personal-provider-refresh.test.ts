import { beforeEach, expect, it, vi } from "vitest";

import { readPersonalProviderRules } from "../src/config/account-provider.js";
import {
  registryContextWindow,
  resetRegistryContextWindowForTests,
} from "../src/config/registry-context-window.js";
import { zcodePersonalProviderPath } from "../src/utils.js";

const writtenAt = 1_800_000_000_000;
const stats = vi.hoisted(() => vi.fn());
const reads = vi.hoisted(() => vi.fn());
const onCompile = vi.hoisted(() => vi.fn());
const files = vi.hoisted(() => new Map<string, string>());

vi.mock("node:fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs")>()),
  statSync(file: string) {
    stats(file);
    const data = files.get(file);
    if (data === undefined) throw new Error("missing");
    return { ino: 1, size: Buffer.byteLength(data), mtimeMs: 2, ctimeMs: writtenAt };
  },
  readFileSync(file: string) {
    reads(file);
    const data = files.get(file);
    if (data === undefined) throw new Error("missing");
    return data;
  },
}));

vi.mock("../src/config/account-provider.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/config/account-provider.js")>()),
  readBuiltinTable: () => ({
    key: "fixed",
    table: {
      config: {
        modelConfigRules: {
          get modelRules() {
            onCompile();
            return [];
          },
          modelApiRules: [],
          providerSiteRules: [],
          builtinProviderModelRules: [],
          templateModelRules: ["a", "b"].map((templateId, i) => ({
            templateId,
            modelId: "model",
            config: { properties: { contextWindow: (i + 1) * 4096 } },
          })),
        },
      },
    },
  }),
}));

function writeRule(templateId: string) {
  files.set(
    zcodePersonalProviderPath(),
    JSON.stringify({
      config: { providerConfigRules: { providerRules: [{ providerId: "custom", templateId }] } },
    }),
  );
}

const windowForModel = () => registryContextWindow("custom", "model");

beforeEach(() => {
  files.clear();
  vi.stubEnv("ZCODE_HOME", "first");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(writtenAt);
  // Observe absence before reusing the same path and metadata in each test.
  readPersonalProviderRules();
  resetRegistryContextWindowForTests();
  writeRule("a");
  return () => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  };
});

it("reuses stable rules and refreshes an equal-length rewrite with identical stat fields", () => {
  const first = readPersonalProviderRules();
  expect(first[0]?.templateId).toBe("a");
  expect(readPersonalProviderRules()).toBe(first);
  writeRule("b");
  expect(readPersonalProviderRules()[0]?.templateId).toBe("b");
});

it("refreshes a memoized window without a separate rules lookup", () => {
  expect(windowForModel()).toBe(4096);
  writeRule("b");
  expect(windowForModel()).toBe(8192);
});

it("tracks the personal path even when file metadata matches", () => {
  expect(windowForModel()).toBe(4096);
  vi.setSystemTime(writtenAt + 2000);
  expect(windowForModel()).toBe(4096);
  vi.stubEnv("ZCODE_HOME", "second");
  writeRule("b");
  expect(windowForModel()).toBe(8192);
});

it("drops stale answers on corruption and removal and recovers after each", () => {
  expect(windowForModel()).toBe(4096);
  const file = zcodePersonalProviderPath();
  files.set(file, "{".padEnd(files.get(file)!.length));
  expect(windowForModel()).toBeNull();
  writeRule("b");
  expect(windowForModel()).toBe(8192);
  files.delete(file);
  expect(windowForModel()).toBeNull();
  writeRule("a");
  expect(windowForModel()).toBe(4096);
});

it("skips recompilation on a stable file and refreshes after a direct rules read", () => {
  expect(windowForModel()).toBe(4096);
  onCompile.mockClear();
  expect(windowForModel()).toBe(4096);
  expect(onCompile).not.toHaveBeenCalled();
  writeRule("b");
  expect(readPersonalProviderRules()[0]?.templateId).toBe("b");
  expect(windowForModel()).toBe(8192);
});

it("checks once after the collision window even if the edit had no intervening lookup", () => {
  expect(windowForModel()).toBe(4096);
  writeRule("b");
  vi.setSystemTime(writtenAt + 2000);
  expect(windowForModel()).toBe(8192);
  expect(readPersonalProviderRules()[0]?.templateId).toBe("b");
});

it("uses only stat for 100 stable lookups after the final check", () => {
  expect(windowForModel()).toBe(4096);
  vi.setSystemTime(writtenAt + 2000);
  expect(windowForModel()).toBe(4096);
  stats.mockClear();
  reads.mockClear();
  onCompile.mockClear();
  for (let i = 0; i < 100; i++) expect(windowForModel()).toBe(4096);
  expect(stats).toHaveBeenCalledTimes(100);
  expect(reads).not.toHaveBeenCalled();
  expect(onCompile).not.toHaveBeenCalled();
});
