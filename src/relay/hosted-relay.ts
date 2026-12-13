/**
 * A relay bridge hosted as a child process by the Universal Entry:
 * `zcode-acp server --backend <kind>` with `ZCODE_ACP_RELAY_HOSTED=1`, i.e.
 * exactly what an editor launches through an Engine Entry, here spoken to
 * over its stdio by the bridge that spawned it.
 *
 * The host is a plain JSON-RPC peer on purpose — not the SDK's V1 client,
 * which validates every frame against the v1 schema and drops what it cannot
 * parse (the same reason the relay keeps its own upstream link). Frames pass
 * through raw: the engine router rewrites session ids and request ids on
 * them, and answers the relay's asks through the editor.
 */

import { spawn as nodeSpawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import process from "node:process";
import { createInterface } from "node:readline";

import { distCliEntry } from "../engines/agents-command.js";
import type { EngineProfile } from "../engines/registry.js";
import { packageLaunch } from "../runtime.js";
import { log, warn } from "../utils.js";

export type Frame = Record<string, unknown>;

export interface RelaySpawn {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

/** Starts the relay process of one engine. Tests inject a fake. */
export type SpawnRelayFn = (
  kind: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
) => ChildProcessWithoutNullStreams;

/**
 * The launch line of an engine's relay: the very `server --backend <kind>`
 * entry an editor gets from `zcode-acp agents`, under this package's chosen
 * runtime (no bun re-exec hop — that would leave a Node parent per relay).
 */
export function hostedRelayLaunch(kind: string, cwd: string, env: NodeJS.ProcessEnv): RelaySpawn {
  const launch = packageLaunch(distCliEntry(), "server", "--backend", kind);
  // The launch's own env is the executable acting as Bun where no interpreter
  // is left; a relay started without it reads the entry as its own command line.
  return { command: launch.command, args: launch.args, cwd, env: { ...env, ...launch.env } };
}

/**
 * The real spawn. Own process group, like every bridge subprocess: a wedged
 * relay is killed together with the upstream agent it started, and the relay's
 * own shutdown (SIGTERM) reaps that agent on its way out.
 */
const spawnRelayProcess: SpawnRelayFn = (kind, cwd, env) => {
  const launch = hostedRelayLaunch(kind, cwd, env);
  return nodeSpawn(launch.command, launch.args, {
    cwd: launch.cwd,
    env: launch.env,
    stdio: "pipe",
    detached: true,
  });
};

export interface RelayResponse {
  ok: boolean;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

/**
 * `clientInfo.name` of the process that hosts a relay as its child — the
 * Universal Entry's engine router (`src/relay/engine-router.ts`). A hosted
 * relay stays up only for its host: every other connection is a guest.
 */
export const HOST_CLIENT_NAME = "zcode-acp-host";

/**
 * Per-role state of the host that a hosted relay must not inherit: each names
 * a job of the process that received it, and in a child it would make the
 * relay act as its host's twin (re-register as a TUI's serve bridge, resume
 * the host's boot session, signal the host's window on close).
 */
const HOST_ONLY_ENV: readonly string[] = [
  "ZCODE_ACP_REMOTE_ORIGIN",
  "ZCODE_ACP_REMOTE_PIN_CWD",
  "ZCODE_ACP_RESUME_SESSION",
  "ZCODE_ACP_BOOT_CREATE_SESSION",
  "ZCODE_ACP_SPAWN_NONCE",
  "ZCODE_ACP_TUI_CLI_PID",
  "ZCODE_ACP_TAB_TITLE",
];

/** The environment a hosted relay runs in: the host's, minus its per-role state, plus the hosted mark. */
export function hostedRelayEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env };
  for (const name of HOST_ONLY_ENV) delete out[name];
  out.ZCODE_ACP_RELAY_HOSTED = "1";
  return out;
}

/** The relay starts its upstream agent before it answers anything, and that handshake alone may take 45s. */
const START_TIMEOUT_MS = 90_000;
const CALL_TIMEOUT_MS = 30_000;
const CLOSE_GRACE_MS = 5_000;
const STDERR_TAIL_BYTES = 2_000;

/**
 * One hosted relay process. `start` runs the ACP handshake as the host the
 * relay expects (`clientInfo.name` = {@link HOST_CLIENT_NAME}) — the relay
 * stays up for its host alone and exits by itself once no guest is left
 * (src/relay/run.ts).
 */
export class HostedRelay {
  readonly kind: string;
  /** The relay's `initialize` result, once it answered. */
  hello: Frame = {};
  /** Every frame of the relay that is not the answer to one of this class's own requests. */
  onFrame?: (frame: Frame) => void;
  /** The relay process went away; every request in flight was answered with an error. */
  onDead?: (reason: string) => void;
  /** Why the relay went away, once it did; null while it runs. */
  dead: string | null = null;

  private proc: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private readonly pending = new Map<
    string,
    { resolve: (response: RelayResponse) => void; timer: NodeJS.Timeout | undefined }
  >();
  private stderrTail = "";

  constructor(
    readonly profile: EngineProfile,
    private readonly cwd: string,
    private readonly options: {
      env?: NodeJS.ProcessEnv;
      spawn?: SpawnRelayFn;
      /** What the editor declared to the host; declared to the relay in turn. */
      clientCapabilities?: Frame;
    } = {},
  ) {
    this.kind = profile.kind;
  }

  get alive(): boolean {
    return this.proc !== null && this.dead === null;
  }

  /** The last bytes the relay wrote to stderr — the reason when it fails to start. */
  stderrTailText(): string {
    return this.stderrTail.trim();
  }

  async start(): Promise<void> {
    const proc = (this.options.spawn ?? spawnRelayProcess)(
      this.kind,
      this.cwd,
      hostedRelayEnv(this.options.env ?? process.env),
    );
    this.proc = proc;
    proc.on("error", (e) => this.died(`could not be started: ${e.message}`));
    proc.on("exit", (code, signal) => {
      this.died(`exited (${signal ?? `code ${code ?? "?"}`})${this.describeExit()}`);
    });
    proc.stdin.on("error", (e) => {
      // EPIPE: the relay is gone; its exit (or its stdout ending) reports it.
      log(`hosted relay "${this.kind}": stdin error — ${e.message}`);
    });
    proc.stderr.on("data", (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      this.stderrTail = (this.stderrTail + text).slice(-STDERR_TAIL_BYTES);
      // The relay's own diagnostics stay visible where the host's go (the
      // editor's agent log); stderr is not a protocol channel.
      process.stderr.write(text);
    });
    const lines = createInterface({ input: proc.stdout });
    lines.on("line", (line) => this.onLine(line));
    proc.stdout.on("end", () => this.died(`closed its output${this.describeExit()}`));

    // The editor's own declaration, so the relay asks the host for what it
    // would ask an editor (files, terminals, notices); v1 — the relay's face
    // for the host is fixed by this handshake.
    const hello = await this.request(
      "initialize",
      {
        protocolVersion: 1,
        clientCapabilities: this.options.clientCapabilities ?? {},
        clientInfo: { name: HOST_CLIENT_NAME, version: "0" },
      },
      START_TIMEOUT_MS,
    );
    if (!hello.ok) {
      this.close();
      // Why the process went away, in its own words, beats the transport's.
      throw new Error(
        this.dead
          ? this.deadReason()
          : `engine "${this.kind}" did not start: ${hello.error?.message ?? "no handshake"}`,
      );
    }
    this.hello = (hello.result ?? {}) as Frame;
  }

  private describeExit(): string {
    const tail = this.stderrTailText();
    return tail ? `: ${tail.split("\n").at(-1)}` : "";
  }

  private onLine(line: string): void {
    if (this.dead) return;
    let frame: unknown;
    try {
      frame = JSON.parse(line);
    } catch {
      warn(`hosted relay "${this.kind}": unreadable line dropped`);
      return;
    }
    if (!frame || typeof frame !== "object" || Array.isArray(frame)) return;
    const record = frame as Frame;
    // An answer to one of this class's own requests; everything else — the
    // answers to forwarded requests included — is the router's to route.
    if (!("method" in record) && typeof record["id"] === "string") {
      const waiter = this.pending.get(record["id"]);
      if (waiter) {
        this.pending.delete(record["id"]);
        clearTimeout(waiter.timer);
        waiter.resolve(
          "error" in record
            ? { ok: false, error: normalizeError(record["error"]) }
            : { ok: true, result: record["result"] },
        );
        return;
      }
    }
    this.onFrame?.(record);
  }

  /** The host's own request to the relay; never throws, an answer or a failure comes back as data. */
  request(method: string, params: unknown, timeoutMs = CALL_TIMEOUT_MS): Promise<RelayResponse> {
    return new Promise<RelayResponse>((resolve) => {
      if (!this.alive || !this.proc) {
        resolve({ ok: false, error: { code: -32603, message: this.deadReason() } });
        return;
      }
      const id = `h:${this.nextId++}`;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve({ ok: false, error: { code: -32603, message: `relay ${method} timed out` } });
      }, timeoutMs);
      this.pending.set(id, { resolve, timer });
      this.send({ jsonrpc: "2.0", id, method, params: params ?? {} });
    });
  }

  /** One raw frame, as the editor sent it (ids already rewritten by the caller). */
  send(frame: Frame): void {
    if (!this.alive || !this.proc) return;
    this.proc.stdin.write(`${JSON.stringify(frame)}\n`);
  }

  /** Stop the relay: its own shutdown path reaps the upstream agent; a wedged one is killed with its group after the grace. */
  close(): void {
    const proc = this.proc;
    if (!proc || this.dead) return;
    try {
      proc.kill("SIGTERM");
    } catch {
      return;
    }
    const escalate = setTimeout(() => {
      try {
        if (proc.pid) process.kill(-proc.pid, "SIGKILL");
      } catch {
        // already gone
      }
    }, CLOSE_GRACE_MS);
    escalate.unref?.();
  }

  /** From the host's own exit path (sync only): the relay shuts itself down on the signal. */
  killNow(): void {
    try {
      this.proc?.kill("SIGTERM");
    } catch {
      // already gone
    }
  }

  private deadReason(): string {
    return this.dead
      ? `engine "${this.kind}" relay ${this.dead}`
      : `engine "${this.kind}" relay is not running`;
  }

  private died(reason: string): void {
    if (this.dead) return;
    this.dead = reason;
    const message = this.deadReason();
    for (const [id, waiter] of this.pending) {
      this.pending.delete(id);
      clearTimeout(waiter.timer);
      waiter.resolve({ ok: false, error: { code: -32603, message } });
    }
    this.onDead?.(reason);
  }
}

function normalizeError(error: unknown): { code: number; message: string; data?: unknown } {
  const record = error && typeof error === "object" ? (error as Frame) : {};
  const code = record["code"];
  const message = record["message"];
  return {
    code: typeof code === "number" ? code : -32603,
    message: typeof message === "string" ? message : "relay request failed",
    ...(record["data"] !== undefined ? { data: record["data"] } : {}),
  };
}
