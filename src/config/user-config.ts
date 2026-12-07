/**
 * Global user configuration (~/.config/zcode-acp/config.json).
 *
 * The file is the AUTHORITATIVE source for user preferences that must not
 * depend on how a process was launched: the hub daemon is idle-exited and
 * re-spawned by whichever bridge needs it next, so its birth env rotates
 * between GUI-launched editors (no shell rc vars) and interactive shells.
 * Every read is live (no cache) — editing the file takes effect on the next
 * use (e.g. the next remote incubation) without restarting the hub.
 *
 * Precedence everywhere: config file > environment variable > built-in
 * default. Env vars remain fully supported as a fallback for setups without
 * a file and for one-off/test overrides of unspecified fields.
 *
 * Per-process plumbing (ZCODE_ACP_REMOTE_ORIGIN, _PIN_CWD,
 * ZCODE_ACP_RESUME_SESSION) is deliberately NOT file-configurable — those
 * carry per-request/per-role state, not user preference. Bootstrap-time
 * variables (ZCODE_BIN, ZCODE_NODE, ZCODE_HOME, ZCODE_PROVIDER, …) are
 * resolved once at startup and stay env-only for the same reason.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

// Local copy of utils.warn: importing it here would close a cycle once
// utils.isDebug reads the merged debug flag (utils → settings → user-config
// → utils). ESLint has no no-cycle rule — the graph stays acyclic by hand.
//
// Warn-once dedup, keyed by message: the loader sits on hot paths (log(),
// messages()), so an invalid field must not re-warn on every read. A NEW
// mistake (different message) still warns; the paths embedded in the
// messages keep per-file tests independent.
const warnedOnce = new Set<string>();
function warn(msg: string): void {
  if (warnedOnce.has(msg)) return;
  warnedOnce.add(msg);
  process.stderr.write(`[zcode-acp] ${msg}\n`);
}

/**
 * Expand a leading `~`/`~/` to the user's home dir. Users naturally write
 * paths in shell terms; `~` is home-relative (cwd-independent), unlike other
 * relative spellings, so it is unambiguous to accept. `~otheruser/…` stays
 * untouched (only the current user's home is knowable without a lookup).
 */
export function expandHomePath(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return path.join(homedir(), p.slice(2));
  return p;
}

/** Terminal incubation preferences for remote session-create (ADR-0016). */
export interface TerminalPrefs {
  /** false → remote session-create stays headless (no visible window). */
  enabled?: boolean;
  /**
   * Ordered terminal preference list — the hub tries them in order (a launch
   * failure or a window that never registers moves down the list) and only
   * goes headless once every entry failed. Names resolve like `app`.
   */
  terminals?: string[];
  /** Terminal app name (Terminal, iTerm, wezterm, kitty, alacritty, ghostty, …). */
  app?: string;
  /** Shell command template; `{script}` is replaced with the quoted script path. */
  command?: string;
}

/** The `remote` section of the user config file. */
export interface RemoteUserConfig {
  enabled?: boolean;
  token?: string;
  hubPort?: number;
  hubHost?: string;
  bridgePort?: number;
  /**
   * Absolute path of a web-client build (`dist/`) for the hub to serve
   * same-origin (empty/unset = static hosting off). A leading `~`/`~/` is
   * expanded to the home dir; anything else relative is rejected — the hub
   * daemon's cwd is unpredictable, so it would resolve differently per spawn.
   */
  webDir?: string;
  /**
   * Directory roots under which remote clients may start NEW sessions in any
   * subdirectory (union with the known-project list). Empty/unset = the known
   * list alone stays the whitelist. Same `~` expansion and absolute-only
   * rules as webDir.
   */
  projectRoots?: string[];
  terminal?: TerminalPrefs;
  /**
   * Remote Terminal execution (app ADR-0011): manual command wiring from
   * remote clients into the desktop workbench's session terminal. Default
   * false — an explicit opt-in, because while it is on a token holder can
   * execute arbitrary commands on the machine (outside the agent sandbox).
   */
  exec?: RemoteExecUserConfig;
}

/** The `remote.exec` sub-section of the user config file. */
export interface RemoteExecUserConfig {
  enabled?: boolean;
}

