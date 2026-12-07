/**
 * Single merge point for user preferences: config file > env var > default.
 *
 * Every accessor reads the file live (via loadUserConfig, no cache) so an
 * edit takes effect on the next use without a bridge restart — same
 * convention the remote prefs established. Env vars stay a full fallback:
 * per-field precedence is file value (when present AND valid) > env var >
 * built-in default. See src/config/user-config.ts for the file schema.
 */

import { loadUserConfig } from "./user-config.js";

/** Auto-compact trigger: absolute token count; 0 = disabled. */
export function autoCompactThreshold(env: NodeJS.ProcessEnv = process.env): number {
  const file = loadUserConfig(env).autoCompact?.threshold;
  if (file !== undefined) return file;
  const raw = Number(env.ZCODE_ACP_AUTO_COMPACT_THRESHOLD ?? "0");
  return Number.isFinite(raw) && raw > 0 ? raw : 0;
}

/** Goal-loop hard round budget before a pause (default 100). */
export function goalMaxTurns(env: NodeJS.ProcessEnv = process.env): number {
  const file = loadUserConfig(env).goal?.maxTurns;
  if (file !== undefined) return file;
  const raw = Number(env.ZCODE_ACP_GOAL_MAX_TURNS ?? "0");
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 100;
}

/** Escape hatch routing /goal through the legacy backend goal mode. */
export function goalModeIsBackend(env: NodeJS.ProcessEnv = process.env): boolean {
  const file = loadUserConfig(env).goal?.mode;
  if (file !== undefined) return file === "backend";
  return env.ZCODE_ACP_GOAL_MODE === "backend";
}

/**
 * Quota auto-resume (workflow runs + /auto goal loops), default ON. The user
 * asked for the wait-and-continue behavior to survive app sleep — the bridge
 * owns the backend process, so it performs the wait. `0`/`false` restores the
 * old pause-for-a-human behavior.
 */
export function quotaAutoResumeEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const file = loadUserConfig(env).quota?.autoResume;
  if (file !== undefined) return file;
  const raw = env.ZCODE_ACP_QUOTA_AUTO_RESUME;
  if (raw === undefined || raw.trim() === "") return true;
  return !/^(0|false|off|no)$/i.test(raw.trim());
}

/** Mode a newly created session starts in (default "yolo"). */
export function initialSessionMode(env: NodeJS.ProcessEnv = process.env): string {
  const file = loadUserConfig(env).session?.mode;
  if (file !== undefined) return file;
  return env.ZCODE_ACP_MODE || "yolo";
}

/**
 * Successful turn-end status as assistant text; warnings are unaffected.
 * Resolves the EXPLICIT preference only — config file first, then env.
 * `undefined` means no explicit preference, so the caller applies the
 * client default (TUI clients keep the line, editor clients do not).
 */
export function showCompletionStatus(env: NodeJS.ProcessEnv = process.env): boolean | undefined {
  const file = loadUserConfig(env).session?.showCompletionStatus;
  if (file !== undefined) return file;
  const explicit = (env.ZCODE_ACP_SHOW_COMPLETION_STATUS ?? "").trim();
  if (explicit === "") return undefined;
  return !/^(0|false|off|no)$/i.test(explicit);
}

/**
 * Pin a new session to the model its pending `session/new` menu advertised
 * (default ON). Prevents the backend's own default (e.g. a desktop-selected
 * account family) from silently diverging from the `currentValue` clients
 * used to decide whether a model switch is needed.
 */
export function pinAdvertisedModel(env: NodeJS.ProcessEnv = process.env): boolean {
  const file = loadUserConfig(env).session?.pinDefaultModel;
  if (file !== undefined) return file;
  const raw = env.ZCODE_ACP_PIN_DEFAULT_MODEL;
  if (raw === undefined || raw.trim() === "") return true;
  return !/^(0|false|off|no)$/i.test(raw.trim());
}

/**
 * Wait cap (ms) for permission/elicitation requests; 0 = wait forever.
 * Resolved once at bridge start (module-load const in server-requests.ts) —
 * same lifetime as the env var it generalizes.
 */
export function interactionTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const file = loadUserConfig(env).interaction?.timeoutMs;
  if (file !== undefined) return file;
  const raw = env.ZCODE_ACP_INTERACTION_TIMEOUT_MS;
  if (!raw) return 0;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/** Global Seatbelt arming switch (path grants live in the global sandbox.json). */
export function globalSandboxEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const file = loadUserConfig(env).sandbox?.enabled;
  if (file !== undefined) return file;
  const raw = env.ZCODE_ACP_SANDBOX;
  return raw === "1" || raw === "true";
}

/**
 * Sandbox ask timeout inside unattended contexts (goal-loop round, workflow
 * parent): ms before the ask ends no-decision so the chain keeps moving;
 * 0 = wait forever even unattended. Default 60s.
 */
export function sandboxUnattendedAskTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const file = loadUserConfig(env).sandbox?.unattendedAskTimeoutMs;
  if (file !== undefined) return file;
  const raw = Number(env.ZCODE_ACP_SANDBOX_UNATTENDED_ASK_TIMEOUT_MS ?? "60000");
  return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 60000;
}

/** Verbose diagnostic logging flag. */
export function debugEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const file = loadUserConfig(env).debug;
  if (file !== undefined) return file;
  return env.ZCODE_ACP_DEBUG === "1";
}

/**
 * TUI stats-dock segment filter (martty's DSH_TUI_STATS vocabulary). The
 * file value wins over the env var: the hub daemon that incubates TUI
 * windows is long-lived and detached, so its birth env predates most shell
 * exports — an env-only preference silently stops reaching every window the
 * hub opens afterwards. Undefined = martty's default (full dock).
 */
export function tuiStatsSegments(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const file = loadUserConfig(env).tui?.stats;
  if (file !== undefined) return file;
  const raw = env.DSH_TUI_STATS;
  return raw !== undefined ? raw : undefined;
}

/**
 * Explicit user-facing-string language override ("zh" | "en"); undefined
 * lets the caller's fallback chain (app locale → POSIX → en) decide.
 * Prefix-tolerant on both sources ("zh_CN" reads as "zh"), like the env-only
 * picker in i18n.ts always was.
 */
export function languageOverride(env: NodeJS.ProcessEnv = process.env): "zh" | "en" | undefined {
  const pick = (v: string | undefined): "zh" | "en" | undefined => {
    const s = (v ?? "").trim().toLowerCase();
    if (s.startsWith("zh")) return "zh";
    if (s.startsWith("en")) return "en";
    return undefined;
  };
  return pick(loadUserConfig(env).lang) ?? pick(env.ZCODE_ACP_LANG);
}

/**
 * Raw backend-stderr tail dump on backend exit (Proposal 0003), default OFF —
 * backend stderr can carry credentials, prompt text and terminal control
 * characters, so the raw tail only reaches the durable diary when opted in.
 * The one-line exit summary is unconditional regardless of this setting.
 */
export function backendStderrTailEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const file = loadUserConfig(env).backend?.stderrTail;
  if (file !== undefined) return file;
  const raw = (env.ZCODE_ACP_BACKEND_STDERR_TAIL ?? "").trim();
  if (raw === "") return false;
  return !/^(0|false|off|no)$/i.test(raw);
}
