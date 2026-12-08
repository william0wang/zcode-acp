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
import { createInterface } from "node:readline";
import process from "node:process";

import { backendStderrTailEnabled } from "../config/settings.js";
import { log, warn } from "../utils.js";
import type {
  BackendAdapter,
  BackendCapabilities,
  EventListener,
  ServerRequest,
} from "./adapter.js";
import type { ZcodeEvent, ZcodeInbound, ZcodeResponse } from "./types.js";

/** Pending request resolver. Stored under the request id. */
interface PendingRequest {
  resolve: (resp: ZcodeResponse) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** Bounded stderr ring: the last ~256 KB, continuously drained. */
const STDERR_RING_MAX_BYTES = 256 * 1024;
/** Post-exit stderr drain deadline — descendants can keep the pipe open. */
const STDERR_TAIL_DRAIN_MS = 500;
/** Opt-in raw tail caps (diary lines / characters). */
const STDERR_TAIL_MAX_LINES = 40;
const STDERR_TAIL_MAX_CHARS = 8 * 1024;

/**
 * Kill-stage labels for the exit summary's `kill` field — observations of
 * what the bridge REQUESTED, never a proven cause of the exit.
 */
export type BackendKillStage = "taskkill-tree" | "sigterm-group" | "sigkill-group";

/**
 * Observed-shutdown bookkeeping behind the backend exit summary (Proposal
 * 0003). The exit log records OBSERVATIONS, never a proven cause: the
 * shutdown trigger noted by the caller, and the kill REQUEST and its OUTCOME
 * as separate fields. `intentional` is claimed only when a kill request was
 * issued AND the child exit was subsequently observed; a failed or raced
 * kill, or a normal exit code without one, stays `unattributed` — the
 * absence of a bridge kill request does not establish self-exit. When the
 * exit precedes the shutdown poll the trigger reads `none-observed`. An exit
 * CODE never identifies WHO killed the child.
 *
 * Pure state machine — unit tests drive it without any process.
 */
export class BackendExitObserver {
  private trigger: string | null = null;
  private killLabel: string | null = null;
  private killFailed = false;
  private exitObserved = false;

  /**
   * Record the shutdown trigger (backend-dead poll / stdin close / signal /
   * sandbox flip / …). First observation wins; a note arriving after the exit
   * is ignored — the summary already went out with `none-observed`, which is
   * exactly the "exit preceded the shutdown decision" case.
   */
  noteShutdownTrigger(trigger: string): void {
    if (this.exitObserved || this.trigger !== null) return;
    this.trigger = trigger;
  }

  /** A kill request succeeded (stage label of the most recent successful call). */
  noteKillRequest(stage: BackendKillStage): void {
    if (this.killFailed) return;
    this.killLabel = stage;
  }

  /**
   * A kill request errored. Its exit — whenever it arrives — stays
   * unattributed: a failed kill proves nothing about why the child died.
   * Returns whether the exit summary already went out (the caller then logs a
   * retraction — the summary's `intentional` claim was based on the
   * observations available at exit time, and the failure verdict landed
   * later, e.g. taskkill's asynchronous "not found").
   */
  noteKillFailed(): boolean {
    this.killFailed = true;
    this.killLabel = null;
    return this.exitObserved;
  }

  /** True once the exit event has been observed (the summary was emitted). */
  get exitSeen(): boolean {
    return this.exitObserved;
  }

  /**
   * The one-shot exit summary line. Emitted IMMEDIATELY on the exit event —
   * it never waits for, or is suppressed by, the optional stderr tail drain.
   */
  summarize(code: number | null, signal: string | null, name: string): string {
    this.exitObserved = true;
    const kill = this.killFailed ? "failed" : (this.killLabel ?? "none");
    const attribution = this.killLabel !== null ? "intentional" : "unattributed";
    return (
      `${name} backend exited code=${code ?? "null"} signal=${signal ?? "none"}` +
      ` trigger=${this.trigger ?? "none-observed"} kill=${kill}` +
      ` killOutcome=exit-observed attribution=${attribution}`
    );
  }