/** The `quota` section of the user config file. */
export interface QuotaUserConfig {
  /**
   * Wait out quota exhaustion and continue automatically (default true):
   * /auto goal loops re-enter rounds after the usage cap resets, and
   * quota-stopped workflow runs are resumed from the journal. Set false to
   * restore the old pause-and-wait-for-a-human behavior.
   */
  autoResume?: boolean;
  /** Ollama Cloud API key for the `zcode-acp quota` card (cloud.ollama.ai). */
  ollamaApiKey?: string;
  /** Opencode Go workspace id (`wrk_…`) — see the quota CLI docs. */
  opencodeGoWorkspaceId?: string;
  /** Opencode Go `auth` cookie value (`Fe26.2**…`). */
  opencodeGoAuthCookie?: string;
  /** Opencode Go `__Host-console_session` cookie value (`st_…`) — required
   *  since the 2026-09 console migration (the API 401s the auth cookie alone). */
  opencodeGoSessionToken?: string;
  /** Opencode Go API key (`oc_sk_…`, opencode.ai Console → Keys) — the
   *  cookie-free fallback source: used when the cookie triple is absent or
   *  rejected (integer-percent precision via `/zen/go/v1/usage`). */
  opencodeGoApiKey?: string;
}

/** The `session` section: session defaults and output preferences. */
export interface SessionUserConfig {
  /** Mode a new session starts in (plan/build/edit/guarded/yolo/auto — the backend's own modes). */
  mode?: string;
  /** Show successful turn-end status as assistant text (default true). */
  showCompletionStatus?: boolean;
  /**
   * Pin a new session to the model its `session/new` menu advertised before
   * the backend session existed (default true). Without the pin, the backend
   * starts the session on its own default (e.g. the desktop's active account
   * family), which can differ from the advertised `currentValue` — and an ACP
   * client that skipped its model switch on equality then runs the wrong
   * model. Set false to restore the inherit-the-backend-default behavior.
   */
  pinDefaultModel?: boolean;
  /**
   * The model new sessions start on, and the fallback when a session's own
   * model is no longer usable. Any spelling the model switch accepts:
   * `providerId\modelId`, `providerId/modelId`, or a bare modelId when it
   * names exactly one model. Unset = the newest model of the first official
   * plan. A value naming a model that is switched off or unknown is ignored
   * (never forced), so the automatic choice applies instead.
   */
  defaultModel?: string;
  /**
   * The thought level a NEW session starts on, in the model's own vocabulary
   * (`low`/`high`/`max`, `enabled`/`off`, …). A level the session's model does
   * not offer is ignored (never forced) — the model's own default applies
   * instead. Unset = each model's own default.
   */
  defaultThoughtLevel?: string;
}

/** The `autoCompact` section: threshold-based context compaction. */
export interface AutoCompactUserConfig {
  /** Absolute token count that triggers compaction after a turn (0/unset = disabled). */
  threshold?: number;
}

/** The `goal` section: bridge-driven goal/auto loop knobs. */
export interface GoalUserConfig {
  /** Hard round budget before a pause (default 100). */
  maxTurns?: number;
  /** "backend" restores the legacy backend goal mode; anything else uses the bridge loop. */
  mode?: "backend";
}

/** The `interaction` section: server→client request behavior. */
export interface InteractionUserConfig {
  /** Wait cap in ms for permission/elicitation requests (0 = wait forever). */
  timeoutMs?: number;
}

/** The `tui` section: Martty TUI presentation preferences. */
export interface TuiUserConfig {
  /**
   * Composer-dock segment filter for the TUI's stats view (martty's
   * `DSH_TUI_STATS` vocabulary): comma-separated segment ids in render
   * order — `tokens`, `context`, `counts`, `cache`, `time`, `speed`.
   * `all` spells the full dock out; `none`/`off`/empty hides every
   * segment; unset keeps the full dock. File-configured so hub-incubated
   * TUI windows (whose shell inherits launchd's env, not the user's
   * shell) see the same dock as a direct `zcode-acp` launch.
   */
  stats?: string;
}

/** The `sandbox` section: global Seatbelt arming switch (path grants live in the global sandbox.json). */
export interface SandboxUserConfig {
  /** true = arm the sandbox globally (same as ZCODE_ACP_SANDBOX=1). */
  enabled?: boolean;
  /**
   * Milliseconds a sandbox ask waits inside an unattended context (goal-loop
   * round, workflow-run parent session) before ending no-decision so the
   * chain keeps moving. 0 = wait forever even unattended. Allow/deny content
   * lives in the machine-global sandbox.json — this is pacing, not content.
   */
  unattendedAskTimeoutMs?: number;
}

/** The `relay` sub-section of `push`: static-IP proxy for the WeCom API. */
export interface PushRelayUserConfig {
  /** Base URL — the push client calls `${url}/cgi-bin/…` through it. */
  url?: string;
  /** Shared secret sent as `x-relay-token` on every relayed call. */
  token?: string;
}

