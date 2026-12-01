/**
 * Backend exit observability tests (t3code idle-teardown handoff, 2026-11-30).
 *
 * Drives REAL child processes through `ZcodeBackend` (same pattern as
 * backend.test.ts: `process.execPath -e …` idlers/exiters — no zcode binary
 * needed) and asserts the warn() lines via a stderr capture:
 *
 *   - exit log carries code/signal and the self-exit vs bridge-initiated
 *     teardown attribution;
 *   - a close() that kills a LIVE tree arms the teardown attribution; a
 *     close() on an already-dead process must not (the backend-dead →
 *     shutdown flow runs close() on a corpse);
 *   - the backend's stderr tail (previously spawned with stdio "ignore") is
 *     kept in a bounded ring and dumped at close.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ZcodeBackend } from "../src/backend/client.js";
import { BoundedTailRing } from "../src/backend/jsonrpc-child.js";

/** All warn() output (and anything else on our stderr) since the spy armed. */
let stderrLines: string[] = [];
let writeSpy: ReturnType<typeof vi.spyOn> | null = null;

beforeEach(() => {
  stderrLines = [];
  writeSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    const text = typeof chunk === "string" ? chunk : String(Buffer.from(chunk as Uint8Array));
    for (const line of text.split("\n")) {
      if (line.trim()) stderrLines.push(line);
    }
    return true;
  });
});

afterEach(() => {
  writeSpy?.mockRestore();
  writeSpy = null;
});

