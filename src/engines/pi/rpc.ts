/**
 * PiRpcProcess — one pi child speaking pi's RPC protocol (JSONL over stdio).
 *
 * Transport discipline per pi 1.8.0 docs/rpc.md:
 *   - STRICT LF framing: records split ONLY on LF (Node `readline` also splits
 *     on U+2028/U+2029, valid inside JSON strings — do not use it here).
 *   - Correlate responses by the string `id` we generated, never by order;
 *     a response with no `id` (malformed input) or an unknown id is logged.
 *   - Read stdout continuously (pi honors backpressure but stalls when the
 *     pipe fills) and honor stdin backpressure on writes.
 *   - Close stdin for an orderly shutdown, then escalate SIGTERM → SIGKILL on
 *     the whole process group.
 * stdout is the protocol stream; pi's diagnostics go to stderr, where a
 * bounded tail is kept for error messages.
 */

import { spawn, type ChildProcess } from "node:child_process";
import process from "node:process";

import { BoundedTailRing } from "../../backend/jsonrpc-child.js";
import { log, warn } from "../../utils.js";

/** How long closing stdin may take before SIGTERM (pi waits for pending work). */
const CLOSE_STDIN_GRACE_MS = 5_000;
/** How long SIGTERM may take before SIGKILL. */
const CLOSE_TERM_GRACE_MS = 3_000;
/** Ring cap for the child's stderr (~64KB: an error tail always fits). */
const STDERR_RING_CAP_BYTES = 64 * 1024;

/** Everything pi writes to stdout is one loose record keyed by `type`. */
export type PiRecord = Record<string, unknown>;

/** How to spawn the pi binary; injectable so tests run a fake pi. */
export interface PiLaunchSpec {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}

export interface PiRpcProcessOptions {
  spec: PiLaunchSpec;
  /** Working directory of the child (= the ACP session's cwd). */
  cwd: string;
  /** Session events (everything that is not a response or an extension ask). */
  onEvent: (event: PiRecord) => void;
  /** `extension_ui_request` records (extension dialogs over RPC). */
  onExtensionUiRequest: (request: PiRecord) => void;
  /** Fired exactly once when the child dies (or failed to spawn). */
  onExit: (reason: string) => void;
}

