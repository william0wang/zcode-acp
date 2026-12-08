/**
 * Backend-exit observability tests (Proposal 0003).
 *
 * Two layers:
 *  - BackendExitObserver / sanitizeBackendStderr are pure state machines —
 *    driven directly for every attribution case (failed kill, raced kill
 *    retraction, exit-before-poll, not-observed outcome).
 *  - The exit wiring is integration-tested against REAL spawned children
 *    (self-exit code, external termination, deliberate close), capturing
 *    `warn()` output via a process.stderr.write spy. Hermetic HOME keeps the
 *    diary (and the user-config read behind the tail opt-in) off the real
 *    ~/.zcode — see tests/setup/hermetic-home.ts.
 */

import { spawn } from "node:child_process";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BackendExitObserver, sanitizeBackendStderr } from "../src/backend/jsonrpc-child.js";
import { ZcodeBackend } from "../src/backend/client.js";
import { killTree } from "../src/platform/win32.js";

/** warn() lines captured from stderr (the "[zcode-acp] …" prefix included). */
let warnLines: string[] = [];
let stderrSpy: ReturnType<typeof vi.spyOn> | null = null;

beforeEach(() => {
  warnLines = [];
  stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
    const text = typeof chunk === "string" ? chunk : String(chunk);
    if (text.includes("[zcode-acp]")) warnLines.push(text);
    return true;
  }) as typeof process.stderr.write);
  // The user-config read behind the tail opt-in must see no file value:
  // env unset = off (hermetic HOME already keeps the config file absent).
  vi.stubEnv("ZCODE_ACP_BACKEND_STDERR_TAIL", "");
});

afterEach(() => {
  stderrSpy?.mockRestore();
  vi.unstubAllEnvs();
});

/** Resolve once the child process exited (the summary is emitted on 'exit'). */
function awaitExit(b: ZcodeBackend): Promise<void> {
  return new Promise((resolve) => {
    if (b.proc.exitCode !== null || b.proc.signalCode) {
      resolve();
      return;
    }
    b.proc.once("exit", () => resolve());
  });
}

const tick = (): Promise<void> => new Promise((r) => setImmediate(r));

describe("BackendExitObserver (pure attribution state machine)", () => {
  it("self-exit without a kill request stays unattributed", () => {
    const obs = new BackendExitObserver();
    const line = obs.summarize(7, null, "zcode");
    expect(line).toContain("zcode backend exited code=7 signal=none");
    expect(line).toContain("trigger=none-observed");
    expect(line).toContain("kill=none");
    expect(line).toContain("killOutcome=exit-observed");
    expect(line).toContain("attribution=unattributed");
  });

  it("kill issued + exit observed → intentional, with the trigger recorded", () => {
    const obs = new BackendExitObserver();
    obs.noteShutdownTrigger("stdin closed");
    obs.noteKillRequest("taskkill-tree");
    const line = obs.summarize(null, "SIGKILL", "zcode");
    expect(line).toContain("code=null signal=SIGKILL");
    expect(line).toContain("trigger=stdin closed");
    expect(line).toContain("kill=taskkill-tree");
    expect(line).toContain("attribution=intentional");
  });

  it("failed kill stays unattributed (kill=failed)", () => {
    const obs = new BackendExitObserver();
    obs.noteShutdownTrigger("backend dead");
    obs.noteKillRequest("sigterm-group");
    const retracted = obs.noteKillFailed();
    expect(retracted).toBe(false); // no summary out yet — nothing to retract
    const line = obs.summarize(1, null, "zcode");
    expect(line).toContain("kill=failed");
    expect(line).toContain("attribution=unattributed");
    expect(line).toContain("trigger=backend dead");
  });

  it("a kill failure arriving AFTER the summary asks for a retraction", () => {
    const obs = new BackendExitObserver();
    obs.noteKillRequest("taskkill-tree");
    obs.summarize(0, null, "zcode");
    // taskkill's asynchronous "not found" verdict lands late: the summary's
    // intentional claim must be retracted on the record.
    expect(obs.noteKillFailed()).toBe(true);
  });

  it("exit-before-poll logs trigger none-observed and ignores the late note", () => {
    const obs = new BackendExitObserver();
    const line = obs.summarize(0, null, "zcode");
    expect(line).toContain("trigger=none-observed");
    // The shutdown poll notes its trigger after the fact — first observation
    // (none) wins; the summary already went out.
    obs.noteShutdownTrigger("backend dead");
    expect(obs.summarize(0, null, "zcode")).toContain("trigger=none-observed");
  });

  it("noteShutdownTrigger is first-wins", () => {
    const obs = new BackendExitObserver();
    obs.noteShutdownTrigger("stdin closed");
    obs.noteShutdownTrigger("SIGTERM");
    expect(obs.summarize(0, null, "zcode")).toContain("trigger=stdin closed");
  });

  it("noteKillFailed before any summary reports nothing to retract", () => {
    const obs = new BackendExitObserver();
    expect(obs.noteKillFailed()).toBe(false);
    // The later summary reflects the failed kill, and a trigger noted before
    // the exit is still recorded (only POST-exit notes are ignored).
    obs.noteShutdownTrigger("stdin closed");
    const line = obs.summarize(3, null, "zcode");
    expect(line).toContain("trigger=stdin closed");
    expect(line).toContain("kill=failed");
    expect(line).toContain("attribution=unattributed");
  });

  it("notObservedLine fires only for an issued, unobserved kill", () => {
    const obs = new BackendExitObserver();
    expect(obs.notObservedLine("zcode")).toBeNull(); // no kill request
    obs.noteKillRequest("taskkill-tree");
    const line = obs.notObservedLine("zcode");
    expect(line).toContain("zcode backend exit not observed before deadline");
    expect(line).toContain("kill=taskkill-tree");
    obs.summarize(0, null, "zcode");
    expect(obs.notObservedLine("zcode")).toBeNull(); // exit now observed
  });

  it("a FAILED kill never produces a not-observed line", () => {
    const obs = new BackendExitObserver();
    obs.noteKillRequest("taskkill-tree");
    obs.noteKillFailed();
    expect(obs.notObservedLine("zcode")).toBeNull();
  });
});

