/**
 * PiAgent — the pi Engine Adapter's ACP v1 agent surface (ADR-0040).
 *
 * One ACP session maps to one pi child (`pi --mode rpc`), driven over
 * {@link PiRpcProcess}. The reliability rules that distinguish this adapter
 * from pi-acp:
 *   - A turn ends ONLY at pi's `agent_settled` (after `agent_end` pi may
 *     still auto-retry or compact-and-retry).
 *   - Prompts are queued adapter-side: exactly one pi `prompt` in flight per
 *     session, never `steer` / `follow_up` / a second concurrent `prompt`.
 *   - Every notification of a turn is flushed through a serialized emit
 *     chain BEFORE the prompt response resolves.
 *   - A failed run (provider error, exhausted retries) rejects the prompt
 *     with a visible error notice — never a clean `end_turn`.
 *   - `session/cancel` ends the prompt `cancelled` whatever pi reports for
 *     the aborted work, and closes an open permission ask as a denial.
 *   - An extension command's `handled` answer closes its prompt only while
 *     pi is idle: the command may have started a run of its own.
 *   - A pi child exiting mid-turn rejects every prompt of that session at
 *     once; writes to a dead child's stdin are logged no-ops.
 *
 * Tool approval: pi's `tool_call` gate is implemented by the bundled
 * extension (bridge-extension.ts); its `ctx.ui.confirm` arrives here as an
 * `extension_ui_request` and is forwarded to the holding connections as an
 * ACP `session/request_permission`. "Allow for this session" is recorded
 * per session in memory only.
 */

import { fileURLToPath } from "node:url";
import path from "node:path";
import process from "node:process";

import * as acp from "@agentclientprotocol/sdk/unstable";

import { clientConnectionRoot, log, warn, withoutBridgePlumbing } from "../../utils.js";
import {
  buildAvailableCommands,
  buildConfigOptions,
  splitModelValue,
  type PiCommand,
  type PiCommandSource,
  type PiConfigOption,
} from "./options.js";
import { PiRpcProcess, type PiLaunchSpec, type PiRecord } from "./rpc.js";
import { deleteSessionFile, findExecutable, findSessionRow, listSessions } from "./sessions.js";
import {
  branchMessages,
  modelsOf,
  replayMessages,
  toolKind,
  TurnMapper,
  type AcpUpdate,
} from "./turn.js";

/** pi not found on PATH — the message is the install instruction. */
const INSTALL_HINT = "pi is not installed — npm i -g @earendil-works/pi-coding-agent";
/** No usable model — the engine probe maps -32000 to a warning verdict. */
const NO_MODELS_HINT = "pi has no model available — run `pi auth login` or set a provider API key";

/** One pi command (get_state, prompt, …) should answer within. */
const COMMAND_TIMEOUT_MS = 30_000;
/** The initialize-time model probe. */
const PROBE_TIMEOUT_MS = 20_000;
/** How long a /compact may run. */
const COMPACT_TIMEOUT_MS = 600_000;
/** How long a prompt acceptance (preflight) may take. */
const PROMPT_ACCEPT_TIMEOUT_MS = 60_000;
/** Idle lifetime of the initialize probe's warm child. */
const WARM_IDLE_MS = 60_000;
/** Sessions per page. */
const PAGE_SIZE = 50;
/**
 * Delays of the `available_commands_update` repeats after a session answers.
 * The list is the client's `/` menu, and a client still adopting the session
 * can drop an early arrival — so the first is never before the response, and
 * the repeats cover a slow warm-up (overwrite semantics make them harmless).
 */
const COMMANDS_DELAYS_MS = [50, 300, 1000] as const;

/**
 * Sign-in is pi's own, in a terminal: the entry exists so a client shows the
 * instruction where it looks for a sign-in, and `authenticate` says the same.
 */
const PI_AUTH_METHODS = [{ id: "pi", name: "Sign in to pi (run: pi auth login in a terminal)" }];
const AUTH_IN_PERSON =
  "pi signs in from a terminal, not through ACP — run `pi auth login` there, then try again";

/** ACP permission options for the pi tool gate. */
const PERMISSION_OPTIONS: acp.PermissionOption[] = [
  { optionId: "allow", name: "Allow", kind: "allow_once" },
  { optionId: "allow_always", name: "Allow for this session", kind: "allow_always" },
  { optionId: "reject", name: "Reject", kind: "reject_once" },
];

/**
 * Errors that read as missing credentials reject with -32000 (auth required).
 * An HTTP status counts only with its label: bare digits match a token count.
 */
const AUTH_ERROR_PATTERN =
  /\bapi\s?key|apikey|unauthorized|forbidden|authentication|\bstatus(?:\s*code)?\s*[:=]?\s*40[13]\b|not configured|credentials|permission denied|no model/i;

/**
 * pi exits with this text on stderr when it has no model to run with
 * (main.js of 1.8.0) instead of answering a probe: the missing-credential
 * case, not a broken installation.
 */
const NO_MODELS_EXIT_PATTERN = /No models available|No model selected|No API key found/i;

interface Holder {
  connection: acp.AgentConnection;
  sessions: Set<string>;
}

interface QueuedPrompt {
  blocks: Array<Record<string, unknown>>;
  resolve: (result: acp.PromptResponse) => void;
  reject: (err: unknown) => void;
  settled: boolean;
  /** `session/cancel` came for this prompt: what fails from here on ends `cancelled`. */
  cancelled?: boolean;
}

interface PiSession {
  id: string;
  cwd: string;
  child: PiRpcProcess;
  /** The launch spec the child's hooks close over (carries `sessionRef`). */
  spec: PiRecord;
  mapper: TurnMapper;
  commands: PiCommand[];
  holders: Set<Holder>;
  queue: QueuedPrompt[];
  current: QueuedPrompt | null;
  /** Serialized notification fan-out; the turn response awaits its tail. */
  emitChain: Promise<void>;
  /** Serialized event handling so async mapping (file diffs) keeps order. */
  eventChain: Promise<void>;
  closed: boolean;
  allowedTools: Set<string>;
  models: Array<{ id: string; provider: string; name?: string }>;
  levels: string[];
  level: string;
  model: { provider: string; id: string } | undefined;
  title?: string;
  permissionAbort: AbortController | null;
  /** Pending `available_commands_update` repeats; cleared when the session detaches. */
  commandTimers: Set<ReturnType<typeof setTimeout>>;
  /** `agent_start` events seen so far: tells whether a handled command started a run. */
  runs: number;
  /** Extension dialogs currently waiting on a client's answer. */
  dialogs: number;
}

