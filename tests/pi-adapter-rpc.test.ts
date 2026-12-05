/**
 * Unit tests for PiRpcProcess: strict LF framing (a raw U+2028 inside a JSON
 * string must NOT split the record — the Node readline trap), response
 * correlation by id, unsolicited responses, pi error responses, child exit
 * handling (pending requests rejected, post-death writes logged not thrown),
 * the bounded stderr tail, and the orderly close() escalation.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";

import { afterEach, describe, expect, it, vi } from "vitest";

import { PiRpcProcess } from "../src/engines/pi/rpc.js";

function tempCwd(): string {
  return mkdtempSync(path.join(tmpdir(), "pi-rpc-test-"));
}

/** An inline pi: echoes every command, fails `fail` with pi's error text, exits on stdin EOF. */
const ECHO_SERVER = `
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let idx = buffer.indexOf("\\n");
  while (idx >= 0) {
    const line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    if (line.trim()) {
      const command = JSON.parse(line);
      const response = command.type === "fail"
        ? { id: command.id, type: "response", command: command.type, success: false, error: "kaboom: quota exhausted" }
        : { id: command.id, type: "response", command: command.type, success: true, data: { echo: command.type } };
      process.stdout.write(JSON.stringify(response) + "\\n");
    }
    idx = buffer.indexOf("\\n");
  }
});
process.stdin.on("end", () => process.exit(0));
process.stdin.resume();
`;

/**
 * Emits two records where the FIRST carries a raw U+2028 INSIDE its JSON
 * string (built with fromCharCode so JSON.stringify cannot escape it back
 * into an ASCII sequence). Node readline splits on U+2028; strict LF
 * framing must keep it one record.
 */
const U2028_SERVER = `
const raw = String.fromCharCode(0x2028);
process.stdout.write('{"type":"event_one","note":"a' + raw + 'b"}\\n');
process.stdout.write('{"type":"event_two"}\\n');
process.stdin.resume();
`;

/** Emits an unsolicited response, then answers get_state normally. */
const NOISY_SERVER = `
process.stdout.write(JSON.stringify({ type: "response", id: "bogus", command: "x", success: true }) + "\\n");
${ECHO_SERVER}
`;

describe("PiRpcProcess", () => {
  const dirs: string[] = [];
  const children: PiRpcProcess[] = [];

  afterEach(async () => {
    for (const child of children.splice(0)) {
      await child.close().catch(() => undefined);
    }
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function launch(script: string): PiRpcProcess {
    const dir = tempCwd();
    dirs.push(dir);
    const child = PiRpcProcess.launch({
      spec: { command: process.execPath, args: ["-e", script], env: { ...process.env } },
      cwd: dir,
      onEvent: () => undefined,
      onExtensionUiRequest: () => undefined,
      onExit: () => undefined,
    });
    children.push(child);
    return child;
  }

  it("correlates responses by id and resolves with the response data", async () => {
    const child = launch(ECHO_SERVER);
    const first = await child.request({ type: "get_state" }, 10_000);
    const second = await child.request({ type: "get_available_models" }, 10_000);
    expect(first).toMatchObject({ echo: "get_state" });
    expect(second).toMatchObject({ echo: "get_available_models" });
  }, 30_000);

  it("rejects with pi's error text when the command answers success:false", async () => {
    const child = launch(ECHO_SERVER);
    await expect(child.request({ type: "fail" }, 10_000)).rejects.toThrow(
      "kaboom: quota exhausted",
    );
    // The transport stays usable after a failed command.
    await expect(child.request({ type: "get_state" }, 10_000)).resolves.toMatchObject({
      echo: "get_state",
    });
  }, 30_000);

  it("splits records ONLY on LF: a raw U+2028 inside a string stays in its record", async () => {
    const dir = tempCwd();
    dirs.push(dir);
    const events: Array<Record<string, unknown>> = [];
    const child = PiRpcProcess.launch({
      spec: { command: process.execPath, args: ["-e", U2028_SERVER], env: { ...process.env } },
      cwd: dir,
      onEvent: (event) => events.push(event),
      onExtensionUiRequest: () => undefined,
      onExit: () => undefined,
    });
    children.push(child);
    await vi.waitFor(() => expect(events).toHaveLength(2), { timeout: 10_000 });
    // readline would have split the first record at U+2028 into three
    // (two unparseable, dropped): exactly two events proves the framing.
    expect(events[0]).toMatchObject({ type: "event_one", note: "a\u2028b" });
    expect(events[1]).toMatchObject({ type: "event_two" });
  }, 30_000);

  it("logs an unsolicited response and keeps routing real ones", async () => {
    const previous = process.env["ZCODE_ACP_DEBUG"];
    process.env["ZCODE_ACP_DEBUG"] = "1"; // the drop is a log(), gated on debug
    const logged = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      const child = launch(NOISY_SERVER);
      const response = await child.request({ type: "get_state" }, 10_000);
      expect(response).toMatchObject({ echo: "get_state" });
      expect(logged).toHaveBeenCalledWith(
        expect.stringContaining("response without a pending request"),
      );
    } finally {
      logged.mockRestore();
      if (previous === undefined) delete process.env["ZCODE_ACP_DEBUG"];
      else process.env["ZCODE_ACP_DEBUG"] = previous;
    }
  }, 30_000);

  it("rejects pending requests when the child exits mid-request", async () => {
    const child = launch(`setTimeout(() => process.exit(3), 50);`);
    const pending = child.request({ type: "get_state" }, 60_000).then(
      () => "resolved",
      (err: Error) => `rejected: ${err.message}`,
    );
    await vi.waitFor(() => expect(child.alive).toBe(false), { timeout: 10_000 });
    expect(await pending).toMatch(/^rejected: pi exited/);
  }, 30_000);

  it("turns writes after the child's death into logged no-ops", async () => {
    const logged = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      const child = launch(`process.exit(0);`);
      await vi.waitFor(() => expect(child.alive).toBe(false), { timeout: 10_000 });
      child.write({ type: "extension_ui_response", id: "x", confirmed: true });
      await expect(child.request({ type: "get_state" }, 5_000)).rejects.toThrow(
        /pi is not running/,
      );
      expect(logged).toHaveBeenCalledWith(expect.stringContaining("write dropped"));
    } finally {
      logged.mockRestore();
    }
  }, 30_000);

  it("exposes a bounded stderr tail for error messages", async () => {
    const child = launch(`process.stderr.write("boom-line\\n"); process.exit(1);`);
    await vi.waitFor(() => expect(child.alive).toBe(false), { timeout: 10_000 });
    expect(child.stderrTail()).toContain("boom-line");
  }, 30_000);

  it("close() terminates the child and is safe to call twice", async () => {
    const child = launch(ECHO_SERVER);
    expect(child.alive).toBe(true);
    await child.close();
    expect(child.alive).toBe(false);
    await child.close(); // idempotent
    expect(child.alive).toBe(false);
  }, 30_000);
});