/** Poll until a captured stderr line matches, else fail with the log so far. */
async function waitForLine(pattern: RegExp, timeoutMs = 8000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const hit = stderrLines.find((l) => pattern.test(l));
    if (hit) return hit;
    if (Date.now() > deadline) {
      throw new Error(
        `no stderr line matching ${pattern} within ${timeoutMs}ms; captured:\n` +
          stderrLines.join("\n"),
      );
    }
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe("backend exit log", () => {
  it("logs code/signal with the SELF-EXIT attribution when the backend dies on its own", async () => {
    const backend = new ZcodeBackend([process.execPath, "-e", "process.exit(7)"], process.env);
    const line = await waitForLine(/backend: zcode exited code=7 signal=null/);
    expect(line).toContain("self-exit (no bridge-initiated close in flight)");
    // A close() that finds the process already gone must NOT retro-arm the
    // teardown attribution (the backend-dead → shutdown path does exactly
    // this): still exactly one exit line, and no teardown verdict anywhere.
    await backend.close();
    expect(stderrLines.filter((l) => /exited code=7/.test(l))).toHaveLength(1);
    expect(stderrLines.some((l) => l.includes("bridge-initiated teardown"))).toBe(false);
  });

  it("logs the BRIDGE-INITIATED TEARDOWN attribution when close() kills a live backend", async () => {
    const backend = new ZcodeBackend(
      [process.execPath, "-e", "process.stdin.resume()"],
      process.env,
    );
    await backend.close(); // resolves once the exit event has fired
    const line = await waitForLine(/backend: zcode exited /);
    expect(line).toContain("bridge-initiated teardown (backend killed by close())");
  });

  it("keeps the backend's stderr tail and dumps it at close", async () => {
    const backend = new ZcodeBackend(
      [
        process.execPath,
        "-e",
        "console.error('boom-alpha'); console.error('boom-beta'); process.exit(3)",
      ],
      process.env,
    );
    await waitForLine(/exited code=3/);
    // The dump rides 'close' (stdio fully drained) — wait for the last line.
    await waitForLine(/backend: stderr\| boom-beta/);
    expect(stderrLines.some((l) => l.includes("backend: stderr| boom-alpha"))).toBe(true);
    await backend.close();
    // Still exactly one dump — close() on the dead process does not re-dump.
    expect(stderrLines.filter((l) => l.includes("boom-alpha"))).toHaveLength(1);
  });

  it("does NOT dump stderr on a bridge-initiated teardown (deliberate kill, not a crash)", async () => {
    const backend = new ZcodeBackend(
      [
        process.execPath,
        "-e",
        "console.error('teardown-chatter'); setInterval(() => console.error('tick'), 50)",
      ],
      process.env,
    );
    await new Promise((r) => setTimeout(r, 150)); // let some chatter land in the ring
    await backend.close(); // resolves after the exit event
    await new Promise((r) => setTimeout(r, 150)); // a dump would have fired by now
    expect(stderrLines.some((l) => l.includes("backend: stderr|"))).toBe(false);
    // The exit line itself still carries the teardown attribution.
    expect(stderrLines.some((l) => l.includes("bridge-initiated teardown"))).toBe(true);
  });

  it("truncates one dumped line to the 512-char cap (a CR-progress line must not ride whole)", async () => {
    const longLine = "p".repeat(5000);
    const backend = new ZcodeBackend(
      [process.execPath, "-e", `console.error(${JSON.stringify(longLine)}); process.exit(4)`],
      process.env,
    );
    await waitForLine(/exited code=4/);
    const dumpLine = await waitForLine(/backend: stderr\| /);
    expect(dumpLine.length).toBeLessThan(600); // 512 chars + prefix + ellipsis
    expect(dumpLine.endsWith("…")).toBe(true);
    await backend.close();
  });

  it("splits bare-CR progress spinners into separate lines", async () => {
    const backend = new ZcodeBackend(
      [process.execPath, "-e", "console.error('start\\rstep-1\\rstep-2\\rdone'); process.exit(5)"],
      process.env,
    );
    await waitForLine(/exited code=5/);
    await waitForLine(/backend: stderr\| done/);
    expect(stderrLines.some((l) => l.includes("backend: stderr| step-2"))).toBe(true);
    expect(stderrLines.some((l) => l.includes("backend: stderr| start"))).toBe(true);
    await backend.close();
  });

  it("redacts credential-looking assignments in the dump", async () => {
    const backend = new ZcodeBackend(
      [
        process.execPath,
        "-e",
        "console.error('config load: apiKey=sk-live-abc123 tenant=acme'); process.exit(6)",
      ],
      process.env,
    );
    await waitForLine(/exited code=6/);
    const dumpLine = await waitForLine(/backend: stderr\| config load/);
    expect(dumpLine).toContain("apiKey: <redacted>");
    expect(dumpLine).not.toContain("sk-live-abc123");
    // Non-credential content passes through untouched.
    expect(dumpLine).toContain("tenant=acme");
    await backend.close();
  });

  it("an idle backend with silent stderr exits without stderr lines", async () => {
    const backend = new ZcodeBackend(
      [process.execPath, "-e", "setTimeout(() => process.exit(0), 150)"],
      process.env,
    );
    await waitForLine(/exited code=0/);
    await new Promise((r) => setTimeout(r, 100)); // let the close dump fire (no-op)
    expect(stderrLines.some((l) => l.includes("backend: stderr|"))).toBe(false);
    await backend.close();
  });
});

describe("BoundedTailRing", () => {
  it("keeps the newest bytes within the cap", () => {
    const ring = new BoundedTailRing(10);
    ring.push(Buffer.from("abcdefghij"));
    ring.push(Buffer.from("klmnopqrst"));
    expect(ring.byteLength).toBe(10);
    expect(ring.tailLines(100, 10_000)).toEqual(["klmnopqrst"]);
  });

  it("tailLines caps line count and total bytes, dropping from the head", () => {
    const ring = new BoundedTailRing(1000);
    for (let i = 1; i <= 50; i++) ring.push(Buffer.from(`line-${i}\n`));
    const lines = ring.tailLines(10, 10_000);
    expect(lines).toHaveLength(10);
    expect(lines[0]).toBe("line-41");
    expect(lines[9]).toBe("line-50");
    // Byte cap: whole newest lines are kept, older ones dropped.
    expect(ring.tailLines(50, 20)).toEqual(["line-49", "line-50"]);
  });

  it("drops trailing blank lines and accepts a chunk larger than the cap", () => {
    const ring = new BoundedTailRing(4);
    ring.push(Buffer.from("hello world this is way over the cap\n"));
    expect(ring.byteLength).toBeGreaterThan(4);
    expect(ring.tailLines(10, 10_000)).toEqual(["hello world this is way over the cap"]);
    ring.push(Buffer.from("tail\n\n\n"));
    expect(ring.tailLines(10, 10_000)).toEqual(["tail"]);
  });

  it("answers empty before anything was pushed", () => {
    const ring = new BoundedTailRing(1024);
    expect(ring.tailLines(10, 10_000)).toEqual([]);
    expect(ring.byteLength).toBe(0);
  });
});