/** The `notify` sub-section of `push`: per-kind settled-event switches. */
export interface PushNotifyUserConfig {
  turn?: boolean;
  goal?: boolean;
  run?: boolean;
  task?: boolean;
  compact?: boolean;
  /** Pending interaction asks (permission/question): zero-client push + unanswered watchdog. */
  ask?: boolean;
  /** Workflow stage transitions (phase entered / node failed): mid-run digest push. */
  workflowStage?: boolean;
  /** Quota threshold warnings (5h/weekly windows at 60/80/90/95/98/exhausted). */
  quota?: boolean;
  /** Remote Terminal turn completion (app ADR-0011): fired by the hub relay. */
  terminal?: boolean;
}

/** The `push` section: offline WeCom notifications (push-backend-requirements §8). */
export interface PushUserConfig {
  /** true = push ACTIVE once credentials are complete (default false). */
  enabled?: boolean;
  corpId?: string;
  agentId?: number;
  secret?: string;
  /** WeCom message recipient (user id, "@all", or a |-joined list). Default "@all". */
  toUser?: string;
  /** "minimal" strips business strings from bodies (content transits Tencent). */
  contentDetail?: "full" | "minimal";
  /** Settled-push quiet window in ms after a user prompt/cancel (0 = always push). */
  quietMs?: number;
  /** Unanswered-ask watchdog delay in ms (0 = push at dispatch time; default 120s). */
  askDelayMs?: number;
  /** Same watchdog for permission asks — a blocked tool call (default 15s). */
  permissionAskDelayMs?: number;
  relay?: PushRelayUserConfig;
  notify?: PushNotifyUserConfig;
}

/** The `workflow` section: dynamic-workflow gate override (the App settings toggle). */
export interface WorkflowUserConfig {
  /**
   * Local override of the dynamic-workflow remote gate. Domain mirrors upstream
   * `ZCODE_DYNAMIC_WORKFLOW_MODE` (shared/dynamic-workflow-feature.ts); absent
   * = follow the remote verdict. Written via PUT /settings/workflow-gate.
   */
  mode?: "disabled" | "onDemand" | "alwaysOn";
}

/** The `subagents` section: Agent-tool background posture (4.0+ backends). */
export interface SubagentsUserConfig {
  /**
   * Whether Agent calls put subagents in the background by default (4.0's
   * own default — results arrive via follow-up turns the bridge now runs
   * inside the still-open prompt). Absent = follow the backend generation's
   * default (true on >= 4.0.0 bundles). Only sendable on >= 4.0.0: older
   * strict schemas reject the preferences key, so an explicit value on an
   * older bundle is warned about and ignored.
   */
  alwaysBackground?: boolean;
}

/** The `delete` section: destructive-delete opt-ins. */
export interface DeleteUserConfig {
  /**
   * true = the remote delete endpoints may PHYSICALLY delete session bytes
   * through the upstream v4 deletion face (3.18+ `storage/sessionData/
   * deletionPreview|Execute`) when a request asks for `{"purge": true}`.
   * Default false — a delete stays a reversible list-hide and the request
   * flag alone never purges (a stolen token must not be able to destroy
   * bytes). Machine-level arming: the per-request opt-in comes from the App.
   */
  purge?: boolean;
}

/** The `memory` section: ZCode Project Memory (auto MEMORY.md recall/save). */
export interface MemoryUserConfig {
  /**
   * true = tell the backend `memoryEnabled: true` in the runtime-preferences
   * handshake, so sessions load the auto-memory (MEMORY.md + the memory
   * directory) the way desktop-app sessions do. Default false — the desktop
   * host's own answer gates this feature, and an editor bridge opting in
   * uninvited would change every session's prompt shape.
   */
  enabled?: boolean;
}

/** One launchable ACP v1 stdio agent (`backends` section, ADR-0040). */
export interface BackendSpawnUserConfig {
  /** Executable, resolved through the bridge's PATH — never a shell command. */
  command: string;
  /** Argv handed to the executable verbatim (no shell expansion). */
  args?: string[];
  /** Extra environment for the agent process, on top of the bridge's own. */
  env?: Record<string, string>;
}

/** A user-declared engine, addressable as `custom:<id>`. */
export interface CustomBackendUserConfig extends BackendSpawnUserConfig {
  id: string;
  /** Display name; defaults to the id. */
  label?: string;
}

/** The `backends` section: engine profiles for the generic ACP relay. */
export interface BackendsUserConfig {
  /** Overrides the built-in `antigravity` launcher (default `agy acp`). */
  antigravity?: BackendSpawnUserConfig;
  /** Overrides the built-in `dsh` launcher (default `dsh --profile acp`). */
  dsh?: BackendSpawnUserConfig;
  custom?: CustomBackendUserConfig[];
}

