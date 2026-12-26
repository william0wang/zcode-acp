/**
 * JsonRpcChild — shared stdio JSON-RPC subprocess transport for backends
 * (ADR-0023).
 *
 * Every backend adapter reuses one read-loop multiplexer, watchdog, and
 * process-group lifecycle:
 *   - responses (id, no method) → resolve the matching pending request
 *   - id + method               → our response (id registered) or a
 *                                 server→client request (hook first, then queue)
 *   - method + no id            → notification (backend-specific hook)
 *
 * Wire dialects differ per backend: zcode sends BARE frames (no `jsonrpc`
 * field — the backend's strict validator rejects it) while a standard
 * JSON-RPC 2.0 backend sends versioned frames. Subclasses override
 * {@link decorateOutbound} for the write dialect and
 * {@link handleNotification} / {@link handleServerRequest} for inbound
 * routing.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { isWindows, killTree } from "../platform/win32.js";
import process from "node:process";

import { inlineScriptLaunch } from "../runtime.js";
import { log, warn } from "../utils.js";
import type {
  BackendAdapter,
  BackendCapabilities,
  EventListener,
  ServerRequest,
} from "./adapter.js";
import { readNdjsonLines } from "./ndjson-lines.js";
import type { ZcodeEvent, ZcodeInbound, ZcodeResponse } from "./types.js";

/** Pending request resolver. Stored under the request id. */
interface PendingRequest {
  resolve: (resp: ZcodeResponse) => void;
  timer?: ReturnType<typeof setTimeout>;
  method: string;
  onSuccess?: () => void;
}

/** Ring cap for the backend's stderr (~256KB — a crash tail always fits). */
const STDERR_RING_CAP_BYTES = 256 * 1024;
/** Lines in one exit dump (a stderr flood must not flood the diary). */
const STDERR_DUMP_MAX_LINES = 40;
/** Total bytes in one exit dump. */
const STDERR_DUMP_MAX_BYTES = 8 * 1024;
/** Char cap for ONE dumped line (a CR-progress line must not ride whole). */
const STDERR_DUMP_LINE_MAX_CHARS = 512;
/** Unparseable stdout lines named in the diary per process; the rest are counted. */
const UNPARSEABLE_LINE_LOG_MAX = 5;
/**
 * Chars of a dropped line's head kept for the diary — an id and a cause fit,
 * a frame's body does not.
 */
const UNPARSEABLE_LINE_LOG_CHARS = 200;

/**
 * Best-effort scrub of credential-looking assignments before a stderr line
 * is persisted (the dump lands in the diary — and, for serve bridges, in the
 * hub's copy). Only assignment/`key: value` SHAPES are redacted; stack frames
 * and prose pass through untouched.
 */
const STDERR_SECRET_PATTERN =
  /(api[_-]?key|token|secret|authorization|password|passwd|credential)s?\s*[:=]\s*\S+/gi;

/**
 * The same credential shapes inside a JSON frame (`"api_key":"…"`): the quotes
 * around the member name defeat the bare assignment pattern above.
 */