export interface PiAgentOptions {
  /**
   * Launch-spec override for tests: receives the child's cwd, the `--session`
   * file and the converted MCP entries, and returns a FRESH spawn spec per
   * call (the spec is the identity the child's hooks close over). Defaults
   * to the resolved `pi` binary.
   */
  launch?: (opts: { cwd: string; sessionFile?: string; mcpServers: PiRecord[] }) => PiLaunchSpec;
  /** Override of the bundled bridge-extension path (tests). */
  extensionPath?: string;
  /** Base env for pi children; defaults to this process's env. */
  env?: NodeJS.ProcessEnv;
  probeTimeoutMs?: number;
  warmIdleMs?: number;
  /** The prompt acceptance window (tests shorten it). */
  promptAcceptTimeoutMs?: number;
}

export class PiAgent {
  private readonly options: PiAgentOptions;
  private readonly env: NodeJS.ProcessEnv;
  private readonly extensionPath: string;
  private readonly sessions = new Map<string, PiSession>();
  private readonly holders = new Map<unknown, Holder>();
  private warm: PiRpcProcess | null = null;
  private warmSpec: PiLaunchSpec | null = null;
  private warmCwd: string | null = null;
  private warmTimer: ReturnType<typeof setTimeout> | null = null;
  private shuttingDown = false;

  constructor(options: PiAgentOptions = {}) {
    this.options = options;
    this.env = options.env ?? process.env;
    this.extensionPath =
      options.extensionPath ??
      // Compiled layout: dist/engines/pi/bridge-extension.js next to this file.
      fileURLToPath(new URL("./bridge-extension.js", import.meta.url));
  }

  /** Build the ACP v1 app. Connect it to a stream (or the router) to serve. */
  buildApp(): acp.AgentApp {
    const app = acp.agent({ name: "zcode-acp-pi-adapter" });
    app.onConnect((connection) => this.trackConnection(connection));
    app.onRequest("initialize", () => this.handleInitialize());
    // Sign-in is `pi auth login` in a terminal: a success here would only send
    // the client into the same refusal again.
    app.onRequest("authenticate", () => {
      throw new acp.RequestError(-32603, AUTH_IN_PERSON, { authMethods: PI_AUTH_METHODS });
    });
    app.onRequest("session/new", (ctx) => this.handleNewSession(ctx.params, ctx.client));
    app.onRequest("session/load", (ctx) => this.handleLoadSession(ctx.params, ctx.client));
    app.onRequest("session/resume", (ctx) => this.handleResumeSession(ctx.params, ctx.client));
    app.onRequest("session/list", (ctx) => this.handleListSessions(ctx.params));
    app.onRequest("session/fork", (ctx) => this.handleForkSession(ctx.params, ctx.client));
    app.onRequest("session/set_title", (ctx) => this.handleSetTitle(ctx.params));
    app.onRequest("session/delete", (ctx) => this.handleDeleteSession(ctx.params));
    app.onRequest("session/set_config_option", (ctx) => this.handleSetConfigOption(ctx.params));
    app.onRequest("session/set_mode", (ctx) => this.handleSetMode(ctx.params));
    app.onRequest("session/prompt", (ctx) => this.handlePrompt(ctx.params));
    app.onNotification("session/cancel", (ctx) => this.handleCancel(ctx.params));
    return app;
  }