/** The built-ins whose launcher the `backends` section may override. */
const OVERRIDABLE_BUILTINS = ["antigravity", "dsh"] as const;

export interface UserConfig {
  remote?: RemoteUserConfig;
  quota?: QuotaUserConfig;
  /** Language of user-facing bridge strings ("zh" | "en"). */
  lang?: "zh" | "en";
  /** Verbose diagnostic logging (same as ZCODE_ACP_DEBUG=1). */
  debug?: boolean;
  session?: SessionUserConfig;
  autoCompact?: AutoCompactUserConfig;
  goal?: GoalUserConfig;
  interaction?: InteractionUserConfig;
  sandbox?: SandboxUserConfig;
  tui?: TuiUserConfig;
  push?: PushUserConfig;
  workflow?: WorkflowUserConfig;
  subagents?: SubagentsUserConfig;
  delete?: DeleteUserConfig;
  memory?: MemoryUserConfig;
  backends?: BackendsUserConfig;
}

/** Resolve the config file path: $XDG_CONFIG_HOME/zcode-acp or ~/.config/zcode-acp. */
export function userConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const base = (env.XDG_CONFIG_HOME ?? "").trim() || path.join(homedir(), ".config");
  return path.join(base, "zcode-acp", "config.json");
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** The session modes the backend's own mode select offers (mirrors CONFIG_META).
 * `guarded` is new in 3.15.1; `auto` stays accepted (wire-valid) though the
 * dropdown no longer advertises it. */
const SESSION_MODES = new Set(["plan", "build", "edit", "guarded", "yolo", "auto"]);

export function isSessionMode(value: unknown): value is string {
  return typeof value === "string" && SESSION_MODES.has(value);
}

/**
 * Dynamic-workflow gate override domain — mirrors upstream DYNAMIC_WORKFLOW_MODES
 * (config/workflow-gate.ts). Duplicated instead of imported: user-config must
 * not import utils-adjacent modules (see the warn() note above — the import
 * graph stays acyclic by hand).
 */
const WORKFLOW_MODES = new Set(["disabled", "onDemand", "alwaysOn"]);

/** Normalized language pick: "zh*"/"en*" prefixes accepted, else undefined. */
function parseLang(v: unknown): "zh" | "en" | undefined {
  if (typeof v !== "string") return undefined;
  const s = v.trim().toLowerCase();
  if (s.startsWith("zh")) return "zh";
  if (s.startsWith("en")) return "en";
  return undefined;
}

/** Integer within [min, ∞) — JSON floats and junk read as absent (warned). */
function parseIntField(v: unknown, min: number, label: string, file: string): number | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== "number" || !Number.isInteger(v) || v < min) {
    warn(`config: ${label}=${JSON.stringify(v)} in ${file} is not an integer >= ${min} — ignoring`);
    return undefined;
  }
  return v;
}

/**
 * Read and validate the user config. Best-effort: a missing file is the
 * normal no-file path ({}), anything unreadable/malformed warns once and
 * reads as absent so the env fallback keeps the process working.
 */