describe("sanitizeBackendStderr", () => {
  it("keeps printable text, \\n and \\t; strips control bytes and the C1 range", () => {
    const dirty = "line one\nline\ttwo\u0007bell\x1b[31mred\u009bc1\u0085nel\rémoji👍";
    const clean = sanitizeBackendStderr(dirty);
    expect(clean).toContain("line one\nline\ttwo");
    expect(clean).toContain("red");
    expect(clean).toContain("émoji👍");
    expect(clean).not.toContain("\u0007");
    expect(clean).not.toContain("\x1b");
    expect(clean).not.toContain("\u009b");
    expect(clean).not.toContain("\u0085");
  });
});

describe("backend exit wiring (real children)", () => {
  it("self-exit: summary carries the code, unattributed, and stderr is NOT dumped", async () => {
    const b = new ZcodeBackend(
      [process.execPath, "-e", "console.error('boom-secret-marker'); process.exit(7)"],
      process.env,
    );
    await awaitExit(b);
    await tick();
    const summary = warnLines.find((l) => l.includes("zcode backend exited"));
    expect(summary).toBeTruthy();
    expect(summary).toContain("code=7 signal=none");
    expect(summary).toContain("trigger=none-observed");
    expect(summary).toContain("kill=none");
    expect(summary).toContain("attribution=unattributed");
    // Raw stderr never reaches the diary without the opt-in.
    expect(warnLines.join("\n")).not.toContain("boom-secret-marker");
    await b.close();
  });

  it("deliberate close: attribution is intentional with the caller's trigger", async () => {
    const b = new ZcodeBackend([process.execPath, "-e", "process.stdin.resume()"], process.env);
    await b.close("stdin closed");
    const summary = warnLines.find((l) => l.includes("zcode backend exited"));
    expect(summary).toBeTruthy();
    expect(summary).toContain("trigger=stdin closed");
    expect(summary).toContain("attribution=intentional");
    if (process.platform === "win32") {
      expect(summary).toContain("kill=taskkill-tree");
    } else {
      expect(summary).toContain("kill=sigterm-group");
    }
  }, 15000);

  it("externally terminated child: kill=none, unattributed — an exit code never identifies who killed it", async () => {
    const b = new ZcodeBackend([process.execPath, "-e", "process.stdin.resume()"], process.env);
    // Let the child settle, then kill it from OUTSIDE the close() path —
    // the same shape an external releaser (taskkill /T /F) produces.
    await new Promise((r) => setTimeout(r, 150));
    killTree(b.proc.pid!);
    await awaitExit(b);
    await tick();
    const summary = warnLines.find((l) => l.includes("zcode backend exited"));
    expect(summary).toBeTruthy();
    expect(summary).toContain("kill=none");
    expect(summary).toContain("attribution=unattributed");
    expect(summary).toContain("trigger=none-observed");
    await b.close();
  }, 15000);

  it("opt-in stderr tail: sanitized lines reach the diary; control bytes do not", async () => {
    vi.stubEnv("ZCODE_ACP_BACKEND_STDERR_TAIL", "1");
    const b = new ZcodeBackend(
      [
        process.execPath,
        "-e",
        "console.error('tail-marker-alpha'); console.error('ctrl\\u0007bell'); process.exit(0)",
      ],
      process.env,
    );
    await awaitExit(b);
    await b.close(); // awaits the bounded tail drain
    const joined = warnLines.join("\n");
    expect(joined).toContain("tail-marker-alpha");
    expect(joined).toContain("stderr tail");
    expect(joined).not.toContain("\u0007");
  }, 15000);

  it("stderr ring is bounded: a 300KB burst yields a capped, tail-ended dump", async () => {
    vi.stubEnv("ZCODE_ACP_BACKEND_STDERR_TAIL", "1");
    const b = new ZcodeBackend(
      [
        process.execPath,
        "-e",
        "process.stderr.write('x'.repeat(300 * 1024) + '\\nlast-marker-tail'); process.exit(0)",
      ],
      process.env,
    );
    await awaitExit(b);
    await b.close();
    const tailLine = warnLines.find((l) => l.includes("stderr tail"));
    expect(tailLine).toBeTruthy();
    // The dump carries the sanitized tail only — bounded by the line/char caps.
    const body = tailLine!.split("\n").slice(1).join("\n");
    expect(body.length).toBeLessThanOrEqual(8 * 1024 + 64);
    expect(body).toContain("last-marker-tail");
  }, 15000);
});