  /** Close every pi child (warm ones included). */
  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    this.clearWarmTimer();
    for (const session of this.sessions.values()) this.clearCommands(session);
    const children = [...this.sessions.values()].map((session) => session.child);
    if (this.warm) children.push(this.warm);
    this.warm = null;
    await Promise.allSettled(children.map((child) => child.close()));
    this.sessions.clear();
  }

  // ---------- connections ----------

  private trackConnection(connection: acp.AgentConnection): void {
    const root = clientConnectionRoot(connection.client);
    const holder: Holder = { connection, sessions: new Set() };
    this.holders.set(root, holder);
    void connection.closed.then(() => {
      this.holders.delete(root);
      for (const session of this.sessions.values()) session.holders.delete(holder);
    });
  }

  private holderFor(client: unknown): Holder | undefined {
    return this.holders.get(clientConnectionRoot(client));
  }

  // ---------- initialize / authenticate ----------

  /**
   * Resolve pi and check it has a usable model. Throws the RequestError the
   * engine probe expects (-32603 missing binary / timeout, -32000 no
   * credentials). The probe child is kept warm for the first session/new in
   * the same cwd. No banner text and no version probe may reach a
   * conversation: this talks to the probe child only.
   */
  private async handleInitialize(): Promise<acp.InitializeResponse> {
    await this.ensureAvailable();
    return {
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: true },
        // `stdio` predates the SDK 2.12.0 schema (which knows http/sse/acp
        // only); kept because older editors read it. Lenient parsers drop it.
        mcpCapabilities: { stdio: true, http: true } as acp.McpCapabilities,
        sessionCapabilities: { list: {}, resume: {}, fork: {}, delete: {}, title: {} },
      },
      authMethods: PI_AUTH_METHODS,
    };
  }

  private resolvePiBinary(): string | undefined {
    return findExecutable("pi", this.env);
  }

  /** Spawn one child; the spec is returned because the hooks close over it. */
  private spawnChild(opts: { cwd: string; sessionFile?: string; mcpServers: PiRecord[] }): {
    child: PiRpcProcess;
    spec: PiLaunchSpec;
  } {
    const spec = this.options.launch
      ? this.options.launch(opts)
      : this.defaultSpec(opts.cwd, opts.sessionFile, opts.mcpServers);
    const child = PiRpcProcess.launch({
      spec,
      cwd: opts.cwd,
      onEvent: (event) => this.noteChildEvent(spec, event),
      onExtensionUiRequest: (request) => this.noteChildExtensionUi(spec, request),
      onExit: (reason) => this.noteChildExit(spec, reason),
    });
    // The spec doubles as the hook→child/session resolver: the hooks receive
    // only the spec, and both the session (setupSession) and the child are
    // reachable through it.
    (spec as unknown as { childRef?: PiRpcProcess }).childRef = child;
    return { child, spec };
  }

  /**
   * The default launcher: the resolved pi binary with the bridge extension,
   * MCP servers through ZCODE_ACP_PI_MCPS (they must be known BEFORE the
   * spawn — pi has no RPC to register them later).
   */
  private defaultSpec(
    _cwd: string,
    sessionFile: string | undefined,
    mcpServers: PiRecord[],
  ): PiLaunchSpec {
    const piPath = this.resolvePiBinary();
    if (!piPath) throw new acp.RequestError(-32603, INSTALL_HINT);
    const args = ["--mode", "rpc", "--no-themes", "-e", this.extensionPath];
    if (sessionFile) args.push("--session", sessionFile);
    // No `ZCODE_ACP_*` of this process reaches pi (`withoutBridgePlumbing`):
    // the relay strips its own, but the engine probe launches this adapter
    // directly, and pi's shell tools would read whatever is here.
    // process.env carries `string | undefined` values; children treat those as unset.
    const env = withoutBridgePlumbing(this.env) as Record<string, string>;
    if (mcpServers.length > 0) {
      env["ZCODE_ACP_PI_MCPS"] = JSON.stringify(mcpServers);
    }
    return { command: piPath, args, env };
  }

  private ensureAvailable(): Promise<void> {
    return this.withProbeChild(async (child) => {
      const payload = await child.request(
        { type: "get_available_models" },
        this.options.probeTimeoutMs ?? PROBE_TIMEOUT_MS,
      );
      if (modelsOf(payload).length === 0) {
        throw new acp.RequestError(-32000, NO_MODELS_HINT, { authMethods: PI_AUTH_METHODS });
      }
    });
  }

  /**
   * Run `op` against the warm probe child (spawned in this process's cwd),
   * keeping it alive as the warm child on success. The probe child runs
   * WITHOUT `--no-session` so it can be reused for a persistent first
   * session — a models-only probe persists nothing, so no stray session
   * file is created here.
   */
  private async withProbeChild(op: (child: PiRpcProcess) => Promise<void>): Promise<void> {
    if (!this.resolvePiBinary()) {
      throw new acp.RequestError(-32603, INSTALL_HINT);
    }
    if (this.warm?.alive) return;
    const cwd = process.cwd();
    const { child, spec } = this.spawnChild({ cwd, mcpServers: [] });
    try {
      await op(child);
    } catch (e) {
      await child.close().catch(() => undefined);
      if (e instanceof acp.RequestError) throw e;
      const tail = child.stderrTail();
      const text = `${errorText(e)}${tail ? ` — ${tail.trim()}` : ""}`;
      // pi 1.8.0 exits with its sign-in guidance on stderr when it has no
      // model to run with, instead of answering the probe at all.
      if (NO_MODELS_EXIT_PATTERN.test(tail)) {
        throw new acp.RequestError(-32000, `pi has no model available — ${tail.trim()}`, {
          authMethods: PI_AUTH_METHODS,
        });
      }
      if (/did not answer|pi exited/.test(text)) {
        throw new acp.RequestError(-32603, `pi did not answer the model probe: ${text}`);
      }
      throw new acp.RequestError(-32000, NO_MODELS_HINT, { authMethods: PI_AUTH_METHODS });
    }
    this.warm = child;
    this.warmSpec = spec;
    this.warmCwd = cwd;
    this.armWarmTimer();
  }

  private armWarmTimer(): void {
    this.clearWarmTimer();
    this.warmTimer = setTimeout(() => {
      void this.warm?.close().catch(() => undefined);
      this.warm = null;
      this.warmCwd = null;
    }, this.options.warmIdleMs ?? WARM_IDLE_MS);
  }

  private clearWarmTimer(): void {
    if (this.warmTimer) {
      clearTimeout(this.warmTimer);
      this.warmTimer = null;
    }
  }

  /** Take the warm child (with its spec) for a session/new in the same cwd. */
  private takeWarmChild(cwd: string): { child: PiRpcProcess; spec: PiLaunchSpec } | null {
    if (this.warm?.alive && this.warmCwd === cwd && this.warmSpec) {
      this.clearWarmTimer();
      const child = this.warm;
      const spec = this.warmSpec;
      this.warm = null;
      this.warmSpec = null;
      this.warmCwd = null;
      return { child, spec };
    }
    return null;
  }

  // ---------- session lifecycle ----------

  private async handleNewSession(
    params: acp.NewSessionRequest,
    client: unknown,
  ): Promise<acp.NewSessionResponse> {
    const cwd = requireAbsoluteCwd(params.cwd);
    const mcpServers = toPiMcps(params.mcpServers);
    // The warm child registered no MCP server, and pi has no RPC to add one:
    // it may serve only a session that declares none.
    const warm = mcpServers.length > 0 ? null : this.takeWarmChild(cwd);
    const spawned = warm ?? this.spawnChild({ cwd, mcpServers });
    try {
      if (warm) {
        // The warm child still sits in its probe session: switch to a fresh one.
        const switched = await spawned.child.request({ type: "new_session" }, COMMAND_TIMEOUT_MS);
        if (switched["cancelled"] === true) {
          throw new acp.RequestError(-32603, "pi canceled the new session");
        }
      }
      const session = await this.setupSession(spawned, cwd, client);
      log(`pi agent: session ${session.id} created in ${cwd}${warm ? " (warm child reused)" : ""}`);
      this.scheduleCommands(session);
      // `availableCommands` rides along next to the schema fields (the V1
      // face forwards it verbatim; strict clients ignore the extra key).
      return {
        sessionId: session.id,
        configOptions: this.currentConfigOptions(session),
        availableCommands: sessionCommands(session),
      } as acp.NewSessionResponse;
    } catch (e) {
      if (spawned.child.alive) await spawned.child.close().catch(() => undefined);
      throw e;
    }
  }

  private async handleLoadSession(
    params: acp.LoadSessionRequest,
    client: unknown,
  ): Promise<acp.LoadSessionResponse> {
    const cwd = requireAbsoluteCwd(params.cwd);
    // A session this process holds comes first: it is the truth even before
    // pi has written a file (pi writes none until the first message).
    const held = this.heldSession(params.sessionId, client);
    if (held) {
      await this.replayTo(client, held);
      this.scheduleCommands(held);
      return { configOptions: this.currentConfigOptions(held) };
    }
    const row = findSessionRow(params.sessionId, this.env, cwd);
    if (!row) {
      throw new acp.RequestError(-32602, `unknown session: ${params.sessionId}`);
    }
    const spawned = this.spawnChild({
      cwd,
      sessionFile: row.file,
      mcpServers: toPiMcps(params.mcpServers),
    });
    try {
      const session = await this.setupSession(spawned, row.cwd || cwd, client);
      await this.replayTo(client, session);
      this.scheduleCommands(session);
      return { configOptions: this.currentConfigOptions(session) };
    } catch (e) {
      if (spawned.child.alive) await spawned.child.close().catch(() => undefined);
      throw e;
    }
  }

  private async handleResumeSession(
    params: acp.ResumeSessionRequest,
    client: unknown,
  ): Promise<acp.ResumeSessionResponse> {
    const cwd = requireAbsoluteCwd(params.cwd);
    if (this.heldSession(params.sessionId, client)) {
      // ACP resume replays nothing: the joining connection gets the session as is.
      const session = this.sessions.get(params.sessionId)!;
      this.scheduleCommands(session);
      return { configOptions: this.currentConfigOptions(session) };
    }
    const row = findSessionRow(params.sessionId, this.env, cwd);
    if (!row) {
      throw new acp.RequestError(-32602, `unknown session: ${params.sessionId}`);
    }
    const spawned = this.spawnChild({
      cwd,
      sessionFile: row.file,
      mcpServers: toPiMcps(params.mcpServers),
    });
    try {
      const session = await this.setupSession(spawned, row.cwd || cwd, client);
      this.scheduleCommands(session);
      return { configOptions: this.currentConfigOptions(session) };
    } catch (e) {
      if (spawned.child.alive) await spawned.child.close().catch(() => undefined);
      throw e;
    }
  }

  /**
   * A session this process already holds, for a load or resume of its id: the
   * requesting connection joins the LIVE child. Spawning a second one would
   * close the first under a running turn and strand its prompts. The child
   * keeps the MCP servers it was spawned with — pi has no RPC to add one —
   * so the request's own list does not reach a held session.
   */
  private heldSession(sessionId: string, client: unknown): PiSession | undefined {
    const session = this.sessions.get(sessionId);
    if (!session || session.closed || !session.child.alive) return undefined;
    const holder = this.holderFor(client);
    if (holder) {
      holder.sessions.add(sessionId);
      session.holders.add(holder);
    }
    return session;
  }

  /**
   * Replay the whole conversation to the REQUESTING connection only, BEFORE
   * the load's response: the active branch of the session's entries, not
   * pi's working context (`get_messages` is the compaction projection;
   * `get_entries` keeps every entry).
   */
  private async replayTo(client: unknown, session: PiSession): Promise<void> {
    const holder = this.holderFor(client);
    if (!holder) return;
    const entries = await session.child.request({ type: "get_entries" }, COMMAND_TIMEOUT_MS);
    await this.emitReplay(holder, session.id, replayMessages(branchMessages(entries)));
  }

  /**
   * Shared session registration: state, models, thinking levels, commands,
   * event wiring. Zero models rejects with -32000 (auth required). A
   * previous child registered under the same session id is closed first —
   * two pi processes appending one .jsonl would corrupt the branch.
   */
  private async setupSession(
    spawned: { child: PiRpcProcess; spec: PiLaunchSpec },
    cwd: string,
    client: unknown,
  ): Promise<PiSession> {
    const { child, spec } = spawned;
    try {
      const state = await child.request({ type: "get_state" }, COMMAND_TIMEOUT_MS);
      const id = String(state["sessionId"] ?? "");
      if (!id) throw new acp.RequestError(-32603, "pi did not report a session id");
      const previous = this.sessions.get(id);
      if (previous && previous.child !== child) {
        // Its prompts end here, not with the child's exit: `closed` is what
        // tells the exit hook there is nothing left to answer.
        this.abandonPrompts(previous);
        previous.closed = true;
        this.detachSession(previous);
        await previous.child.close().catch(() => undefined);
      }
      const models = modelsOf(
        await child.request({ type: "get_available_models" }, COMMAND_TIMEOUT_MS),
      );
      if (models.length === 0) {
        throw new acp.RequestError(-32000, NO_MODELS_HINT, { authMethods: PI_AUTH_METHODS });
      }
      const levels = levelsOf(
        await child.request({ type: "get_available_thinking_levels" }, COMMAND_TIMEOUT_MS),
      );
      const commandsPayload = await child
        .request({ type: "get_commands" }, COMMAND_TIMEOUT_MS)
        .catch(() => ({ commands: [] }));
      const commands = buildAvailableCommands(commandsOf(commandsPayload));

      const session = {} as PiSession;
      session.id = id;
      session.cwd = cwd;
      session.child = child;
      session.spec = spec as unknown as PiRecord;
      session.mapper = new TurnMapper({
        configOptions: () => this.currentConfigOptions(session),
        cwd,
      });
      session.commands = commands;
      session.holders = new Set();
      session.queue = [];
      session.current = null;
      session.emitChain = Promise.resolve();
      session.eventChain = Promise.resolve();
      session.closed = false;
      session.allowedTools = new Set();
      session.models = models;
      session.levels = levels;
      session.level = typeof state["thinkingLevel"] === "string" ? state["thinkingLevel"] : "off";
      session.model = modelOfState(state);
      session.permissionAbort = null;
      session.commandTimers = new Set();
      session.runs = 0;
      session.dialogs = 0;
      (spec as unknown as { sessionRef?: PiSession }).sessionRef = session;
      this.sessions.set(id, session);
      const holder = this.holderFor(client);
      if (holder) {
        holder.sessions.add(id);
        session.holders.add(holder);
      }
      return session;
    } catch (e) {
      // Roll back the partial registration so the id stays usable.
      const partial = (spec as unknown as { sessionRef?: PiSession }).sessionRef;
      if (partial) this.detachSession(partial);
      throw e;
    }
  }

  private detachSession(session: PiSession): void {
    this.clearCommands(session);
    this.sessions.delete(session.id);
    for (const holder of session.holders) holder.sessions.delete(session.id);
    session.holders.clear();
  }

  /** A session leaving this process under a live turn: its prompts end `cancelled`, none is left hanging. */
  private abandonPrompts(session: PiSession): void {
    const entries = [...(session.current ? [session.current] : []), ...session.queue.splice(0)];
    session.current = null;
    for (const entry of entries) {
      if (entry.settled) continue;
      entry.settled = true;
      entry.resolve({ stopReason: "cancelled" });
    }
  }

  private handleListSessions(params: acp.ListSessionsRequest): acp.ListSessionsResponse {
    const rows = listSessions({ cwd: params.cwd ?? undefined, env: this.env });
    const offset = decodeCursor(params.cursor ?? undefined);
    const page = rows.slice(offset, offset + PAGE_SIZE);
    const nextCursor =
      offset + PAGE_SIZE < rows.length ? encodeCursor(offset + PAGE_SIZE) : undefined;
    return {
      sessions: page.map((row) => ({
        sessionId: row.sessionId,
        cwd: row.cwd,
        ...(row.title ? { title: row.title } : {}),
        updatedAt: row.updatedAt,
      })),
      ...(nextCursor ? { nextCursor } : {}),
    };
  }

  private async handleForkSession(
    params: acp.ForkSessionRequest,
    client: unknown,
  ): Promise<acp.ForkSessionResponse> {
    const row = findSessionRow(
      params.sessionId,
      this.env,
      params.cwd ? requireAbsoluteCwd(params.cwd) : undefined,
    );
    if (!row) {
      // pi writes no file for a session that ran no message: there is no branch to copy.
      const held = this.sessions.get(params.sessionId);
      if (held && !held.closed) {
        throw new acp.RequestError(-32602, "session has nothing to fork yet");
      }
      throw new acp.RequestError(-32602, `unknown session: ${params.sessionId}`);
    }
    const cwd = params.cwd ? requireAbsoluteCwd(params.cwd) : row.cwd;
    // A dedicated child on the SOURCE session; the clone command switches it
    // to the freshly created copy, which becomes this ACP session.
    const spawned = this.spawnChild({
      cwd,
      sessionFile: row.file,
      mcpServers: toPiMcps(params.mcpServers),
    });
    try {
      const entries = await spawned.child.request({ type: "get_entries" }, COMMAND_TIMEOUT_MS);
      const leafId = entries["leafId"];
      if (typeof leafId !== "string" || !leafId) {
        throw new acp.RequestError(-32602, "session has nothing to fork yet");
      }
      // `clone`, never `fork`: pi forks BEFORE a user entry and refuses any
      // other kind, so a conversation that ran a turn could not be forked at
      // all — and one whose leaf is a user entry lost that entry.
      const cloned = await spawned.child.request({ type: "clone" }, COMMAND_TIMEOUT_MS);
      if (cloned["cancelled"] === true) {
        throw new acp.RequestError(-32603, "pi canceled the fork");
      }
      const session = await this.setupSession(spawned, cwd, client);
      log(`pi agent: session ${params.sessionId} forked into ${session.id}`);
      this.scheduleCommands(session);
      return {
        sessionId: session.id,
        configOptions: this.currentConfigOptions(session),
        availableCommands: sessionCommands(session),
      } as acp.ForkSessionResponse;
    } catch (e) {
      if (spawned.child.alive) await spawned.child.close().catch(() => undefined);
      throw e;
    }
  }

  private async handleSetTitle(
    params: acp.SetSessionTitleRequest,
  ): Promise<acp.SetSessionTitleResponse> {
    const session = this.liveSession(params.sessionId);
    // pi normalizes names the same way (session-manager.js).
    const normalized = params.title.replace(/[\r\n]+/g, " ").trim();
    if (!normalized) {
      throw new acp.RequestError(-32602, "title must not be empty");
    }
    await session.child.request({ type: "set_session_name", name: normalized }, COMMAND_TIMEOUT_MS);
    session.title = normalized;
    return { title: normalized };
  }

  private async handleDeleteSession(
    params: acp.DeleteSessionRequest,
  ): Promise<acp.DeleteSessionResponse> {
    const session = this.sessions.get(params.sessionId);
    if (session) {
      this.abandonPrompts(session);
      session.closed = true;
      this.detachSession(session);
      await session.child.close().catch(() => undefined);
    }
    const row = findSessionRow(params.sessionId, this.env);
    if (row) await deleteSessionFile(row.file, this.env);
    return {}; // idempotent: an unknown id answers {}
  }

  // ---------- model / thinking controls ----------

  private async handleSetConfigOption(
    params: acp.SetSessionConfigOptionRequest,
  ): Promise<acp.SetSessionConfigOptionResponse> {
    const session = this.liveSession(params.sessionId);
    if (params.configId === "model") {
      const parsed = splitModelValue(String(params.value));
      if (!parsed) {
        throw new acp.RequestError(-32602, `invalid model value: ${String(params.value)}`);
      }
      await session.child.request(
        { type: "set_model", provider: parsed.provider, modelId: parsed.modelId },
        COMMAND_TIMEOUT_MS,
      );
      await this.refreshSelection(session);
      return { configOptions: this.currentConfigOptions(session) };
    }
    if (params.configId === "thinking") {
      await session.child.request(
        { type: "set_thinking_level", level: String(params.value) },
        COMMAND_TIMEOUT_MS,
      );
      // pi clamps to what the model supports: what is reported is pi's level, not the one asked for.
      await this.refreshSelection(session);
      return { configOptions: this.currentConfigOptions(session) };
    }
    throw new acp.RequestError(-32602, `unknown config option: ${params.configId}`);
  }

  /**
   * `set_mode` is the second thinking entry point the surface collapses
   * away: it maps onto the SAME control as `session/set_config_option`.
   */
  private async handleSetMode(params: acp.SetSessionModeRequest): Promise<void> {
    const session = this.liveSession(params.sessionId);
    await session.child.request(
      { type: "set_thinking_level", level: params.modeId },
      COMMAND_TIMEOUT_MS,
    );
    await this.refreshSelection(session);
  }

  /** Re-read state + levels after a model or thinking-level switch (either may have clamped). */
  private async refreshSelection(session: PiSession): Promise<void> {
    try {
      const state = await session.child.request({ type: "get_state" }, COMMAND_TIMEOUT_MS);
      session.model = modelOfState(state);
      session.level =
        typeof state["thinkingLevel"] === "string" ? state["thinkingLevel"] : session.level;
      const levels = levelsOf(
        await session.child.request({ type: "get_available_thinking_levels" }, COMMAND_TIMEOUT_MS),
      );
      if (levels.length > 0) session.levels = levels;
    } catch (e) {
      warn(`pi agent: refresh after model switch failed: ${errorText(e)}`);
    }
  }

  private currentConfigOptions(session: PiSession): PiConfigOption[] {
    return buildConfigOptions(session.models, session.model, session.levels, session.level);
  }

  private liveSession(sessionId: string): PiSession {
    const session = this.sessions.get(sessionId);
    if (!session || session.closed) {
      throw new acp.RequestError(-32002, `session is not active: ${sessionId}`);
    }
    return session;
  }

  // ---------- prompts ----------

  private handlePrompt(params: acp.PromptRequest): Promise<acp.PromptResponse> {
    const session = this.liveSession(params.sessionId);
    return new Promise<acp.PromptResponse>((resolve, reject) => {
      session.queue.push({
        blocks: params.prompt as Array<Record<string, unknown>>,
        resolve,
        reject,
        settled: false,
      });
      this.pump(session);
    });
  }

  /** Start the next queued prompt — exactly one pi `prompt` in flight. */
  private pump(session: PiSession): void {
    if (session.current || session.closed || session.queue.length === 0) return;
    const entry = session.queue.shift()!;
    session.current = entry;
    void this.runPrompt(session, entry);
  }

  private async runPrompt(session: PiSession, entry: QueuedPrompt): Promise<void> {
    const runsBefore = session.runs;
    try {
      const { text, images } = promptOf(entry.blocks);
      const compact = /^\/compact(?:\s+([\s\S]*))?$/.exec(text.trim());
      if (compact) {
        // pi's own compaction; the rest of the line is its instruction.
        const instructions = compact[1]?.trim();
        await session.child.request(
          { type: "compact", ...(instructions ? { customInstructions: instructions } : {}) },
          COMPACT_TIMEOUT_MS,
        );
        // The outcome is the compaction events' notices, already on their way.
        await session.eventChain;
        await this.finishPrompt(session, entry, { stopReason: "end_turn" });
        return;
      }
      let handled: boolean;
      try {
        const response = await session.child.request(
          {
            type: "prompt",
            message: text,
            ...(images.length > 0 ? { images } : {}),
          },
          this.options.promptAcceptTimeoutMs ?? PROMPT_ACCEPT_TIMEOUT_MS,
        );
        handled = response["disposition"] === "handled";
      } catch (e) {
        // An extension dialog still open past the accept window: the command
        // waits on it inside pi, so the prompt waits too.
        if (!(session.dialogs > 0 && /did not answer prompt within/.test(errorText(e)))) throw e;
        while (session.dialogs > 0 && !entry.settled) await session.eventChain;
        handled = true;
      }
      // Otherwise the turn settles at agent_settled only.
      if (handled) await this.settleHandled(session, entry, runsBefore);
    } catch (e) {
      if (entry.cancelled) {
        // The user cancelled; pi reporting the aborted command as failed is not one.
        await session.eventChain;
        if (!entry.settled) await this.finishPrompt(session, entry, { stopReason: "cancelled" });
        return;
      }
      await this.failPrompt(session, entry, errorText(e));
    }
  }

  /**
   * An extension command answered the prompt `handled`. `disposition`
   * describes the submitted prompt only (docs/rpc-commands.md): the handler
   * may have started a run (`ctx.sendUserMessage`), which streams and
   * settles at agent_settled like any turn — so the entry closes now only
   * while pi is idle.
   */
  private async settleHandled(
    session: PiSession,
    entry: QueuedPrompt,
    runsBefore: number,
  ): Promise<void> {
    await session.eventChain;
    if (entry.settled) return;
    if (entry.cancelled) {
      await this.finishPrompt(session, entry, { stopReason: "cancelled" });
      return;
    }
    // A run is up, or settled already inside the wait above.
    if (session.runs !== runsBefore) return;
    const state = await session.child.request({ type: "get_state" }, COMMAND_TIMEOUT_MS);
    if (state["isStreaming"] === true) return;
    await session.eventChain;
    if (!entry.settled) await this.finishPrompt(session, entry, { stopReason: "end_turn" });
  }

  /** ONLY agent_settled ends a turn. */
  private async settleTurn(session: PiSession, event: PiRecord): Promise<void> {
    const entry = session.current;
    if (!entry || entry.settled) return;
    if (event["aborted"] === true || entry.cancelled) {
      await this.finishPrompt(session, entry, { stopReason: "cancelled" });
      return;
    }
    const failed = session.mapper.errorText();
    if (failed) {
      await this.failPrompt(session, entry, failed);
      return;
    }
    await this.finishPrompt(session, entry, { stopReason: "end_turn" });
  }

  /** Flush the emit chain, THEN resolve — no update of the turn after its response. */
  private async finishPrompt(
    session: PiSession,
    entry: QueuedPrompt,
    result: { stopReason: string },
  ): Promise<void> {
    entry.settled = true;
    if (session.current === entry) session.current = null;
    await session.emitChain;
    entry.resolve(result as acp.PromptResponse);
    this.pump(session);
  }

  /**
   * A failed run: a visible error notice first, then the rejection —
   * credential-shaped errors reject with -32000 so clients can offer login.
   */
  private async failPrompt(session: PiSession, entry: QueuedPrompt, text: string): Promise<void> {
    entry.settled = true;
    if (session.current === entry) session.current = null;
    await this.emitUpdate(session, noticeUpdate("error", "pi failed", text));
    await session.emitChain;
    if (AUTH_ERROR_PATTERN.test(text)) {
      entry.reject(new acp.RequestError(-32000, text, { authMethods: PI_AUTH_METHODS }));
    } else {
      entry.reject(new acp.RequestError(-32603, text));
    }
    this.pump(session);
  }

  private async handleCancel(params: acp.CancelNotification): Promise<void> {
    const session = this.sessions.get(params.sessionId);
    if (!session || session.closed) return;
    // What fails or settles from here on reads as the user's cancel, never
    // as a failed prompt.
    if (session.current) session.current.cancelled = true;
    // Drop the adapter's queue: each waiting prompt resolves cancelled.
    for (const entry of session.queue.splice(0)) {
      entry.settled = true;
      entry.resolve({ stopReason: "cancelled" });
    }
    // An open extension dialog closes as a denial: its `$/cancel_request`
    // reaches the clients, and pi must not wait on an answer that cannot come.
    session.permissionAbort?.abort();
    // pi-side: clear the queue first, then abort the run (docs recommend
    // clear_queue before abort to emulate Esc).
    session.child.write({ type: "clear_queue" });
    session.child.write({ type: "abort" });
  }

  // ---------- events in ----------

  private noteChildEvent(spec: PiLaunchSpec, event: PiRecord): void {
    const session = sessionRefOf(spec);
    if (!session || session.closed) return;
    // Serialize: async mapping (pre/post edit file reads) must keep event
    // order, and one failing handler must not break the chain.
    session.eventChain = session.eventChain
      .then(() => this.handleSessionEvent(session, event))
      .catch((e) => {
        warn(`pi agent: event handling failed: ${errorText(e)}`);
      });
  }

  private async handleSessionEvent(session: PiSession, event: PiRecord): Promise<void> {
    // Keep the selection cache fresh BEFORE the mapper rebuilds options.
    if (event["type"] === "agent_start") session.runs += 1;
    if (event["type"] === "thinking_level_changed" && typeof event["level"] === "string") {
      session.level = event["level"];
    }
    if (event["type"] === "session_info_changed" && typeof event["name"] === "string") {
      session.title = event["name"];
    }
    const updates = await session.mapper.onEvent(event);
    for (const update of updates) {
      await this.emitUpdate(session, update);
    }
    if (event["type"] === "agent_settled") {
      await this.settleTurn(session, event);
    }
  }

  // ---------- extension UI ----------

  private noteChildExtensionUi(spec: PiLaunchSpec, request: PiRecord): void {
    const session = sessionRefOf(spec);
    const id = typeof request["id"] === "string" ? request["id"] : undefined;
    if (!session || session.closed) {
      // Unknown session: cancel the dialog so pi never blocks on it.
      const orphan = childRefOf(spec);
      if (id !== undefined) {
        orphan?.write({ type: "extension_ui_response", id, cancelled: true });
      }
      return;
    }
    // pi drains its event stream before the gate's tool_call fires, so the
    // ask must be handled in the SAME serialized chain as the events it
    // follows — the toolName lookup reads `tool_execution_start` state.
    session.eventChain = session.eventChain
      .then(() => this.handleExtensionUi(session, request))
      .catch((e) => {
        warn(`pi agent: extension UI handling failed: ${errorText(e)}`);
      });
  }

  private async handleExtensionUi(session: PiSession, request: PiRecord): Promise<void> {
    const id = String(request["id"] ?? "");
    switch (request["method"]) {
      case "confirm":
        await this.handleConfirm(session, id, request);
        return;
      case "select":
        await this.handleSelect(session, id, request);
        return;
      case "input":
      case "editor": {
        await this.emitUpdate(
          session,
          noticeUpdate(
            "info",
            String(request["title"] ?? "pi asked a question"),
            "This question cannot be asked over ACP; it was cancelled.",
          ),
        );
        session.child.write({ type: "extension_ui_response", id, cancelled: true });
        return;
      }
      case "notify": {
        await this.emitUpdate(
          session,
          noticeUpdate(String(request["notifyType"] ?? "info"), String(request["message"] ?? "")),
        );
        return;
      }
      default:
        // setStatus / setWidget / setTitle / set_editor_text have no ACP face.
        return;
    }
  }

  private async handleConfirm(session: PiSession, id: string, request: PiRecord): Promise<void> {
    const message = String(request["message"] ?? "");
    const title = String(request["title"] ?? "Allow tool?");
    const match = /tool call: (\S+)/.exec(message);
    // tool_execution_start fires BEFORE the gate's tool_call, so the id
    // resolves to the tool name even though the confirm text is ours.
    const named = match ? session.mapper.toolNameOf(match[1]!) : undefined;
    const toolName = named ?? "other";
    if (named && session.allowedTools.has(named)) {
      // "Allow for this session": answer without disturbing the client.
      session.child.write({ type: "extension_ui_response", id, confirmed: true });
      return;
    }
    const holders = [...session.holders];
    if (holders.length === 0) {
      // Nobody can answer: deny so the run does not hang on a dialog.
      session.child.write({ type: "extension_ui_response", id, confirmed: false });
      return;
    }
    const abort = new AbortController();
    session.permissionAbort = abort;
    session.dialogs += 1;
    try {
      const optionId = await askPermission(
        holders,
        {
          sessionId: session.id,
          toolCall: {
            toolCallId: `pi-ui-${id}`,
            kind: toolKind(toolName),
            title,
            rawInput: { tool: toolName, detail: message },
          },
          options: PERMISSION_OPTIONS,
        },
        abort.signal,
      );
      // Only a NAMED tool is remembered: on the "other" bucket one "always"
      // would approve every later unresolvable dialog of the session.
      if (optionId === "allow_always" && named) session.allowedTools.add(named);
      session.child.write({
        type: "extension_ui_response",
        id,
        confirmed: optionId === "allow" || optionId === "allow_always",
      });
    } catch {
      session.child.write({ type: "extension_ui_response", id, confirmed: false });
    } finally {
      // Cancel the losing connections' requests ($/cancel_request).
      abort.abort();
      if (session.permissionAbort === abort) session.permissionAbort = null;
      session.dialogs -= 1;
    }
  }

  private async handleSelect(session: PiSession, id: string, request: PiRecord): Promise<void> {
    const options = Array.isArray(request["options"]) ? request["options"] : [];
    const labels = options.map((option) => String(option));
    const holders = [...session.holders];
    if (holders.length === 0) {
      session.child.write({ type: "extension_ui_response", id, cancelled: true });
      return;
    }
    const abort = new AbortController();
    session.permissionAbort = abort;
    session.dialogs += 1;
    try {
      const optionId = await askPermission(
        holders,
        {
          sessionId: session.id,
          toolCall: {
            toolCallId: `pi-ui-${id}`,
            kind: "other",
            title: String(request["title"] ?? "pi asked"),
            rawInput: { method: "select", detail: labels.join(", ") },
          },
          options: labels.map((label, index) => ({
            optionId: `choice-${index}`,
            name: label,
            kind: "allow_once",
          })),
        },
        abort.signal,
      );
      const index = optionId ? Number(optionId.replace("choice-", "")) : -1;
      if (index >= 0 && index < labels.length) {
        session.child.write({ type: "extension_ui_response", id, value: labels[index] });
      } else {
        session.child.write({ type: "extension_ui_response", id, cancelled: true });
      }
    } catch {
      session.child.write({ type: "extension_ui_response", id, cancelled: true });
    } finally {
      abort.abort();
      if (session.permissionAbort === abort) session.permissionAbort = null;
      session.dialogs -= 1;
    }
  }

  // ---------- emission ----------

  /** Fan one update out to every holder, serialized per session. */
  private emitUpdate(session: PiSession, update: AcpUpdate): Promise<void> {
    const fanout = async () => {
      for (const holder of [...session.holders]) {
        try {
          await holder.connection.client.notify("session/update", {
            sessionId: session.id,
            update,
          });
        } catch (e) {
          warn(`pi agent: notify failed: ${errorText(e)}`);
        }
      }
    };
    const run = session.emitChain.then(fanout, fanout);
    session.emitChain = run;
    return run;
  }

  /** Replay chain for one requesting connection (session/load). */
  private emitReplay(holder: Holder, sessionId: string, updates: AcpUpdate[]): Promise<void> {
    let chain = Promise.resolve();
    for (const update of updates) {
      chain = chain.then(async () => {
        try {
          await holder.connection.client.notify("session/update", { sessionId, update });
        } catch (e) {
          warn(`pi agent: replay notify failed: ${errorText(e)}`);
        }
      });
    }
    return chain;
  }

  /**
   * Announce the command list through `available_commands_update` — the
   * channel clients build their `/` menu from (a relay answers its own
   * `session/new` with an empty `availableCommands`, so the result field is
   * not enough). Timed, never inline: the notification must land after the
   * response has gone out (see COMMANDS_DELAYS_MS).
   */
  private scheduleCommands(session: PiSession): void {
    this.clearCommands(session);
    for (const delay of COMMANDS_DELAYS_MS) {
      const timer = setTimeout(() => {
        session.commandTimers.delete(timer);
        void this.emitUpdate(session, {
          sessionUpdate: "available_commands_update",
          availableCommands: session.commands,
        });
      }, delay);
      session.commandTimers.add(timer);
    }
  }

  private clearCommands(session: PiSession): void {
    for (const timer of session.commandTimers) clearTimeout(timer);
    session.commandTimers.clear();
  }

  // ---------- child lifecycle hooks ----------

  private noteChildExit(spec: PiLaunchSpec, reason: string): void {
    const session = sessionRefOf(spec);
    if (!session) return;
    if (session.closed || this.shuttingDown) return;
    session.closed = true;
    this.detachSession(session);
    // An open dialog has nobody left to answer for it: the clients' prompts close.
    session.permissionAbort?.abort();
    const tail = session.child.stderrTail();
    const message = `pi exited: ${reason}${tail ? ` — ${tail}` : ""}`;
    const entries = [...(session.current ? [session.current] : []), ...session.queue.splice(0)];
    session.current = null;
    for (const entry of entries) {
      if (entry.settled) continue;
      entry.settled = true;
      entry.reject(new acp.RequestError(-32603, message));
    }
  }
}