export function loadUserConfig(env: NodeJS.ProcessEnv = process.env): UserConfig {
  const file = userConfigPath(env);
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return {}; // missing (or unreadable) file — env fallback applies
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    warn(
      `config: ${file} is not valid JSON — ignoring (${e instanceof Error ? e.message : String(e)})`,
    );
    return {};
  }
  if (!isPlainObject(parsed)) {
    warn(`config: ${file} is not a JSON object — ignoring`);
    return {};
  }
  const result: UserConfig = {};

  const remote = parsed["remote"];
  if (remote !== undefined && isPlainObject(remote)) {
    const parsedRemote = parseRemoteSection(remote, file);
    if (Object.keys(parsedRemote).length > 0) result.remote = parsedRemote;
  } else if (remote !== undefined) {
    warn(`config: "remote" in ${file} is not an object — ignoring the section`);
  }

  const quota = parsed["quota"];
  if (quota !== undefined) {
    if (!isPlainObject(quota)) {
      warn(`config: "quota" in ${file} is not an object — ignoring the section`);
    } else {
      const q: QuotaUserConfig = {};
      for (const [jsonKey, prop] of [
        ["ollamaApiKey", "ollamaApiKey"],
        ["opencodeGoWorkspaceId", "opencodeGoWorkspaceId"],
        ["opencodeGoAuthCookie", "opencodeGoAuthCookie"],
        ["opencodeGoSessionToken", "opencodeGoSessionToken"],
        ["opencodeGoApiKey", "opencodeGoApiKey"],
      ] as const) {
        const v = quota[jsonKey];
        if (typeof v === "string" && v.trim()) q[prop] = v.trim();
      }
      if (typeof quota["autoResume"] === "boolean") q.autoResume = quota["autoResume"];
      if (Object.keys(q).length > 0) result.quota = q;
    }
  }

  const lang = parseLang(parsed["lang"]);
  if (parsed["lang"] !== undefined) {
    if (lang) result.lang = lang;
    else
      warn(
        `config: "lang"=${JSON.stringify(parsed["lang"])} in ${file} is not "zh"/"en" — ignoring`,
      );
  }

  const debug = parsed["debug"];
  if (debug !== undefined) {
    if (typeof debug === "boolean") result.debug = debug;
    else warn(`config: "debug"=${JSON.stringify(debug)} in ${file} is not a boolean — ignoring`);
  }

  result.session = parseSection(parsed, "session", file, (body, label) => {
    const s: SessionUserConfig = {};
    const mode = body["mode"];
    if (mode !== undefined) {
      const m = typeof mode === "string" ? mode.trim() : "";
      if (isSessionMode(m)) s.mode = m;
      else warn(`config: ${label}.mode=${JSON.stringify(mode)} is not a session mode — ignoring`);
    }
    const showCompletionStatus = body["showCompletionStatus"];
    if (showCompletionStatus !== undefined) {
      if (typeof showCompletionStatus === "boolean") s.showCompletionStatus = showCompletionStatus;
      else warn(`config: ${label}.showCompletionStatus is not a boolean — ignoring`);
    }
    const pinDefaultModel = body["pinDefaultModel"];
    if (pinDefaultModel !== undefined) {
      if (typeof pinDefaultModel === "boolean") s.pinDefaultModel = pinDefaultModel;
      else warn(`config: ${label}.pinDefaultModel is not a boolean — ignoring`);
    }
    const defaultModel = body["defaultModel"];
    if (defaultModel !== undefined) {
      if (typeof defaultModel === "string" && defaultModel.trim())
        s.defaultModel = defaultModel.trim();
      else
        warn(
          `config: ${label}.defaultModel=${JSON.stringify(defaultModel)} in ${file} is not a model reference — ignoring`,
        );
    }
    const defaultThoughtLevel = body["defaultThoughtLevel"];
    if (defaultThoughtLevel !== undefined) {
      if (typeof defaultThoughtLevel === "string" && defaultThoughtLevel.trim())
        s.defaultThoughtLevel = defaultThoughtLevel.trim();
      else
        warn(
          `config: ${label}.defaultThoughtLevel=${JSON.stringify(defaultThoughtLevel)} in ${file} is not a thought level — ignoring`,
        );
    }
    return s;
  });

  result.autoCompact = parseSection(parsed, "autoCompact", file, (body, label) => {
    const threshold = parseIntField(body["threshold"], 1, `${label}.threshold`, file);
    return threshold !== undefined ? { threshold } : {};
  });

  result.goal = parseSection(parsed, "goal", file, (body, label) => {
    const g: GoalUserConfig = {};
    const maxTurns = parseIntField(body["maxTurns"], 1, `${label}.maxTurns`, file);
    if (maxTurns !== undefined) g.maxTurns = maxTurns;
    const mode = body["mode"];
    if (mode !== undefined) {
      if (mode === "backend") g.mode = "backend";
      else
        warn(
          `config: ${label}.mode=${JSON.stringify(mode)} in ${file} is not "backend" — ignoring`,
        );
    }
    return g;
  });

  result.interaction = parseSection(parsed, "interaction", file, (body, label) => {
    const timeoutMs = parseIntField(body["timeoutMs"], 0, `${label}.timeoutMs`, file);
    return timeoutMs !== undefined ? { timeoutMs } : {};
  });

  result.sandbox = parseSection(parsed, "sandbox", file, (body, label) => {
    const out: SandboxUserConfig = {};
    const enabled = body["enabled"];
    if (enabled !== undefined) {
      if (typeof enabled === "boolean") out.enabled = enabled;
      else warn(`config: ${label}.enabled=${JSON.stringify(enabled)} is not a boolean — ignoring`);
    }
    const timeout = body["unattendedAskTimeoutMs"];
    if (timeout !== undefined) {
      if (typeof timeout === "number" && Number.isFinite(timeout) && timeout >= 0)
        out.unattendedAskTimeoutMs = Math.floor(timeout);
      else
        warn(
          `config: ${label}.unattendedAskTimeoutMs=${JSON.stringify(timeout)} is not a non-negative number — ignoring`,
        );
    }
    return out;
  });

  // An empty string is a VALID value here (martty reads it as "hide every
  // dock segment") — only non-strings are rejected.
  result.tui = parseSection(parsed, "tui", file, (body, label) => {
    const stats = body["stats"];
    if (stats === undefined) return {};
    if (typeof stats === "string") return { stats };
    warn(`config: ${label}.stats=${JSON.stringify(stats)} is not a string — ignoring`);
    return {};
  });

  result.workflow = parseSection(parsed, "workflow", file, (body, label) => {
    const w: WorkflowUserConfig = {};
    const mode = body["mode"];
    if (mode !== undefined) {
      const m = typeof mode === "string" ? mode.trim() : "";
      if (WORKFLOW_MODES.has(m)) w.mode = m as WorkflowUserConfig["mode"];
      else warn(`config: ${label}.mode=${JSON.stringify(mode)} is not a workflow mode — ignoring`);
    }
    return w;
  });

  result.subagents = parseSection(parsed, "subagents", file, (body, label) => {
    const s: SubagentsUserConfig = {};
    const alwaysBackground = body["alwaysBackground"];
    if (alwaysBackground !== undefined) {
      if (typeof alwaysBackground === "boolean") s.alwaysBackground = alwaysBackground;
      else
        warn(
          `config: ${label}.alwaysBackground=${JSON.stringify(alwaysBackground)} is not a boolean — ignoring`,
        );
    }
    return s;
  });

  result.delete = parseSection(parsed, "delete", file, (body, label) => {
    const d: DeleteUserConfig = {};
    const purge = body["purge"];
    if (purge !== undefined) {
      if (typeof purge === "boolean") d.purge = purge;
      else warn(`config: ${label}.purge=${JSON.stringify(purge)} is not a boolean — ignoring`);
    }
    return d;
  });

  result.memory = parseSection(parsed, "memory", file, (body, label) => {
    const m: MemoryUserConfig = {};
    const enabled = body["enabled"];
    if (enabled !== undefined) {
      if (typeof enabled === "boolean") m.enabled = enabled;
      else warn(`config: ${label}.enabled=${JSON.stringify(enabled)} is not a boolean — ignoring`);
    }
    return m;
  });

  result.push = parseSection(parsed, "push", file, (body, label) => {
    const p: PushUserConfig = {};
    if (body["enabled"] === undefined) {
      // absent — fine
    } else if (typeof body["enabled"] === "boolean") {
      p.enabled = body["enabled"];
    } else {
      warn(
        `config: ${label}.enabled=${JSON.stringify(body["enabled"])} is not a boolean — ignoring`,
      );
    }
    for (const key of ["corpId", "secret", "toUser"] as const) {
      const v = body[key];
      if (typeof v === "string" && v.trim()) p[key] = v.trim();
    }
    const agentId = parseIntField(body["agentId"], 1, `${label}.agentId`, file);
    if (agentId !== undefined) p.agentId = agentId;
    const detail = body["contentDetail"];
    if (detail !== undefined) {
      if (detail === "full" || detail === "minimal") p.contentDetail = detail;
      else
        warn(
          `config: ${label}.contentDetail=${JSON.stringify(detail)} is not "full"/"minimal" — ignoring`,
        );
    }
    const quietMs = parseIntField(body["quietMs"], 0, `${label}.quietMs`, file);
    if (quietMs !== undefined) p.quietMs = quietMs;
    const askDelayMs = parseIntField(body["askDelayMs"], 0, `${label}.askDelayMs`, file);
    if (askDelayMs !== undefined) p.askDelayMs = askDelayMs;
    const permissionAskDelayMs = parseIntField(
      body["permissionAskDelayMs"],
      0,
      `${label}.permissionAskDelayMs`,
      file,
    );
    if (permissionAskDelayMs !== undefined) p.permissionAskDelayMs = permissionAskDelayMs;
    const relay = body["relay"];
    if (relay !== undefined) {
      if (!isPlainObject(relay)) {
        warn(`config: ${label}.relay in ${file} is not an object — ignoring`);
      } else {
        const r: PushRelayUserConfig = {};
        for (const key of ["url", "token"] as const) {
          const v = relay[key];
          if (typeof v === "string" && v.trim()) r[key] = v.trim();
        }
        if (Object.keys(r).length > 0) p.relay = r;
      }
    }
    const notify = body["notify"];
    if (notify !== undefined) {
      if (!isPlainObject(notify)) {
        warn(`config: ${label}.notify in ${file} is not an object — ignoring`);
      } else {
        const n: PushNotifyUserConfig = {};
        for (const key of [
          "turn",
          "goal",
          "run",
          "task",
          "compact",
          "ask",
          "workflowStage",
          "quota",
          "terminal",
        ] as const) {
          const v = notify[key];
          if (v === undefined) continue;
          if (typeof v === "boolean") n[key] = v;
          else
            warn(`config: ${label}.notify.${key}=${JSON.stringify(v)} is not a boolean — ignoring`);
        }
        if (Object.keys(n).length > 0) p.notify = n;
      }
    }
    return p;
  });

  // Engine profiles are read live (every registry lookup re-reads the file):
  // the hub is a detached daemon, so a config edit must not need a restart.
  result.backends = parseSection(parsed, "backends", file, (body, label) => {
    const b: BackendsUserConfig = {};
    for (const kind of OVERRIDABLE_BUILTINS) {
      if (body[kind] === undefined) continue;
      const spawn = parseSpawnConfig(body[kind], `${label}.${kind}`, file);
      if (spawn) b[kind] = spawn;
    }
    const custom = body["custom"];
    if (custom === undefined) return b;
    if (!Array.isArray(custom)) {
      warn(`config: ${label}.custom in ${file} is not an array — ignoring`);
      return b;
    }
    const list: CustomBackendUserConfig[] = [];
    custom.forEach((entry, index) => {
      const entryLabel = `${label}.custom[${index}]`;
      if (!isPlainObject(entry) || typeof entry["id"] !== "string" || !entry["id"].trim()) {
        warn(`config: ${entryLabel} in ${file} has no id — ignoring the entry`);
        return;
      }
      const spawn = parseSpawnConfig(entry, entryLabel, file);
      if (!spawn) return;
      const itemLabel = entry["label"];
      const customEntry: CustomBackendUserConfig = {
        id: entry["id"].trim(),
        ...spawn,
        ...(typeof itemLabel === "string" && itemLabel.trim() ? { label: itemLabel.trim() } : {}),
      };
      list.push(customEntry);
    });
    if (list.length > 0) b.custom = list;
    return b;
  });

  // Drop the empty section shells so consumers' `??` fallbacks stay honest.
  for (const key of Object.keys(result) as Array<keyof UserConfig>) {
    if (isPlainObject(result[key]) && Object.keys(result[key] as object).length === 0) {
      delete result[key];
    }
  }
  return result;
}