  /**
   * Outcome line for a forced shutdown that finished without observing the
   * child exit — the primary diagnostic is then this explicit outcome instead
   * of a silently dropped summary. Null when no kill was issued or the exit
   * was already observed.
   */
  notObservedLine(name: string): string | null {
    if (!this.killLabel || this.exitObserved) return null;
    return `${name} backend exit not observed before deadline (kill=${this.killLabel})`;
  }
}

/**
 * Strip control bytes before a stderr tail can reach the durable diary:
 * keeps \n and \t, drops the other C0 controls, DEL, and the C1 range
 * (terminal control characters would otherwise corrupt log consumers).
 */
export function sanitizeBackendStderr(text: string): string {
  let out = "";
  for (const ch of text) {
    const c = ch.codePointAt(0) ?? 0;
    if (c === 0x0a || c === 0x09 || (c >= 0x20 && c !== 0x7f && !(c >= 0x80 && c <= 0x9f))) {
      out += ch;
    }
  }
  return out;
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
  /** Monotonic id for fire-and-forget sends (send()). Uses a high range to
   *  avoid collisions with the server's request ids (low range). */
  private sendIdCounter = 1_000_000_000;
  /** Watchdog process that kills the backend group if this bridge dies (SIGKILL). */
  private watchdog: ChildProcess | null = null;
  /** Exit-attribution bookkeeping (Proposal 0003) — observations only. */
  private readonly exitObserver = new BackendExitObserver();
  /** Bounded stderr ring — the last ~256 KB of backend stderr, continuously drained. */
  private readonly stderrRing: Buffer[] = [];
  private stderrRingBytes = 0;
  /** In-flight post-exit stderr tail drain, if any (close() awaits it when opted in). */
  private stderrTailDrain: Promise<void> | null = null;
  /**
   * Sessions (backend sids) for which ANY event has routed through this
   * backend process incarnation — the positive coverage witness
   * (`hasEventWitness`) behind the pending-background-work verdict.
   */
  private readonly sessionEventWitness = new Set<string>();

  protected constructor(opts: JsonRpcChildOptions) {
    this.name = opts.name;
    this.proc = spawn(opts.argv[0]!, opts.argv.slice(1), {
      // stderr is CAPTURED (bounded ring), not discarded: the exit summary can
      // offer a raw tail, and a chatty stderr can no longer backpressure the
      // backend (the ring drops old chunks). Never routed to stdout — that is
      // the ACP JSON-RPC stream.
      stdio: ["pipe", "pipe", "pipe"],
      env: opts.env,
      detached: true, // own process group → kill(-pid) reaps the whole tree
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
    this.proc.stdin?.on("error", (err) => {
      this.readerDead = true;
      warn(`backend: stdin error: ${err.message}`);
    });
    // Exit observability (Proposal 0003): a one-shot summary with observed
    // attribution, emitted IMMEDIATELY on exit; the optional raw stderr tail
    // drains separately afterwards.
    this.proc.stderr?.on("data", (chunk: Buffer) => this.captureStderr(chunk));
    this.proc.on("exit", (code, signal) => this.onBackendExit(code, signal));
    this.startReader();
    this.startWatchdog(opts.sanitizeWatchdog === true);
    log(`backend: started ${opts.logLabel} (pid=${this.proc.pid})`);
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
    const env = sanitize ? { ...process.env } : undefined;
    if (env) {
      delete env.NODE_OPTIONS;
      delete env.NODE_PATH;
    }
    this.watchdog = spawn(process.execPath, ["-e", script], {
      stdio: "ignore",
      detached: true, // own process group, not part of the backend group
      env,
    });
    this.watchdog.unref();
  }

  // ---------- exit observability (Proposal 0003) ----------

  /** Feed the bounded stderr ring. Drops old chunks — never backpressures. */
  private captureStderr(chunk: Buffer): void {
    if (chunk.length === 0) return;
    this.stderrRing.push(chunk);
    this.stderrRingBytes += chunk.length;
    while (this.stderrRingBytes > STDERR_RING_MAX_BYTES && this.stderrRing.length > 1) {
      const dropped = this.stderrRing.shift()!;
      this.stderrRingBytes -= dropped.length;
    }
  }

  /**
   * The exit event: emit the one-line summary IMMEDIATELY (never waits for,
   * never suppressed by, the optional stderr tail drain), then start the
   * opt-in raw tail drain. Both land in the diary via warn() — never stdout.
   */
  private onBackendExit(code: number | null, signal: string | null): void {
    warn(this.exitObserver.summarize(code, signal, this.name));
    if (backendStderrTailEnabled()) {
      this.stderrTailDrain = this.drainStderrTail();
    }
  }

  /**
   * Opt-in raw stderr tail: give late stderr (buffered chunks, descendants
   * holding the pipe) a bounded window, then dump the sanitized last lines to
   * the diary. The tail is NOT persisted by default — backend stderr can
   * carry credentials, prompt text and terminal control characters.
   */
  private async drainStderrTail(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, STDERR_TAIL_DRAIN_MS));
    try {
      const text = Buffer.concat(this.stderrRing).toString("utf8");
      const lines = sanitizeBackendStderr(text)
        .split("\n")
        .filter((line) => line.trim().length > 0);
      if (lines.length === 0) return;
      const tail = lines.slice(-STDERR_TAIL_MAX_LINES);
      let body = tail.join("\n");
      if (body.length > STDERR_TAIL_MAX_CHARS) body = body.slice(-STDERR_TAIL_MAX_CHARS);
      warn(`backend: stderr tail (last ${tail.length} line(s), sanitized):\n${body}`);
    } catch {
      // Best-effort diagnostics — never throw into the event loop.
    }
  }

  /** Note the shutdown trigger before a deliberate close (attribution input). */
  noteShutdownTrigger(trigger: string): void {
    this.exitObserver.noteShutdownTrigger(trigger);
  }

  // ---------- read loop ----------

  private startReader(): void {
    const stdout = this.proc.stdout;
    if (!stdout) {
      this.markReaderDead("no stdout");
      return;
    }
    const rl = createInterface({ input: stdout });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg: ZcodeInbound;
      try {
        msg = JSON.parse(trimmed) as ZcodeInbound;
      } catch {
        return; // unparseable line: ignore
      }
      this.route(msg);
    });
    rl.on("close", () => this.markReaderDead("stdout closed"));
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
      // id + method: our pending response wins the race; else a hook gets a
      // chance (dialect-specific auto-reply), else it queues as server→client.
      if (this.pending.has(id as number)) {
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
    // Positive coverage witness (Proposal 0003): EVERY event routed for a
    // session marks it, listener or not — `hasEventWitness(sid) === false`
    // then positively proves no event for that session ever arrived in THIS
    // backend process incarnation, which is what lets a listener registered
    // later claim it was "subscribed before the session's first event".
    if (sid) this.sessionEventWitness.add(sid);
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

  /**
   * Whether any backend event for `sessionId` has routed through this
   * backend process incarnation (regardless of listeners). The positive
   * coverage witness behind `_zcode/pendingBackgroundWork`'s known/unknown
   * verdict — see {@link dispatchEvent}.
   */
  hasEventWitness(sessionId: string): boolean {
    return this.sessionEventWitness.has(sessionId);
  }

  private resolvePending(id: number, resp: ZcodeResponse): void {
    const p = this.pending.get(id);
    if (!p) return;
    clearTimeout(p.timer);
    this.pending.delete(id);
    p.resolve(resp);
  }

  protected markReaderDead(reason: string): void {
    if (this.readerDead) return;
    this.readerDead = true;
    warn(`backend: reader exited (${reason})`);
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.resolve({
        id: 0,
        error: { message: `${this.name} backend reader exited (backend dead)` },
      });
    }
    this.pending.clear();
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
  ): Promise<ZcodeResponse> {
    if (this.readerDead) {
      return { id, error: { message: `${this.name} backend reader exited (backend dead)` } };
    }
    const promise = new Promise<ZcodeResponse>((resolve) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          resolve({ id, error: { message: "timeout" } });
        }
      }, timeoutMs);
      this.pending.set(id, { resolve, timer });
    });
    try {
      // Fast-fail a closed pipe BEFORE the pending wait: writeFrame only
      // warns and drops (fire-and-forget semantics), which would leave this
      // request hanging until timeoutMs with readerDead unset.
      const stdin = this.proc.stdin;
      if (!stdin || stdin.destroyed) throw new Error("stdin closed");
      this.writeFrame({ id, method, params: params ?? {} });
    } catch (e) {
      this.pending.delete(id);
      this.readerDead = true;
      return {
        id,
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
   *
   * `trigger` (Proposal 0003) records why the shutdown runs — it feeds the
   * exit summary's OBSERVATION fields (a kill request is noted as a REQUEST;
   * `intentional` is claimed only when the request was issued AND the exit was
   * subsequently observed; a failed/raced kill stays unattributed). A forced
   * shutdown that finishes without observing the exit logs the explicit
   * "exit not observed before deadline" outcome instead of dropping the
   * primary diagnostic. The opt-in stderr tail drain (if started by the exit
   * event) is awaited last so a fast process.exit cannot cut it off.
   */
  async close(trigger?: string): Promise<void> {
    const proc = this.proc;
    if (!proc.pid) return;
    if (trigger) this.exitObserver.noteShutdownTrigger(trigger);
    try {
      if (isWindows()) {
        // Windows has no process groups: taskkill /T /F reaps the whole tree in
        // one shot (a graceful stage has no console-app equivalent).
        if (proc.exitCode !== null || proc.signalCode) return;
        // taskkill's own verdict (its asynchronous "process not found" /
        // access-denied exit) is NOT known when the child's exit event fires —
        // a raced kill can exit the backend before taskkill reports failure.
        // The retraction below must land BEFORE close() resolves (the
        // shutdown paths process.exit(0) immediately after), so the verdict
        // is collected within the shutdown budget (see the await after the
        // exit wait).
        let retractionEmitted = false;
        const emitRetraction = () => {
          if (retractionEmitted) return;
          retractionEmitted = true;
          warn(
            `${this.name} backend kill verdict unconfirmed after the exit summary — attribution retracted`,
          );
        };
        const tkVerdict = killTree(proc.pid, () => {
          if (this.exitObserver.noteKillFailed()) emitRetraction();
        });
        this.exitObserver.noteKillRequest("taskkill-tree");
        const observed = await new Promise<boolean>((resolve) => {
          const timer = setTimeout(() => resolve(false), 3000);
          proc.once("exit", () => {
            clearTimeout(timer);
            resolve(true);
          });
        });
        if (!observed) {
          const line = this.exitObserver.notObservedLine(this.name);
          if (line) warn(line);
        }
        // Collect the kill verdict (bounded — the child's exit event usually
        // follows taskkill's own exit within moments): verdict 0 confirms the
        // tree kill; anything else (nonzero, spawn failure, deadline) leaves
        // the summary's `intentional` claim retracted on the record.
        const verdict = await Promise.race([
          tkVerdict,
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 750)),
        ]);
        if (verdict !== 0) {
          this.exitObserver.noteKillFailed();
          emitRetraction();
        }
        return;
      }
      try {
        // Already exited?
        if (proc.exitCode !== null || proc.signalCode) return;
        try {
          process.kill(-proc.pid, "SIGTERM");
        } catch {
          return; // group already gone — no kill request was issued
        }
        this.exitObserver.noteKillRequest("sigterm-group");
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
          if (proc.pid && proc.exitCode === null) {
            process.kill(-proc.pid, "SIGKILL");
            this.exitObserver.noteKillRequest("sigkill-group");
          }
        } catch {
          // already gone
        }
        // Bounded post-kill grace: the exit event should land within moments;
        // if it never does, log the explicit not-observed outcome.
        const observed = await new Promise<boolean>((resolve) => {
          if (this.exitObserver.exitSeen) {
            resolve(true);
            return;
          }
          const timer = setTimeout(() => resolve(false), 1000);
          proc.once("exit", () => {
            clearTimeout(timer);
            resolve(true);
          });
        });
        if (!observed) {
          const line = this.exitObserver.notObservedLine(this.name);
          if (line) warn(line);
        }
      } finally {
        // Stop the watchdog — it would self-exit on its next tick once the
        // backend group is gone, but killing it here avoids the up-to-2s delay.
        this.killWatchdog();
      }
    } finally {
      if (this.stderrTailDrain) await this.stderrTailDrain;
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
