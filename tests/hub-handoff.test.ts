/**
 * Hub registry handoff across a restart (src/remote/hub-handoff.ts): what the
 * successor restores, what it drops, and that a leftover can never surface
 * late. The restart path itself is covered in tests/hub-upgrade.test.ts.
 */

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  HUB_HANDOFF_MAX_AGE_MS,
  takeHubHandoff,
  writeHubHandoff,
} from "../src/remote/hub-handoff.js";
import { zcodeHomeDir } from "../src/utils.js";

// Below the ephemeral range on every platform: a test hub never binds it.
const PORT = 18555;

const handoffFile = () => path.join(zcodeHomeDir(), "v2", `acp-hub-handoff-${PORT}.json`);

const instance = (overrides: Record<string, unknown> = {}) => ({
  id: "4242",
  port: 18378,
  pid: process.pid,
  startedAt: 1,
  workspace: "/Users/dev/Develop/demo",
  sessions: [{ sessionId: "s1", updatedAt: 1 }],
  origin: "serve",
  backendKind: "zcode",
  ...overrides,
});

async function exitedPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  await new Promise<void>((resolve) => child.once("exit", () => resolve()));
  return child.pid!;
}

describe("hub registry handoff", () => {
  afterEach(() => {
    rmSync(handoffFile(), { force: true });
  });

  it("round-trips the registry and is consumed exactly once", () => {
    expect(writeHubHandoff(PORT, [instance(), instance({ id: "4243" })])).toBe(2);
    expect(takeHubHandoff(PORT).map((i) => i.id)).toEqual(["4242", "4243"]);
    expect(existsSync(handoffFile())).toBe(false);
    expect(takeHubHandoff(PORT)).toEqual([]);
  });

  it("drops an instance whose bridge did not survive the restart", async () => {
    const dead = await exitedPid();
    writeHubHandoff(PORT, [instance(), instance({ id: "dead", pid: dead })]);
    expect(takeHubHandoff(PORT).map((i) => i.id)).toEqual(["4242"]);
  });

  it("ignores a stale leftover and removes it", () => {
    writeHubHandoff(PORT, [instance()]);
    expect(takeHubHandoff(PORT, Date.now() + HUB_HANDOFF_MAX_AGE_MS + 1)).toEqual([]);
    expect(existsSync(handoffFile())).toBe(false);
  });

  it("reads a corrupt file as an empty registry and removes it", () => {
    mkdirSync(path.dirname(handoffFile()), { recursive: true });
    writeFileSync(handoffFile(), "{not json");
    expect(takeHubHandoff(PORT)).toEqual([]);
    expect(existsSync(handoffFile())).toBe(false);
  });

  it("a restart with nothing alive clears a leftover", () => {
    writeHubHandoff(PORT, [instance()]);
    expect(writeHubHandoff(PORT, [])).toBe(0);
    expect(existsSync(handoffFile())).toBe(false);
  });

  it("keeps only well-formed entries and strips fields the hub owns", () => {
    mkdirSync(path.dirname(handoffFile()), { recursive: true });
    writeFileSync(
      handoffFile(),
      JSON.stringify({
        writtenAt: Date.now(),
        instances: [
          { ...instance(), lastSeen: 1, unhealthySince: 2, nonce: "n", codeFingerprint: "ab" },
          { id: "no-port" },
          null,
          instance({ id: "bad-origin", origin: "tui" }),
          instance({ id: "bad-port", port: 70000 }),
        ],
      }),
    );
    const [restored, ...rest] = takeHubHandoff(PORT);
    expect(rest).toEqual([]);
    expect(restored).toEqual({
      id: "4242",
      port: 18378,
      pid: process.pid,
      startedAt: 1,
      workspace: "/Users/dev/Develop/demo",
      sessions: [{ sessionId: "s1", updatedAt: 1 }],
      origin: "serve",
      backendKind: "zcode",
      nonce: "n",
      codeFingerprint: "ab",
    });
  });
});
