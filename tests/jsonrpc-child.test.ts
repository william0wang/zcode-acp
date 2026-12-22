import process from "node:process";

import { afterEach, expect, it, vi } from "vitest";

import { backendCapabilities } from "../src/backend/adapter.js";
import { JsonRpcChild } from "../src/backend/jsonrpc-child.js";

/** The bridge's warnings — collected for the tests, not printed. */
const warnings = vi.hoisted(() => [] as string[]);
vi.mock("../src/utils.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/utils.js")>();
  return { ...actual, warn: (message: string) => warnings.push(message) };
});

/** The smallest concrete transport: what an adapter supplies beyond the base. */
class TestChild extends JsonRpcChild {
  readonly capabilities = backendCapabilities("zcode");

  protected handleNotification(): void {}
}

/** A real child process on the other end of the pipe, running `body`. */
function spawnChild(body: string): TestChild {
  return new TestChild({
    argv: [process.execPath, "-e", body],
    env: { ...process.env },
    sanitizeWatchdog: true,
    name: "test",
    logLabel: "test backend",
    cliLabel: "test",
    binEnvVar: "TEST_BIN",
  });
}

afterEach(() => {
  warnings.length = 0;
});

it("resolves a request whose answer carries raw U+2028/U+2029/U+0085 inside a string", async () => {
  // The backend serializes with JSON.stringify, which leaves these unescaped;
  // node:readline framed them as line breaks and the answer was lost.
  const child = spawnChild(`
    process.stdin.on("data", (line) => {
      const { id, params } = JSON.parse(String(line));
      const text = params.text + "\\u2028a\\u2029b\\u0085";
      process.stdout.write(JSON.stringify({ id, result: { text } }) + "\\n");
    });
  `);
  try {
    const response = await child.request(7, "session/resume", { text: "x" }, 10_000);
    expect(response.error).toBeUndefined();
    expect(response.result).toEqual({ text: "x\u2028a\u2029b\u0085" });
  } finally {
    await child.close();
  }
});

it("names a dropped unparseable line instead of ignoring it, and stops after a few", async () => {
  const child = spawnChild(`
    process.stdin.on("data", (line) => {
      const { id } = JSON.parse(String(line));
      for (let i = 0; i < 7; i++) {
        process.stdout.write('{"id": 9, "api_key": "s3cr3t-value", broken' + "\\n");
      }
      process.stdout.write(JSON.stringify({ id, result: { ok: true } }) + "\\n");
    });
  `);
  try {
    const response = await child.request(7, "ping", {}, 10_000);
    expect(response.result).toEqual({ ok: true });
  } finally {
    await child.close();
  }
  const named = warnings.filter((message) =>
    message.startsWith("backend: unparseable stdout line dropped ("),
  );
  expect(named).toHaveLength(5);
  expect(named[0]).toContain("chars, ");
  expect(named[0]).toContain('{"id": 9, "api_key": "<redacted>", broken');
  expect(named.join("\n")).not.toContain("s3cr3t-value");
  expect(warnings).toContain(
    "backend: more unparseable stdout lines dropped; logging stopped after 5",
  );
});