/**
 * Whether hard delete (physical purge) is ARMED on this machine: config-file
 * `delete.purge` > env `ZCODE_ACP_DELETE_PURGE` > default false. Read LIVE per
 * delete request — the hub and serve bridges are long-lived processes whose
 * birth env rotates between launchd GUI spawns and interactive shells.
 */
export function hardDeleteArmed(env: NodeJS.ProcessEnv = process.env): boolean {
  const fromFile = loadUserConfig(env).delete?.purge;
  if (fromFile !== undefined) return fromFile;
  const v = (env.ZCODE_ACP_DELETE_PURGE ?? "").trim().toLowerCase();
  return v === "1" || v === "true";
}

/**
 * Whether ZCode Project Memory (the auto MEMORY.md recall/save the desktop
 * enables) is OPTED IN for bridge sessions: config-file `memory.enabled` >
 * env `ZCODE_ACP_MEMORY_ENABLED` > default false (#423). Read LIVE per
 * backend spawn — the preferences answer is fixed per runtime, but a fresh
 * spawn (sandbox restart, eviction recovery) picks up a config edit.
 */
export function projectMemoryEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const fromFile = loadUserConfig(env).memory?.enabled;
  if (fromFile !== undefined) return fromFile;
  const v = (env.ZCODE_ACP_MEMORY_ENABLED ?? "").trim().toLowerCase();
  return v === "1" || v === "true";
}