// ---------- module-level helpers (pure) ----------

/** The session a child's hooks resolve through (attached at registration). */
function sessionRefOf(spec: PiLaunchSpec): PiSession | undefined {
  return (spec as unknown as { sessionRef?: PiSession }).sessionRef;
}

/** The child its hooks resolve through (attached at spawn). */
function childRefOf(spec: PiLaunchSpec): PiRpcProcess | undefined {
  return (spec as unknown as { childRef?: PiRpcProcess }).childRef;
}

function sessionCommands(session: PiSession): PiCommand[] {
  return session.commands;
}

function requireAbsoluteCwd(cwd: string): string {
  if (!path.isAbsolute(cwd)) {
    throw new acp.RequestError(-32602, `cwd must be an absolute path: ${cwd}`);
  }
  return cwd;
}

function modelOfState(state: PiRecord): { provider: string; id: string } | undefined {
  const model = state["model"] as Record<string, unknown> | undefined;
  if (!model || typeof model["provider"] !== "string" || typeof model["id"] !== "string") {
    return undefined;
  }
  return { provider: model["provider"], id: model["id"] };
}

function levelsOf(payload: PiRecord): string[] {
  const levels = payload["levels"];
  return Array.isArray(levels) ? levels.map((level) => String(level)) : [];
}