const FRAME_SECRET_PATTERN =
  /((?:api[_-]?key|token|secret|authorization|password|passwd|credential)s?"\s*:\s*")[^"]*"/gi;

/**
 * How long a failed spawn's `error` event gets to name the death before
 * request()'s fast-fail records the bare pipe symptom (see request).
 */
const SPAWN_ERROR_GRACE_MS = 1_000;

/**
 * Resolve when `proc` emits `error`, or once `ms` passes — whichever comes
 * first. The listener is one-shot; a runtime that never emits leaves it on
 * the (dead) process object.
 */
function errorWithin(proc: ChildProcess, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    proc.once("error", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/**
 * Bounded FIFO byte ring that keeps the LAST `capBytes` of a stream. Feeds the
 * backend's stderr observability: stderr used to be spawned with `"ignore"`,
 * so a backend crash left nothing on record beyond the exit code. The ring is
 * drained continuously (flowing 'data' mode) so the pipe never fills and
 * blocks the child, and the cap bounds memory.
 */
export class BoundedTailRing {
  private chunks: Buffer[] = [];
  private bytes = 0;

  constructor(readonly capBytes: number) {}

  push(chunk: Buffer): void {
    if (chunk.length === 0) return;
    this.chunks.push(chunk);
    this.bytes += chunk.length;
    // Evict whole oldest chunks; a single chunk larger than the cap IS the
    // buffer (splitting it would be pure overhead).
    while (this.bytes > this.capBytes && this.chunks.length > 1) {
      this.bytes -= this.chunks[0]!.length;
      this.chunks.shift();
    }
  }

  /**
   * The last `maxLines` lines (newest last), within a total of `maxBytes`
   * (overflow drops from the head). Trailing blank lines are dropped. Lines
   * split on CR as well as LF - a bare-CR progress spinner must not ride
   * into the dump as one whole (up to the ring cap) line.
   */
  tailLines(maxLines: number, maxBytes: number): string[] {
    if (this.chunks.length === 0) return [];
    const text = Buffer.concat(this.chunks).toString("utf8");
    let lines = text.split(/\r\n|\r|\n/);
    while (lines.length > 0 && lines[lines.length - 1]!.trim() === "") lines.pop();
    if (lines.length > maxLines) lines = lines.slice(-maxLines);
    while (lines.length > 1 && Buffer.byteLength(lines.join("\n"), "utf8") > maxBytes) {
      lines.shift();
    }
    return lines;
  }

  get byteLength(): number {
    return this.bytes;
  }
}

export interface JsonRpcChildOptions {
  argv: string[];
  env: NodeJS.ProcessEnv;
  /** Prevent preloads from running in a probe's watchdog. */
  sanitizeWatchdog?: boolean;
  /** Backend name used in error strings (e.g. "zcode" → "zcode backend pipe broken"). */
  name: string;
  /** Human-readable label for the start log line. */
  logLabel: string;
  /** CLI display name for the ENOENT hint. */
  cliLabel: string;
  /** Env var users can set to point at the CLI binary (for the ENOENT hint). */
  binEnvVar: string;
}

export abstract class JsonRpcChild implements BackendAdapter {
  /** Feature flags of the concrete backend — each subclass binds its kind's table. */
  abstract readonly capabilities: BackendCapabilities;
  readonly proc: ChildProcess;
  protected readonly name: string;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly serverRequests: ServerRequest[] = [];
  // Per-session listener SET so a long-lived session listener (e.g. background
  // task monitor) can coexist with a per-turn EventStreamListener. Each event
  // is delivered to every registered listener for the session.
  private readonly listeners = new Map<string, Set<EventListener>>();
  private readerDead = false;
  private writerError: string | undefined;
  /** The first reason the reader died (spawn failure, closed pipe…). */
  private deadReason: string | null = null;
  /** Why the reader died, for a subclass that reports it to its own callers. */
  protected get deathReason(): string | null {
    return this.deadReason;
  }
  /** Dropped unparseable stdout lines so far; bounds how many get logged. */
  private unparseableLines = 0;
  onReaderDead?: () => void;
  /**
   * Whether a frame carrying BOTH `id` and `method` may be the response to
   * our pending request `id`. The zcode dialect can echo the method, so it
   * stays on there. A strict JSON-RPC peer never puts `method` on a response,
   * and its own server→client request ids may collide with ours — reading
   * such a frame as our answer would resolve our request with garbage and
   * lose the peer's request. The relay upstream turns this off. (A frame
   * carrying `result` or `error` is a response on every dialect: a request
   * never carries either.)
   */
  protected readonly responseMayCarryMethod: boolean = true;
  /**
   * True from the moment close() starts killing a LIVE tree — the exit log's
   * "bridge-initiated teardown" attribution. A close() that finds the process
   * already gone must NOT claim it: the exit event fired earlier as a
   * self-exit, and that is the verdict the log should carry (the backend-dead
   * → shutdown flow runs close() on a corpse and must stay a self-exit in the
   * record — the tree died outside any bridge-initiated close).
   */
  private teardownPending = false;
  /** Last ~256KB of the backend's stderr, for the exit dump (see class doc). */
  private readonly stderrRing = new BoundedTailRing(STDERR_RING_CAP_BYTES);
  /** Monotonic id for fire-and-forget sends (send()). Uses a high range to
   *  avoid collisions with the server's request ids (low range). */
  private sendIdCounter = 1_000_000_000;
  /** Watchdog process that kills the backend group if this bridge dies (SIGKILL). */
  private watchdog: ChildProcess | null = null;

  protected constructor(opts: JsonRpcChildOptions) {
    this.name = opts.name;
    this.proc = spawn(opts.argv[0]!, opts.argv.slice(1), {
      // stderr is a PIPE, not "ignore": the tail is kept in stderrRing and
      // dumped into the diary on exit. All of it stays on OUR stderr (via
      // warn()) — never stdout, which is the ACP JSON-RPC stream.
      stdio: ["pipe", "pipe", "pipe"],
      env: opts.env,
      // POSIX: own process group → kill(-pid) reaps the whole tree. Windows has no
      // process groups (close() and the watchdog use taskkill /T), and detached
      // there means "no console" — every console child the backend starts would
      // then pop a new visible console window. Inherit our (hidden) console instead.
      detached: process.platform !== "win32",
      windowsHide: process.platform === "win32", // headless GUI-bridge child: suppress the console flash
    });
    // Spawn failures (ENOENT when the CLI can't be resolved) arrive here
    // asynchronously — without a listener the bridge dies on an unhandled
    // 'error' event. Mark the backend dead so requests fail with a JSON-RPC
    // error instead of crashing the whole process.
    this.proc.on("error", (err) => {
      const hint =
        (err as NodeJS.ErrnoException).code === "ENOENT"
          ? `${this.proc.spawnfile} not found — install the ${opts.cliLabel}, put it on PATH, or set ${opts.binEnvVar}`
          : err.message;
      this.markReaderDead(`spawn failed: ${hint}`);
    });
    // Node stream write errors (EPIPE on a closed stdin) are emitted as async
    // 'error' events, NOT thrown synchronously — without a listener the process
    // crashes with an unhandled 'error' event. Catch them here and mark the
    // reader dead so the rest of the bridge stops talking to a gone backend.
    this.proc.stdin?.on("error", (err) => this.markWriterDead(`stdin error: ${err.message}`));
    // Backend stderr: drain continuously into the bounded ring (never block
    // the child on a full pipe) and dump the tail once at exit.
    this.proc.stderr?.on("data", (chunk: Buffer) => {
      this.stderrRing.push(chunk);
    });
    // Exit observability: code/signal + deliberate-teardown vs self-exit
    // attribution. Without this the only trace of a dead backend was the
    // later "reader exited (stdout closed)" — indistinguishable from a crash.
    this.proc.on("exit", (code, signal) => this.onBackendExit(code, signal));
    // The stderr dump rides 'close', not 'exit': exit can fire while stdio
    // still has buffered output, close is emitted only once every stream is
    // drained — the tail would otherwise lose its final lines. It is gated to
    // a SELF-exit below: a bridge-initiated teardown is deliberate, dumps
    // nothing new (the child was killed, not crashed), and racing this
    // process's own exit(0) silently loses the dump.
    this.proc.on("close", () => this.dumpStderrTail());
    this.startReader();
    this.startWatchdog(opts.sanitizeWatchdog === true);
    log(`backend: started ${opts.logLabel} (pid=${this.proc.pid})`);
  }

  /** The exit log: code/signal + the deliberate-teardown vs self-exit verdict. */
  private onBackendExit(code: number | null, signal: string | null): void {
    const attribution = this.teardownPending
      ? "bridge-initiated teardown (backend killed by close())"
      : "self-exit (no bridge-initiated close in flight)";
    warn(
      `backend: ${this.name} exited code=${code ?? "null"} signal=${signal ?? "null"} ` +
        `(${attribution})`,
    );
  }

  /**
   * Dump the stderr ring's tail (bounded, scrubbed) — 'close' handler, see
   * above. SELF-EXITS ONLY: a bridge-initiated teardown is deliberate (the
   * child was killed by close(), not crashed), so its dump would be pure
   * shutdown noise racing this process's own `process.exit(0)` — the race
   * silently lost the dump on a fraction of teardown runs. A self-exit is
   * the diagnostic case and has no exit(0) racing it (the bridge-dead poller
   * gives the 'close' event a 2s window).
   */
  private dumpStderrTail(): void {
    if (this.teardownPending) return;
    for (const raw of this.stderrRing.tailLines(STDERR_DUMP_MAX_LINES, STDERR_DUMP_MAX_BYTES)) {
      const line =
        raw.length > STDERR_DUMP_LINE_MAX_CHARS
          ? `${raw.slice(0, STDERR_DUMP_LINE_MAX_CHARS)}…`
          : raw;
      warn(`backend: stderr| ${line.replace(STDERR_SECRET_PATTERN, "$1: <redacted>")}`);
    }
  }

  /**
   * Spawn a tiny detached watchdog that kills the backend process group if this
   * bridge process disappears.
   *
   * The detached/kill(-pid) cleanup in `close()` only runs when the bridge
   * exits cleanly enough for the signal handlers to fire (SIGTERM/SIGINT/etc).
   * If the bridge is SIGKILLed (Zed force-kill on reconnect, crash, OOM), the
   * handler never runs and the backend subprocess group is orphaned. The
   * watchdog closes that gap: it polls the bridge pid every 2s and, once the
   * bridge is gone, sends SIGKILL to the backend process group, then exits.
   *
   * The watchdog is its own process-group leader (detached) and `unref`'d, so
   * it never holds the event loop open and is not part of the backend group it
   * kills. It self-terminates as soon as the backend process exits, so a
   * normal shutdown leaves no lingering watchdog.
   */
  private startWatchdog(sanitize: boolean): void {
    const bridgePid = process.pid;
    const backendPid = this.proc.pid;
    if (!bridgePid || !backendPid) return;
    // Inline script: poll bridge liveness, kill backend group on bridge death.
    const script = `
      const bridgePid = ${bridgePid};
      const backendPid = ${backendPid};
      const tick = () => {
        // Bridge gone? → reap the whole backend process group, then exit.
        try { process.kill(bridgePid, 0); }
        catch {
          if (process.platform === 'win32') { const tk = require('node:child_process').spawn('taskkill', ['/PID', String(backendPid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); tk.on('exit', () => process.exit(0)); tk.on('error', () => { try { process.kill(backendPid); } catch {} process.exit(0); }); } else { try { process.kill(-backendPid, 'SIGKILL'); } catch {} process.exit(0); }
        }
        // backend already exited? → watchdog has no job left.
        try { process.kill(process.platform === "win32" ? backendPid : -backendPid, 0); }
        catch { process.exit(0); }
      };
      setInterval(tick, 2000);
      tick();
    `;
    // A compiled executable is not an interpreter: it takes an inline script
    // only when told to act as Bun, and the launch then carries its own env.
    const launch = inlineScriptLaunch(["-e", script]);
    const env = launch.env ?? (sanitize ? { ...process.env } : undefined);
    if (sanitize && env) {
      delete env.NODE_OPTIONS;
      delete env.NODE_PATH;
    }
    this.watchdog = spawn(launch.command, launch.args, {
      stdio: "ignore",
      detached: true, // own process group, not part of the backend group
      env,
    });
    this.watchdog.unref();
  }

  // ---------- read loop ----------

  private startReader(): void {
    const stdout = this.proc.stdout;
    if (!stdout) {
      this.markReaderDead("no stdout");
      return;
    }
    // LF-only framing, never node:readline (see readNdjsonLines).
    readNdjsonLines(
      stdout,
      (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let msg: ZcodeInbound;
        try {
          msg = JSON.parse(trimmed) as ZcodeInbound;
        } catch (error) {
          // Dropped, but never silently: upstream a drop surfaces only as a
          // request timeout, so the line is named here — bounded, a backend
          // writing garbage must not flood the diary.
          if (++this.unparseableLines <= UNPARSEABLE_LINE_LOG_MAX) {
            const cause = error instanceof Error ? error.message : String(error);
            const head = trimmed
              .slice(0, UNPARSEABLE_LINE_LOG_CHARS)
              .replace(FRAME_SECRET_PATTERN, '$1<redacted>"')
              .replace(STDERR_SECRET_PATTERN, "$1: <redacted>");
            warn(
              `backend: unparseable stdout line dropped (${trimmed.length} chars, ${cause}): ${head}`,
            );
          } else if (this.unparseableLines === UNPARSEABLE_LINE_LOG_MAX + 1) {
            warn(
              `backend: more unparseable stdout lines dropped; logging stopped after ${UNPARSEABLE_LINE_LOG_MAX}`,
            );
          }
          return;
        }
        this.route(msg);
      },
      () => this.markReaderDead("stdout closed"),
    );
  }

  private route(msg: ZcodeInbound): void {
    const method = msg.method;
    const id = msg.id;
    if (id !== undefined && method === undefined) {
      // Response (id, no method) → resolve pending request. A late reply to a
      // fire-and-forget send has no pending entry and is safely dropped.
      this.resolvePending(id as number, msg as unknown as ZcodeResponse);
      return;
    }
    if (id !== undefined && method !== undefined) {
      // id + method: a frame carrying `result` or `error` is a response
      // whatever else it carries (a peer may echo the method on its answers;
      // a request never carries either). Failing that, a dialect that echoes
      // the method lets our pending response win the race
      // (`responseMayCarryMethod`); every other such frame is a
      // server→client request — hook first, then queue.
      const waiting = typeof id === "number" ? this.pending.get(id) : undefined;
      const strict = waiting !== undefined && waiting.timer === undefined;
      if (
        strict &&
        method !== waiting.method &&
        !Object.hasOwn(msg, "params") &&
        ("result" in msg || "error" in msg)
      )
        return;
      if (
        strict
          ? method === waiting.method && !Object.hasOwn(msg, "params")
          : "result" in msg ||
            "error" in msg ||
            (this.responseMayCarryMethod && waiting !== undefined)
      ) {
        this.resolvePending(id as number, msg as unknown as ZcodeResponse);
      } else {
        const req: ServerRequest = {
          id,
          method,
          params: (msg.params ?? {}) as ServerRequest["params"],
        };
        if (!this.handleServerRequest(req)) {
          this.serverRequests.push(req);
        }
      }
      return;
    }
    if (method !== undefined) {
      // Notification — dialect-specific routing.
      this.handleNotification(method, (msg.params ?? {}) as Record<string, unknown>);
    }
  }

  /** Deliver a backend event to every listener registered for its session. */
  protected dispatchEvent(ev: ZcodeEvent): void {
    const sid = ev.sessionId;
    const set = sid ? this.listeners.get(sid) : undefined;
    if (set) {
      // Iterate a snapshot so a listener that (un)registers during dispatch
      // doesn't mutate the set under us.
      for (const listener of [...set]) {
        try {
          listener.handleEvent(ev);
        } catch (e) {
          warn(
            `backend: listener.handleEvent threw: ${e instanceof Error ? e.message : String(e)}`,
          );
        }
      }
    }
  }

  private resolvePending(id: number, resp: ZcodeResponse): void {
    const p = this.pending.get(id);
    if (!p) return;
    if (p.timer === undefined) {
      const result = Object.hasOwn(resp, "result");
      const error = Object.hasOwn(resp, "error");
      if (
        Object.hasOwn(resp, "params") ||
        result === error ||
        (error && typeof resp.error?.message !== "string")
      )
        return;
    }
    clearTimeout(p.timer);
    this.pending.delete(id);
    p.resolve(resp);
    // The next notification can share this chunk, ahead of any promise
    // continuation. Observe only a matched success, never an expired reply.
    if (p.onSuccess && !resp.error) {
      try {
        p.onSuccess();
      } catch (e) {
        warn(`backend: onSuccess threw: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    if (this.writerError && !this.pending.size) this.markReaderDead(this.writerError);
  }

  private hasWireWaiter(): boolean {
    for (const p of this.pending.values()) if (p.timer === undefined) return true;
    return false;
  }

  private markWriterDead(reason: string): void {
    if (!this.hasWireWaiter()) {
      this.markReaderDead(reason);
      return;
    }
    // A previously sent destructive request can reply on stdout even when
    // later writes fail. Stop new requests but keep its strict wire waiter.
    this.writerError = reason;
    for (const [id, p] of this.pending) {
      if (p.timer === undefined) continue;
      clearTimeout(p.timer);
      this.pending.delete(id);
      p.resolve({ id: 0, error: { message: `${this.name} backend reader exited (backend dead)` } });
    }
  }

  protected markReaderDead(reason: string): void {
    if (this.readerDead) return;
    this.readerDead = true;
    this.deadReason = reason;
    warn(`backend: reader exited (${reason})`);
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.resolve({
        id: 0,
        error: { message: `${this.name} backend reader exited (backend dead)` },
        ...(p.timer === undefined && { transportError: "disconnected" }),
      });
    }
    this.pending.clear();
    try {
      this.onReaderDead?.();
    } catch (e) {
      warn(`backend: reader shutdown hook failed: ${String(e)}`);
    }
  }

  // ---------- dialect hooks ----------

  /** Route an inbound notification. Unhandled methods are ignored. */
  protected abstract handleNotification(method: string, params: Record<string, unknown>): void;

  /**
   * Intercept an unmatched server→client request before it queues. Return
   * true when consumed (e.g. a handshake auto-reply, or an arrival-time
   * responder) so the original never reaches the interaction queue verbatim.
   */
  protected handleServerRequest(_req: ServerRequest): boolean {
    return false;
  }

  /** Adapt an outbound frame to the backend's wire dialect. */
  protected decorateOutbound(msg: Record<string, unknown>): Record<string, unknown> {
    return msg;
  }

  // ---------- listeners / server requests ----------

  registerEventListener(sessionId: string, listener: EventListener): void {
    let set = this.listeners.get(sessionId);
    if (!set) {
      set = new Set();
      this.listeners.set(sessionId, set);
    }
    set.add(listener);
  }

  unregisterEventListener(sessionId: string, listener: EventListener): void {
    const set = this.listeners.get(sessionId);
    if (!set) return;
    set.delete(listener);
    if (set.size === 0) this.listeners.delete(sessionId);
  }

  /** Non-blocking drain of pending server→client requests. */
  pollServerRequests(): ServerRequest[] {
    if (this.serverRequests.length === 0) return [];
    return this.serverRequests.splice(0, this.serverRequests.length);
  }

  /**
   * Re-queue server→client requests that belong to a different session (prepended
   * to preserve arrival order). Used by `handleServerRequests` to put back
   * requests it popped but doesn't own.
   */
  requeueServerRequests(reqs: ServerRequest[]): void {
    if (reqs.length === 0) return;
    this.serverRequests.unshift(...reqs);
  }

  /** Reply to a backend server→client request with a result (id + result). */
  sendReply(id: number | string, result: unknown): void {
    this.writeFrame({ id, result });
  }

  /** Reply to a backend server→client request with an error. */
  sendError(id: number | string, code: number, message: string): void {
    this.writeFrame({ id, error: { code, message } });
  }

  // ---------- send / request ----------

  /** Fire-and-forget notification to the backend (no id, no response). */
  notify(method: string, params?: Record<string, unknown>): void {
    this.writeFrame({ method, params });
  }

  /**
   * Send a message with an id but WITHOUT registering a pending response
   * (fire-and-forget). Some backends route by id presence, so carrying an id
   * is more robust than a bare notify. If the backend replies, the reader's
   * `resolvePending` finds no pending entry and safely discards it.
   */
  send(method: string, params?: Record<string, unknown>): void {
    this.writeFrame({ id: this.sendIdCounter++, method, params: params ?? {} });
  }

  private writeFrame(msg: Record<string, unknown>): void {
    const stdin = this.proc.stdin;
    if (!stdin || stdin.destroyed) {
      warn("backend: frame dropped (stdin closed)");
      return;
    }
    // Write errors (EPIPE) are delivered via the stdin 'error' listener
    // installed in the constructor (synchronous try/catch cannot catch them);
    // no try/catch needed here.
    stdin.write(JSON.stringify(this.decorateOutbound(msg)) + "\n");
  }

  /**
   * Synchronous request/response: register a pending promise, send, await.
   * Other notifications arriving during the wait are routed async by the
   * reader loop (they don't get swallowed).
   *
   * Returns `{error}` on dead backend, broken pipe, or timeout — never throws.
   */
  async request(
    id: number,
    method: string,
    params?: Record<string, unknown>,
    timeoutMs = 30000,
    onSuccess?: () => void,
  ): Promise<ZcodeResponse> {
    if (this.readerDead || this.writerError) {
      return {
        id,
        ...(timeoutMs === Infinity && { transportError: "disconnected" }),
        error: {
          message: this.writerError ?? `${this.name} backend reader exited (backend dead)`,
        },
      };
    }
    const promise = new Promise<ZcodeResponse>((resolve) => {
      // A destructive caller may time out its own wait while still needing
      // the definitive wire reply. A local deadline cannot cancel the RPC.
      const timer =
        timeoutMs === Infinity
          ? undefined
          : setTimeout(() => {
              if (this.pending.delete(id)) {
                resolve({ id, error: { message: "timeout" }, transportError: "timeout" });
                if (this.writerError && !this.pending.size) this.markReaderDead(this.writerError);
              }
            }, timeoutMs);
      this.pending.set(id, { resolve, timer, method, onSuccess });
    });
    try {
      // Fast-fail a closed pipe BEFORE the pending wait: writeFrame only
      // warns and drops (fire-and-forget semantics), which would leave this
      // request hanging until timeoutMs with readerDead unset.
      const stdin = this.proc.stdin;
      if (!stdin || stdin.destroyed) {
        // A failed spawn tears stdin down BEFORE its `error` event lands (Bun
        // destroys the pipe inside spawn(); Node fires `error` on the next
        // tick), and only that event carries the install hint. No process was
        // created then — `pid` stays undefined on a failed spawn — so let the
        // event name the death first: recorded now, "stdin closed" would win
        // and drop the hint (observed on a Bun-hosted relay).
        if (this.proc.pid === undefined) await errorWithin(this.proc, SPAWN_ERROR_GRACE_MS);
        throw new Error("stdin closed");
      }
      this.writeFrame({ id, method, params: params ?? {} });
    } catch (e) {
      clearTimeout(this.pending.get(id)?.timer);
      this.pending.delete(id);
      this.markWriterDead(`stdin write failed: ${String(e)}`);
      return {
        id,
        ...(timeoutMs === Infinity && { transportError: "disconnected" }),
        error: {
          message: `${this.name} backend pipe broken: ${e instanceof Error ? e.message : String(e)}`,
        },
      };
    }
    return promise;
  }

  // ---------- lifecycle ----------

  /**
   * Kill the whole backend process group and wait for it to die.
   *
   * SIGTERM → wait up to 3s → SIGKILL if still alive. Note `proc.killed` is
   * NOT set by `process.kill(-pid)` (group signal), so we track liveness via
   * `exitCode === null` instead. Async so the caller can `await` a full reap
   * before the parent exits (an unref'd timer could be skipped on fast exit,
   * leaving orphans).
   */
  async close(): Promise<void> {
    const proc = this.proc;
    if (!proc.pid) return;
    // Attribution arm (see teardownPending): only a close that will actually
    // kill a LIVE tree counts as a bridge-initiated teardown. The backend-dead
    // shutdown path runs close() on an already-exited process — that close is
    // a consequence, and the exit event has already logged the self-exit.
    if (proc.exitCode === null && !proc.signalCode) this.teardownPending = true;
    if (isWindows()) {
      // Windows has no process groups: taskkill /T /F reaps the whole tree in
      // one shot (a graceful stage has no console-app equivalent).
      if (proc.exitCode !== null || proc.signalCode) return;
      killTree(proc.pid);
      await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), 3000);
        proc.once("exit", () => {
          clearTimeout(timer);
          resolve(true);
        });
      });
      return;
    }
    try {
      // Already exited?
      if (proc.exitCode !== null || proc.signalCode) return;
      try {
        process.kill(-proc.pid, "SIGTERM");
      } catch {
        return; // group already gone
      }
      // Wait up to 3s for a clean exit.
      const exited = await new Promise<boolean>((resolve) => {
        let timer: ReturnType<typeof setTimeout>;
        const done = () => {
          clearTimeout(timer); // don't let the timeout keep the event loop alive
          resolve(true);
        };
        proc.once("exit", done);
        timer = setTimeout(() => {
          proc.removeListener("exit", done);
          resolve(false);
        }, 3000);
      });
      if (exited) return;
      // Still alive → SIGKILL the whole group.
      try {
        if (proc.pid && proc.exitCode === null) process.kill(-proc.pid, "SIGKILL");
      } catch {
        // already gone
      }
    } finally {
      // Stop the watchdog — it would self-exit on its next tick once the
      // backend group is gone, but killing it here avoids the up-to-2s delay.
      this.killWatchdog();
    }
  }

  /** Terminate the watchdog process if it is still running. */
  private killWatchdog(): void {
    const wd = this.watchdog;
    if (!wd) return;
    this.watchdog = null;
    if (wd.pid && wd.exitCode === null) {
      try {
        process.kill(wd.pid, "SIGTERM");
      } catch {
        // already gone
      }
    }
  }

  get isDead(): boolean {
    return this.readerDead;
  }
}