/**
 * Parse one object-valued section: absent → undefined, non-object → warn +
 * undefined, valid shape → the parsed (possibly empty) object. Field-level
 * validation lives in the per-section callback.
 */
function parseSection<T>(
  root: Record<string, unknown>,
  name: string,
  file: string,
  parse: (body: Record<string, unknown>, label: string) => T,
): T | undefined {
  const body = root[name];
  if (body === undefined) return undefined;
  if (!isPlainObject(body)) {
    warn(`config: "${name}" in ${file} is not an object — ignoring the section`);
    return undefined;
  }
  return parse(body, name);
}

/** Env var names the `env` maps accept (rejects `=`, NUL and empty names). */
export const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Parse one `{command, args?, env?}` launch line. Absent when `command` is
 * missing or not a string; a malformed `args` / `env` is warned about and
 * dropped field by field so one typo does not disable the engine.
 */
function parseSpawnConfig(
  value: unknown,
  label: string,
  file: string,
): BackendSpawnUserConfig | undefined {
  if (!isPlainObject(value)) {
    warn(`config: ${label} in ${file} is not an object — ignoring`);
    return undefined;
  }
  const command = value["command"];
  if (typeof command !== "string" || !command.trim()) {
    warn(`config: ${label}.command in ${file} is missing or not a string — ignoring`);
    return undefined;
  }
  const out: BackendSpawnUserConfig = { command: command.trim() };
  const args = value["args"];
  if (args !== undefined) {
    // Kept even when empty: `args: []` is an explicit "no arguments" and must
    // not fall back to a built-in default (`??` reads an absent key only).
    if (Array.isArray(args) && args.every((a) => typeof a === "string")) {
      out.args = args as string[];
    } else {
      warn(`config: ${label}.args in ${file} is not an array of strings — ignoring the field`);
    }
  }
  const env = value["env"];
  if (env !== undefined) {
    if (!isPlainObject(env)) {
      warn(`config: ${label}.env in ${file} is not an object — ignoring the field`);
    } else {
      const parsed: Record<string, string> = {};
      let count = 0;
      for (const [key, raw] of Object.entries(env)) {
        if (!ENV_NAME_RE.test(key) || typeof raw !== "string") {
          warn(`config: ${label}.env.${key} in ${file} is not a string env entry — ignoring it`);
          continue;
        }
        parsed[key] = raw;
        count++;
      }
      if (count > 0) out.env = parsed;
    }
  }
  return out;
}