describe("posix kill escalation", () => {
  it("SIGTERM ignored → SIGKILL escalation stays intentional (sigkill-group)", async () => {
    if (process.platform === "win32") return; // POSIX-only path
    const b = new ZcodeBackend(
      [process.execPath, "-e", "process.on('SIGTERM', () => {}); process.stdin.resume()"],
      process.env,
    );
    await b.close("test shutdown");
    const summary = warnLines.find((l) => l.includes("zcode backend exited"));
    expect(summary).toBeTruthy();
    expect(summary).toContain("kill=sigkill-group");
    expect(summary).toContain("attribution=intentional");
    expect(summary).toContain("trigger=test shutdown");
  }, 20000);
});

describe("positive event witness (ocr round 1: coverage needs proof, not absence)", () => {
  it("marks every routed session/event and answers hasEventWitness per sid", () => {
    // An idling child keeps the reader alive; routing is driven directly
    // (same pattern as backend.test.ts).
    const b = new ZcodeBackend([process.execPath, "-e", "process.stdin.resume()"], process.env);
    const route = (params: Record<string, unknown>): void =>
      (b as unknown as { route(msg: unknown): void }).route({
        method: "session/event",
        params,
      });
    expect(b.hasEventWitness("sess_w1")).toBe(false);
    // An event with NO registered listener still marks the witness — that is
    // the point (dropped events are exactly what the witness must record).
    route({ sessionId: "sess_w1", seq: 1, type: "turn.started", payload: {} });
    expect(b.hasEventWitness("sess_w1")).toBe(true);
    expect(b.hasEventWitness("sess_other")).toBe(false);
    b.close();
  });
});

describe("killTree verdict (ocr round 1: launching taskkill is not a confirmed kill)", () => {
  it("a successful tree kill resolves verdict 0", async () => {
    if (process.platform !== "win32") return; // taskkill-only contract
    // A timer keep-alive child: stdin-based keep-alives die instantly under
    // stdio:"ignore" (nothing holds the pipe), and a dead target would turn
    // this into the raced-kill case (verdict 128) instead.
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1e9)"], {
      stdio: "ignore",
      windowsHide: true,
    });
    await new Promise((r) => setTimeout(r, 300)); // let it settle
    const failures: number[] = [];
    const verdict = await killTree(child.pid!, () => failures.push(1));
    expect(verdict).toBe(0);
    expect(failures).toHaveLength(0);
    await new Promise((r) => setTimeout(r, 200));
  }, 15000);

  it("taskkill against an already-gone pid resolves NONZERO — the raced-kill verdict", async () => {
    if (process.platform !== "win32") return;
    const failures: number[] = [];
    const verdict = await killTree(999_999_999, () => failures.push(1));
    // "The process ... not found." — exactly the verdict a raced kill
    // produces after the backend's own exit event already fired.
    expect(verdict).not.toBe(0);
    expect(failures).toHaveLength(1);
  }, 15000);
});

describe("deliberate close verdict handling (Windows)", () => {
  it("a confirmed tree kill emits NO retraction and keeps attribution intentional", async () => {
    if (process.platform !== "win32") return;
    const b = new ZcodeBackend([process.execPath, "-e", "process.stdin.resume()"], process.env);
    await b.close("stdin closed");
    const summary = warnLines.find((l) => l.includes("zcode backend exited"));
    expect(summary).toBeTruthy();
    expect(summary).toContain("attribution=intentional");
    // verdict 0 → no retraction on the record.
    expect(warnLines.some((l) => l.includes("attribution retracted"))).toBe(false);
  }, 15000);
});