function commandsOf(payload: PiRecord): PiCommandSource[] {
  const commands = payload["commands"];
  if (!Array.isArray(commands)) return [];
  return commands.flatMap((command) => {
    const record = (command ?? {}) as Record<string, unknown>;
    if (typeof record["name"] !== "string") return [];
    return [
      {
        name: record["name"],
        ...(typeof record["description"] === "string"
          ? { description: record["description"] }
          : {}),
      },
    ];
  });
}

function noticeUpdate(severity: string, title: string, description?: string): AcpUpdate {
  return {
    sessionUpdate: "notice",
    severity,
    title,
    ...(description ? { description } : {}),
  };
}

/** ACP prompt blocks → pi message text + images. */
function promptOf(blocks: Array<Record<string, unknown>>): {
  text: string;
  images: Array<Record<string, unknown>>;
} {
  const texts: string[] = [];
  const images: Array<Record<string, unknown>> = [];
  for (const block of blocks) {
    switch (block["type"]) {
      case "text":
        if (typeof block["text"] === "string") texts.push(block["text"]);
        break;
      case "image":
        images.push({
          type: "image",
          data: String(block["data"] ?? ""),
          mimeType: typeof block["mimeType"] === "string" ? block["mimeType"] : "image/png",
        });
        break;
      default:
        // resource / resource_link / audio: pi has no face for them.
        log(`pi agent: prompt block of type ${String(block["type"])} dropped`);
        break;
    }
  }
  return { text: texts.join("\n"), images };
}