/** Parse the validated `remote` section object into {@link RemoteUserConfig}. */
function parseRemoteSection(remote: Record<string, unknown>, file: string): RemoteUserConfig {
  const out: RemoteUserConfig = {};
  if (typeof remote["enabled"] === "boolean") out.enabled = remote["enabled"];
  if (typeof remote["token"] === "string" && remote["token"].trim())
    out.token = remote["token"].trim();
  for (const key of ["hubPort", "bridgePort"] as const) {
    const v = remote[key];
    if (v === undefined) continue;
    if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > 65535) {
      warn(`config: remote.${key}=${JSON.stringify(v)} is not a valid port — ignoring`);
    } else {
      out[key] = v;
    }
  }
  if (typeof remote["hubHost"] === "string" && remote["hubHost"].trim()) {
    out.hubHost = remote["hubHost"].trim();
  }
  if (typeof remote["webDir"] === "string" && remote["webDir"].trim()) {
    const webDir = expandHomePath(remote["webDir"].trim());
    if (path.isAbsolute(webDir)) {
      out.webDir = webDir;
    } else {
      warn(`config: remote.webDir=${JSON.stringify(webDir)} is not an absolute path — ignoring`);
    }
  }
  if (Array.isArray(remote["projectRoots"])) {
    const roots: string[] = [];
    for (const v of remote["projectRoots"]) {
      if (typeof v !== "string" || !v.trim()) {
        warn(
          `config: remote.projectRoots entry ${JSON.stringify(v)} is not a non-empty string — ignoring`,
        );
        continue;
      }
      const root = expandHomePath(v.trim());
      if (path.isAbsolute(root)) roots.push(root);
      else
        warn(
          `config: remote.projectRoots entry ${JSON.stringify(root)} is not an absolute path — ignoring`,
        );
    }
    if (roots.length > 0) out.projectRoots = roots;
  } else if (remote["projectRoots"] !== undefined) {
    warn(`config: remote.projectRoots in ${file} is not an array of paths — ignoring`);
  }
  const exec = remote["exec"];
  if (isPlainObject(exec)) {
    const e: RemoteExecUserConfig = {};
    if (typeof exec["enabled"] === "boolean") e.enabled = exec["enabled"];
    if (Object.keys(e).length > 0) out.exec = e;
  } else if (exec !== undefined) {
    warn(`config: remote.exec in ${file} is not an object — ignoring`);
  }
  const terminal = remote["terminal"];
  if (isPlainObject(terminal)) {
    const t: TerminalPrefs = {};
    if (typeof terminal["enabled"] === "boolean") t.enabled = terminal["enabled"];
    if (Array.isArray(terminal["terminals"])) {
      const list = terminal["terminals"]
        .filter((v): v is string => typeof v === "string" && !!v.trim())
        .map((v) => v.trim());
      if (list.length > 0) t.terminals = list;
    } else if (terminal["terminals"] !== undefined) {
      warn(`config: remote.terminal.terminals in ${file} is not an array of names — ignoring`);
    }
    if (typeof terminal["app"] === "string" && terminal["app"].trim())
      t.app = terminal["app"].trim();
    if (typeof terminal["command"] === "string" && terminal["command"].trim()) {
      t.command = terminal["command"].trim();
    }
    if (Object.keys(t).length > 0) out.terminal = t;
  } else if (terminal !== undefined) {
    warn(`config: remote.terminal in ${file} is not an object — ignoring`);
  }
  return out;
}