interface PendingRequest {
  resolve: (response: PiRecord) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class PiRpcProcess {
  readonly cwd: string;
  private readonly proc: ChildProcess;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly stderrRing = new BoundedTailRing(STDERR_RING_CAP_BYTES);
  private readonly onEvent: (event: PiRecord) => void;
  private readonly onExtensionUiRequest: (request: PiRecord) => void;
  private readonly onExit: (reason: string) => void;
  private buffer: Buffer = Buffer.alloc(0);
  private counter = 0;
  private exitReason: string | null = null;
  private exitFired = false;
  private closing = false;

  private constructor(opts: PiRpcProcessOptions) {
    this.cwd = opts.cwd;
    this.onEvent = opts.onEvent;
    this.onExtensionUiRequest = opts.onExtensionUiRequest;
    this.onExit = opts.onExit;
    this.proc = spawn(opts.spec.command, opts.spec.args, {
      cwd: opts.cwd,
      env: opts.spec.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: true, // own process group → kill(-pid) reaps the whole tree
      windowsHide: process.platform === "win32",
    });
    this.proc.on("error", (err) => {
      // Spawn failures (ENOENT) arrive here asynchronously.
      this.markExited(`spawn failed: ${err.message}`);
    });
    // EPIPE on a dead child's stdin is routine fallout of an exit: log it,
    // never crash. The exit itself is reported by the 'close' handler.
    this.proc.stdin?.on("error", (err) => {
      warn(`pi rpc: stdin write failed (pid ${this.proc.pid ?? "?"}): ${err.message}`);
    });
    this.proc.stderr?.on("data", (chunk: Buffer) => this.stderrRing.push(chunk));
    this.proc.on("close", (code, signal) => {
      const reason = signal
        ? `killed by ${signal}`
        : code === null
          ? "exited"
          : `exit code ${code}`;
      this.markExited(reason);
    });
    this.startReader();
    log(`pi rpc: started (pid=${this.proc.pid ?? "?"}) cwd=${opts.cwd}`);
  }

  static launch(opts: PiRpcProcessOptions): PiRpcProcess {
    return new PiRpcProcess(opts);
  }

  /** True while the child has not exited yet. */
  get alive(): boolean {
    return this.exitReason === null;
  }

  /**
   * Send one command and await its response. Resolves with the response's
   * `data` (or the whole response when there is none) and rejects with an
   * Error carrying pi's error text. Times out after `timeoutMs`.
   */
  async request(command: PiRecord, timeoutMs: number): Promise<PiRecord> {
    const id = `pi-${++this.counter}`;
    const tagged = { id, ...command };
    if (!this.alive) {
      throw new Error(`pi is not running (${this.exitReason ?? "unknown"})`);
    }
    const response = await new Promise<PiRecord>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          reject(new Error(`pi did not answer ${String(command["type"])} within ${timeoutMs}ms`));
        }
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      void this.writeLine(tagged);
    });
    if (response["success"] === false) {
      throw new Error(String(response["error"] ?? "pi command failed"));
    }
    const data = response["data"];
    return (data ?? response) as PiRecord;
  }

  /**
   * One-way write (e.g. `extension_ui_response`). A write after the child's
   * death is a logged no-op — never an EPIPE crash.
   */
  write(record: PiRecord): void {
    void this.writeLine(record).catch(() => undefined);
  }

  /** The last ~64KB of the child's stderr, for error messages. */
  stderrTail(): string {
    const lines = this.stderrRing.tailLines(10, 4 * 1024);
    return lines.join(" | ").trim();
  }

  /**
   * Orderly shutdown: close stdin (pi disposes its runtime and waits for
   * pending work), then SIGTERM the group, then SIGKILL. Safe to call twice.
   */
  async close(): Promise<void> {
    if (this.closing) return this.exited();
    this.closing = true;
    const proc = this.proc;
    if (!proc.pid || proc.exitCode !== null || proc.signalCode) return this.exited();
    try {
      proc.stdin?.end();
    } catch {
      // already gone
    }
    const exited = await this.waitForExit(CLOSE_STDIN_GRACE_MS);
    if (exited) return this.exited();
    try {
      process.kill(-proc.pid, "SIGTERM");
    } catch {
      return this.exited(); // group already gone
    }
    if (await this.waitForExit(CLOSE_TERM_GRACE_MS)) return this.exited();
    try {
      if (proc.pid && proc.exitCode === null && !proc.signalCode) {
        process.kill(-proc.pid, "SIGKILL");
      }
    } catch {
      // already gone
    }
    return this.exited();
  }

  // ---------- internals ----------

  private exited(): Promise<void> {
    const proc = this.proc;
    if (proc.exitCode !== null || proc.signalCode) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        proc.removeListener("close", done);
        resolve();
      };
      proc.once("close", done);
    });
  }

  private waitForExit(ms: number): Promise<boolean> {
    const proc = this.proc;
    if (proc.exitCode !== null || proc.signalCode) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        proc.removeListener("close", done);
        resolve(false);
      }, ms);
      const done = () => {
        clearTimeout(timer);
        resolve(true);
      };
      proc.once("close", done);
    });
  }

  private startReader(): void {
    const stdout = this.proc.stdout;
    if (!stdout) {
      this.markExited("no stdout");
      return;
    }
    stdout.on("data", (chunk: Buffer) => this.feed(chunk));
    stdout.on("close", () => {
      // A trailing line without LF still carries a record.
      if (this.buffer.length > 0) this.handleLine(this.buffer);
      this.buffer = Buffer.alloc(0);
    });
  }

  /** Strict LF split: buffer bytes, cut only at 0x0A, strip one trailing CR. */
  private feed(chunk: Buffer): void {
    let start = 0;
    let idx = chunk.indexOf(0x0a);
    while (idx >= 0) {
      const line = Buffer.concat([this.buffer, chunk.subarray(start, idx)]);
      this.buffer = Buffer.alloc(0);
      this.handleLine(line);
      start = idx + 1;
      idx = chunk.indexOf(0x0a, start);
    }
    if (start < chunk.length) {
      this.buffer = Buffer.concat([this.buffer, chunk.subarray(start)]);
    }
  }

  private handleLine(line: Buffer): void {
    if (line.length > 0 && line[line.length - 1] === 0x0d) {
      line = line.subarray(0, line.length - 1);
    }
    if (line.length === 0) return;
    let record: PiRecord;
    try {
      record = JSON.parse(line.toString("utf8")) as PiRecord;
    } catch {
      warn(`pi rpc: unparseable stdout line dropped: ${line.toString("utf8").slice(0, 200)}`);
      return;
    }
    this.route(record);
  }

  private route(record: PiRecord): void {
    if (record["type"] === "response") {
      const id = record["id"];
      const pending = typeof id === "string" ? this.pending.get(id) : undefined;
      if (!pending) {
        log(`pi rpc: response without a pending request dropped (id=${String(id)})`);
        return;
      }
      clearTimeout(pending.timer);
      this.pending.delete(id as string);
      pending.resolve(record);
      return;
    }
    if (record["type"] === "extension_ui_request") {
      try {
        this.onExtensionUiRequest(record);
      } catch (e) {
        warn(`pi rpc: extension UI handler failed: ${e instanceof Error ? e.message : String(e)}`);
      }
      return;
    }
    try {
      this.onEvent(record);
    } catch (e) {
      warn(`pi rpc: event handler failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** Write one record + LF, honoring stdin backpressure. */
  private async writeLine(record: PiRecord): Promise<void> {
    const stdin = this.proc.stdin;
    if (!stdin || !this.alive) {
      warn(`pi rpc: write dropped (child not running): ${String(record["type"] ?? "?")}`);
      return;
    }
    const payload = JSON.stringify(record) + "\n";
    if (!stdin.write(payload)) {
      await new Promise<void>((resolve) => {
        const onDrain = () => {
          stdin.removeListener("error", onError);
          resolve();
        };
        const onError = () => {
          stdin.removeListener("drain", onDrain);
          resolve();
        };
        stdin.once("drain", onDrain);
        stdin.once("error", onError);
      });
    }
  }

  private markExited(reason: string): void {
    if (this.exitFired) return;
    this.exitFired = true;
    this.exitReason = reason;
    for (const [, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(new Error(`pi exited (${reason})`));
    }
    this.pending.clear();
    warn(`pi rpc: child exited (${reason})`);
    try {
      this.onExit(reason);
    } catch (e) {
      warn(`pi rpc: onExit handler failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}