/**
 * ACP v1 mcpServers → the pi entries the bridge extension registers. SSE is
 * dropped (pi rejects the transport); stdio env and http headers become the
 * plain records pi's mcp.json uses.
 */
export function toPiMcps(servers: acp.McpServer[] | undefined): PiRecord[] {
  const out: PiRecord[] = [];
  for (const server of servers ?? []) {
    const record = server as unknown as Record<string, unknown>;
    const name = String(record["name"] ?? "mcp");
    if (record["type"] === "sse") {
      warn(`pi agent: MCP server ${name} uses SSE, which pi does not support — skipped`);
      continue;
    }
    if (typeof record["command"] === "string") {
      out.push({
        name,
        command: record["command"],
        ...(Array.isArray(record["args"]) ? { args: record["args"] } : {}),
        ...(Array.isArray(record["env"]) ? { env: nameValuePairs(record["env"]) } : {}),
        ...(typeof record["cwd"] === "string" ? { cwd: record["cwd"] } : {}),
      });
      continue;
    }
    if (typeof record["url"] === "string") {
      out.push({
        name,
        url: record["url"],
        ...(Array.isArray(record["headers"]) ? { headers: nameValuePairs(record["headers"]) } : {}),
      });
      continue;
    }
    warn(`pi agent: MCP server ${name} has neither command nor url — skipped`);
  }
  return out;
}

function nameValuePairs(pairs: unknown[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const pair of pairs) {
    const record = (pair ?? {}) as Record<string, unknown>;
    if (typeof record["name"] === "string") {
      out[record["name"]] = typeof record["value"] === "string" ? record["value"] : "";
    }
  }
  return out;
}

/**
 * Ask every holder for permission; the FIRST answer wins, the losers are
 * cancelled through their `cancellationSignal` (the SDK sends
 * `$/cancel_request`). Resolves the selected optionId, or undefined for a
 * cancelled outcome / every holder failing. `cancel` is the session's own
 * way out (`session/cancel`, the child's exit): it denies the ask at once —
 * `stopWaitingOnCancel` rejects locally, and the SDK drops the client's late
 * answer.
 */
function askPermission(
  holders: Holder[],
  params: acp.RequestPermissionRequest,
  cancel?: AbortSignal,
): Promise<string | undefined> {
  return new Promise((resolve) => {
    let settled = false;
    let waiting = holders.length;
    const controllers: AbortController[] = [];
    const done = (value: string | undefined) => {
      if (settled) return;
      settled = true;
      cancel?.removeEventListener("abort", onCancel);
      for (const controller of controllers) controller.abort();
      resolve(value);
    };
    const onCancel = () => done(undefined);
    cancel?.addEventListener("abort", onCancel, { once: true });
    for (const holder of holders) {
      const controller = new AbortController();
      controllers.push(controller);
      holder.connection.client
        .request("session/request_permission", params, {
          cancellationSignal: controller.signal,
          stopWaitingOnCancel: true,
        })
        .then((response) => {
          const outcome = (response as { outcome?: { outcome?: string; optionId?: string } })
            ?.outcome;
          done(outcome?.outcome === "selected" ? outcome.optionId : undefined);
        })
        .catch(() => {
          // A cancelled loser is routine; only the LAST rejection resolves.
          waiting--;
          if (waiting === 0) done(undefined);
        });
    }
    if (cancel?.aborted) onCancel();
  });
}

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

function encodeCursor(offset: number): string {
  return Buffer.from(String(offset), "utf8").toString("base64url");
}

function decodeCursor(cursor: string | undefined): number {
  if (!cursor) return 0;
  try {
    const value = Number(Buffer.from(cursor, "base64url").toString("utf8"));
    return Number.isInteger(value) && value >= 0 ? value : 0;
  } catch {
    return 0;
  }
}
