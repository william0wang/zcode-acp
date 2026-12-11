/**
 * Bridge-emitted user-facing strings (editor popups, status/hint lines).
 *
 * Language selection, first match wins:
 *   1. Explicit override — `lang` in ~/.config/zcode-acp/config.json, else
 *      ZCODE_ACP_LANG ("zh", "en"; prefixes like "zh_CN" accepted,
 *      case-insensitive)
 *   2. The ZCode desktop app's language choice — `localePreference` (explicit
 *      user pick), falling back to `locale` (effective), in
 *      <zcode-home>/v2/setting.json (the ZCode data root — `~/.zcode`, or
 *      `$ZCODE_HOME` when set); absent when the app was never installed
 *   3. LC_ALL / LC_MESSAGES / LANG — POSIX locale sniff ("zh*" → zh)
 *   4. English (the project ships bilingual READMEs; international default)
 *
 * `log()`/`warn()` diagnostics stay English — they are developer-facing.
 * Resolved per call (not at import) so tests can stub the env per case; the
 * app-settings read is memoized per process (it would otherwise hit the disk
 * on every emitted message).
 */

import { readFileSync } from "node:fs";
import path from "node:path";

import { languageOverride } from "./config/settings.js";
import { zcodeHomeDir } from "./utils.js";

export type Lang = "en" | "zh";

export function resolveLanguage(env: NodeJS.ProcessEnv = process.env): Lang {
  // Non-string values (a malformed setting.json carrying `locale: 5` must
  // never crash the bridge — pick is reached from messages() on hot paths)
  // read as "no preference".
  const pick = (value: unknown): Lang | undefined => {
    if (typeof value !== "string") return undefined;
    const v = value.toLowerCase();
    if (v.startsWith("zh")) return "zh";
    if (v.startsWith("en")) return "en";
    return undefined;
  };
  return (
    languageOverride(env) ??
    pick(appLocale()) ??
    pick(env.LC_ALL) ??
    pick(env.LC_MESSAGES) ??
    pick(env.LANG) ??
    "en"
  );
}

/** The ZCode desktop app's language choice, if the settings file exists.
 *  Memoized with an explicit flag: a settings value of literal null must
 *  cache as "no app locale", not re-read the file on every call. */
let appLocaleCache: string | undefined;
let appLocaleRead = false;

function appLocale(): string | undefined {
  if (!appLocaleRead) {
    appLocaleRead = true;
    let locale: string | undefined;
    try {
      const raw = readFileSync(path.join(zcodeHomeDir(), "v2", "setting.json"), "utf8");
      // Editors saving UTF-8 with a BOM leave \uFEFF in the string; JSON.parse
      // rejects it, which would silently fall the bridge back to English.
      const bomless = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
      const parsed = JSON.parse(bomless) as { localePreference?: unknown; locale?: unknown };
      const pref =
        typeof parsed.localePreference === "string" ? parsed.localePreference : undefined;
      const eff = typeof parsed.locale === "string" ? parsed.locale : undefined;
      locale = pref || eff; // an empty preference string reads as unset
    } catch {
      locale = undefined; // app never installed / unreadable / malformed
    }
    appLocaleCache = locale;
  }
  return appLocaleCache;
}

export interface Messages {
  /** Sandbox permission popup — the four ACP option names. */
  sandboxOptionAllowAlways: string;
  sandboxOptionAllowOnce: string;
  sandboxOptionRejectOnce: string;
  sandboxOptionRejectAlways: string;
  /** Injected "always allow" tier for the workflow approval tools (v3 crops
   *  the backend's own session-always option — interaction/adapter.ts). */
  permissionAlwaysSession: string;
  sandboxPopupTitle: (path: string) => string;
  /** `configFile` is where this ask's "always" choices persist: the
   *  workspace's project file for an in-workspace ask, else the global one. */
  sandboxPopupDetails: (path: string, configFile: string) => string;
  /** Global config dir / project config island / strictGit denies can never
   *  be overridden by an allow. */
  sandboxProtectedHint: string;
  /** A grant for $HOME (or an ancestor) would gut the sandbox. */
  sandboxOverBroadHint: (path: string) => string;
  /** Path already in a config's deny list (earlier "always reject"). */
  sandboxDenyListedHint: (path: string, configFile: string) => string;
  sandboxRejectAlwaysPersisted: (path: string, configFile: string) => string;
  sandboxRejectAlwaysUnpersisted: (path: string) => string;
  sandboxRejectOnceHint: (path: string) => string;
  /** Continuation prompt sent to the model after a user REJECTION (once or
   *  always): the turn was frozen for the ask, so it resumes with this. */
  sandboxRejectContinuation: (path: string) => string;
  /** Status line for the user when an unattended ask timed out no-decision. */
  sandboxUnattendedTimeoutHint: (path: string) => string;
  /** Continuation prompt sent to the model after an unattended timeout —
   *  points the model at already-granted directories instead of a bare EPERM. */
  sandboxUnattendedTimeoutContinuation: (path: string) => string;
  /** Status line for the user when an ask died undelivered (client error /
   *  connection drop) while clients were around — not a user decision. */
  sandboxAskUndeliveredHint: (path: string) => string;
  /** Continuation prompt sent to the model after an ask died undelivered:
   *  the frozen turn must still resume; no decision was persisted or pinned. */
  sandboxAskUndeliveredContinuation: (path: string) => string;
  /** Continuation prompt sent to the model after an allow restart (all
   *  paths granted in one restart batch are listed together). */
  sandboxContinuationPrompt: (paths: string[]) => string;
  /** The chained continuation round itself failed (backend warm-up window). */
  sandboxContinuationFailed: (err: string) => string;
  /** Same, for a continuation after a DECLINED ask (nothing was granted). */
  sandboxDeniedContinuationFailed: (err: string) => string;
  sandboxRestartHint: (path: string) => string;
  sandboxResumedStatus: string;
  /** EPERM seen in tool output but no path could be extracted. */
  sandboxGenericDenialHint: string;
  /** Ordinary filesystem-permission failure (EACCES) in tool output — not a
   *  sandbox block, and nothing a popup could allow; one hint per path. */
  fsPermDeniedHint: (path: string) => string;
  networkRetry: (attempt: number, total: number) => string;
  requestFailed: (err: string) => string;
  /** The provider's content-safety check refused the request — the same
   *  content is refused again on a resend, so the way out is a model from
   *  another provider or a new conversation. */
  contentBlocked: (err: string) => string;
  /** The backend turn failed for a reason a plain resend cannot fix (model
   *  not found, malformed request, …) — unlike requestFailed, which is for
   *  failures a resend CAN get past. */
  turnFailed: (err: string) => string;
  /** Backend process lost mid-turn; recovered by respawn + session reload. */
  backendRecovered: (attempt: number, total: number) => string;
  /** Goal-loop level: the round failed on a lost backend but is being retried. */
  goalBackendRecovered: string;
  /** Prompt queued behind a still-generating turn (drain gate). */
  promptQueuedBehindTurn: string;
  /** Held prompt chain: an adopted follow-up turn failed after the original
   *  reply completed — the original result stays, the user can just continue. */
  heldFollowUpFailed: string;
  /** Live sub-agent roster line during silent phases (session/subagents). */
  subagentStatusLine: (running: number, waiting: number, blocked: number) => string;
  /** One-shot terminal summary for sub-agents that ended during the turn. */
  subagentEndedLine: (ended: number, failed: number, cancelled: number) => string;
  thinkingPlaceholder: string;
  /** Steered prompt silently swallowed by the still-running turn. */
  messageSwallowedByTurn: string;
  interactionInterrupted: string;
  /** ExitPlanMode permission popup. */
  planApproveOption: string;
  planRejectOption: string;
  planPopupTitle: string;
  /** ExitPlanMode elicitation form (form-capable clients): field label. */
  planFieldTitle: string;
  /** AskUserQuestion: skip choices in both popup and elicitation forms. */
  askSkipOption: string;
  askSkipQuestionTitle: string;
  askIncludeOption: (label: string) => string;
  askSkipLabelOption: (label: string) => string;
  /** tool_call title for an AskUserQuestion turn in the transcript. */
  askQuestionsTitle: string;
  /**
   * Slash-command feedback lines rendered into the chat. The manual /compact
   * window opens with a status line (minutes on a long conversation); it is
   * sent under the verdict line's message id, so it ends with a line break.
   */
  slashCompacting: string;
  slashCompacted: string;
  /** Same, with the occupancy the verdict read: before → after. */
  slashCompactedWithUsage: (used: string, post: string) => string;
  /** The compaction ran but the occupancy did not drop. */
  slashCompactNotShrunk: (used: string) => string;
  /** Ack for the boot-resume banner handshake (auto-submitted trigger). */
  bootResumeAck: string;
  slashCompactTimeout: string;
  slashCompactFailed: string;
  slashCompactAlreadyRunning: string;
  /** /rename — manual session title change (the only one after auto-title). */
  slashRenamed: (title: string) => string;
  slashErrRenameArg: string;
  slashGoalSet: (value: string) => string;
  slashAutoSet: (value: string) => string;
  slashErrAutoArg: string;
  /** Goal loop (ADR-0022) feedback lines. */
  goalStarted: (objective: string) => string;
  goalResumed: (rounds: number) => string;
  goalStatus: (
    status: string,
    rounds: number,
    maxRounds: number,
    done: number,
    total: number,
    currentTitle?: string,
  ) => string;
  goalPaused: (reason: string) => string;
  goalStopped: string;
  goalComplete: (rounds: number) => string;
  goalImpossible: (why: string) => string;
  goalVerifyFailed: (title: string, reason: string) => string;
  goalVerifyUnparsed: string;
  goalVerifyUnreadable: (title: string) => string;
  goalStallPaused: string;
  goalReport: (rounds: number, maxRounds: number, ticketTitle: string, done: boolean) => string;
  /** Goal-loop recovery hints on session/load (ADR-0022 §6). */
  goalHintInterrupted: (objective: string) => string;
  goalHintPaused: string;
  /** Quota wait-and-continue (5h/weekly usage cap). */
  goalQuotaWait: (until?: string) => string;
  goalQuotaResumed: string;
  /** Workflow-run quota auto-resume notices (bridge-side watchdog). */
  workflowQuotaResumed: (label: string) => string;
  workflowQuotaResumeGaveUp: (label: string) => string;
  slashForked: (sessionId: string) => string;
  slashModelSet: (value: string) => string;
  slashTuiOnly: (cmd: string) => string;
  /** /resume (adopt a past session into this editor thread). */
  slashResumePickTitle: string;
  slashResumeNone: string;
  slashResumeCancelled: string;
  slashResumeBusy: string;
  slashResumeNotEmpty: string;
  slashResumeFailed: string;
  slashResumed: (title: string) => string;
  slashErrResumeArg: (arg: string) => string;
  /** Placeholder alias lost/expired — the thread id is unresolvable. */
  loadUnknownAlias: (sid: string) => string;
  /** Alias resolves but the backend session itself was deleted/evicted. */
  sessionEvicted: (sid: string) => string;
  /** Collapsed tool-call titles during session/load replay. */
  replayCompactSummary: string;
  replayContextHandoff: string;
  replayToolFallback: (tool: string) => string;
  /** Changed-files card emitted as a tool_call update during a live turn. */
  changedFilesTitle: (count: number, preview: string) => string;
  affectedFilesList: (files: string[]) => string;
  /** `/mcp` server-listing card. */
  mcpNone: string;
  mcpHeader: (count: number) => string;
  mcpFromConfig: string;
  mcpFromPlugins: string;
  mcpFooter: string;
  /** `/mcp` live health panel (backend mcp/list mode:"status"). */
  mcpHealthHeader: (count: number) => string;
  mcpHealthTools: (count: number) => string;
  /** Turn-end status line (`turn.completed` resultType + cacheStats). */
  turnCompleted: string;
  turnCompletedCache: (cached: number, total: number, cacheRead?: string) => string;
  turnStoppedEarly: (resultType: string) => string;
  /** Editor slash-command menu: localized descriptions for the static
   *  commands (names and argument hints stay as-is — they are tokens). */
  slashCommandDescriptions: Record<string, string>;
  /** /workflow · /workflows with the dynamic-workflow gate disabled/pending. */
  workflowDisabled: string;
  /** Auto-compaction status lines. */
  autoCompactStart: (used: string, threshold: string) => string;
  autoCompactTimeout: string;
  autoCompactDone: string;
  /** Done, with the occupancy the verdict read: before → after. */
  autoCompactDoneWithUsage: (used: string, post: string) => string;
  /** The compaction ran but the occupancy did not drop (e.g. too little to
   *  summarize) — never worded as a success. */
  autoCompactNotShrunk: (used: string) => string;
  /** Post-compaction occupancy is still at or above the trigger line. */
  autoCompactAboveThreshold: (threshold: string) => string;
  autoCompactFailed: (err: string) => string;
  /** Fixed reason text for a backend-reported compaction failure (state.updated
   *  session_compact_failed/cancelled) — fed into autoCompactFailed. */
  autoCompactBackendFailed: string;
  /** Prompt rejection notice: a detached auto-compact is running, the message
   *  was NOT sent — resend after the ✓ compressed line. Now only the bounded
   *  fallback (a compaction that outlived its settle cap) answers this. */
  autoCompactBusy: string;
  /** Prompt hold notice: the session is finishing an internal step (usually a
   *  detached compaction), the message is QUEUED and goes out by itself once
   *  it settles — the session stays "executing" and the user has nothing to
   *  resend. Worded generically on purpose: the hold fires on any
   *  `autoCompactInFlight` wait, which the client may not have seen start. */
  autoCompactHeld: string;
  /** Goal-loop wait note: a compaction holds the lock, the round resumes by
   * itself once it settles (no user action needed). */
  autoCompactGoalWait: string;
  /** A relay engine's compaction lifecycle (`compaction_update`), said as text
   *  to a V1 client that cannot take the row. */
  compactionStarted: string;
  compactionDone: string;
  compactionCancelled: string;
  compactionFailed: (err: string) => string;
  /** Pre-popup tool_call titles for interactive requests. */
  popupTitleExitPlan: string;
  popupTitleToolPermission: (tool: string) => string;
  popupTitleInteraction: string;
  /** Replay fallback title when a history tool has no name/title. */
  replayToolCallFallback: string;
  /** Background-task card title (empty description → fallback). */
  backgroundTaskTitle: (description: string) => string;
  /** Slash-command errors surfaced to the editor via RequestError. */
  slashErrGoalArg: string;
  slashErrModelArg: string;
  slashErrSwitchFailed: (model: string) => string;
  slashErrArg: (cmd: string) => string;
  slashErrUnknown: (cmd: string) => string;
  slashErrFailed: (cmd: string, msg: string) => string;
  /** authenticate method errors — editors that honor authMethods (Xcode). */
  authErrUnknownMethod: (method: string) => string;
  authErrNoCredentials: string;
}

const zh: Messages = {
  sandboxOptionAllowAlways: "始终允许",
  sandboxOptionAllowOnce: "仅此一次",
  sandboxOptionRejectOnce: "拒绝一次",
  sandboxOptionRejectAlways: "始终拒绝",
  permissionAlwaysSession: "本会话始终允许",
  sandboxPopupTitle: (p) => `沙箱写入放行:${p}`,
  sandboxPopupDetails: (p, configFile) =>
    `沙箱拒绝了白名单外的写入:${p}\n“始终允许”写入 ${configFile} 的 allow 列表,“始终拒绝”写入 deny 列表(可编辑撤销)。`,
  sandboxProtectedHint:
    "[该路径受沙箱保护(全局配置目录 ~/.config/zcode-acp/、工作区自身的配置目录 .zcode/acp/ 或 strictGit 的 .git),不能通过弹窗放行。strictGit 可在 ~/.config/zcode-acp/sandbox.json 中关闭。]",
  sandboxOverBroadHint: (p) =>
    `[${p} 范围过宽($HOME 或其上级),沙箱不会弹窗放行;确需放行请手动编辑 ~/.config/zcode-acp/sandbox.json 的 allow 列表。]`,
  sandboxDenyListedHint: (p, configFile) =>
    `[${p} 已在 ${configFile} 的 deny 列表中(你之前选择过始终拒绝)。要撤销,编辑该文件的 deny 数组即可。]`,
  sandboxRejectAlwaysPersisted: (p, configFile) =>
    `[已记入始终拒绝 ${p}(${configFile} 的 deny 列表,可编辑撤销)。]`,
  sandboxRejectAlwaysUnpersisted: (p) =>
    `[已拒绝 ${p}(配置不可写,未持久化,同类写入下次仍会询问。)]`,
  sandboxRejectOnceHint: (p) =>
    `[已拒绝沙箱放行 ${p},未保存任何决定,同类写入会再次询问;如需放行,可编辑 ~/.config/zcode-acp/sandbox.json 的 allow 列表(由桥写入,Agent 不可改)。]`,
  sandboxRejectContinuation: (p) =>
    `[用户拒绝了对 ${p} 的沙箱写入授权,沙箱保持原样。请改在已授权的目录内完成写入,或调整方案后继续任务。]`,
  sandboxUnattendedTimeoutHint: (p) =>
    `[无人值守(auto/工作流)中沙箱授权请求超时:${p} 在本次自动运行期间视同拒绝;任务将继续,相关写入仅限已授权目录。]`,
  sandboxUnattendedTimeoutContinuation: (p) =>
    `[沙箱授权请求未获答复已超时:${p} 在本次自动运行期间视同拒绝,不会再弹窗询问。请改在已授权的目录内完成写入,或调整方案后继续任务。]`,
  sandboxAskUndeliveredHint: (p) =>
    `[沙箱授权请求未能送达客户端(客户端错误或连接中断):${p} 暂按未授权处理;未保存任何决定,冷却后同类写入会再次询问。]`,
  sandboxAskUndeliveredContinuation: (p) =>
    `[沙箱授权请求未能送达(客户端错误或连接中断),未获得用户决定:${p} 的写入仍被沙箱拒绝。请改在已授权的目录内完成写入,或调整方案后继续任务。]`,
  sandboxContinuationPrompt: (ps) => `[沙箱已放行 ${ps.join("、")},请继续刚才的任务。]`,
  sandboxContinuationFailed: (err) =>
    `[沙箱已放行,但自动续接失败:${err}。请重新发送一条消息(例如"继续刚才的任务")以恢复工作。]`,
  sandboxDeniedContinuationFailed: (err) =>
    `[已拒绝沙箱放行,但自动续接失败:${err}。请重新发送一条消息(例如"继续刚才的任务")以继续。]`,
  sandboxRestartHint: (p) =>
    `[沙箱已放行 ${p},数秒内将合并重启后端以应用新权限;若重启后任务未自动继续,请重新发送一条消息(例如"继续刚才的任务")。]`,
  sandboxResumedStatus: "[沙箱后端已重启,会话已恢复,自动继续刚才的任务…]",
  sandboxGenericDenialHint:
    "[沙箱拒绝了白名单外的写入。可放行目录:在弹窗中选择允许,或编辑 ~/.config/zcode-acp/sandbox.json 后重启会话。]",
  fsPermDeniedHint: (p) =>
    `[命令被文件系统权限拒绝(Permission denied):${p}。这不是沙箱拦截,弹窗无法放行——请检查该目录的权限(chmod/chown)或 macOS 隐私设置,或让 Agent 改用有权限的路径。(同一路径仅提示一次。)]`,
  networkRetry: (attempt, total) => `[网络异常，正在重试 (${attempt}/${total})…]`,
  requestFailed: (err) => `[请求失败：${err}。会话仍可用，请重新发送消息重试。]`,
  contentBlocked: (err) =>
    `[请求被模型服务商的内容安全检查拦截：${err}。同类内容原样重发仍会被拦截；若本会话连续出现，说明会话上下文本身触发了拦截——请改用其他服务商的模型，或新开会话继续。]`,
  turnFailed: (err) => `[回合失败：${err}。本次回复未完成——请先处理上述问题，再重新发送。]`,
  backendRecovered: (attempt, total) =>
    `[后端进程异常中断，已重启并恢复会话，自动继续刚才的任务 (${attempt}/${total})…]`,
  goalBackendRecovered: "[后端进程异常中断，auto 任务已自动恢复并继续…]",
  promptQueuedBehindTurn: "[上一个回复仍在生成，等待结束后发送…]",
  heldFollowUpFailed: "[后台跟进回合失败；已完成的结果仍保留在对话中——发送一条消息即可继续。]",
  subagentStatusLine: (running, waiting, blocked) =>
    `[子代理] ${running} 运行中${waiting ? ` · ${waiting} 等待` : ""}${blocked ? ` · ${blocked} 阻塞` : ""}`,
  subagentEndedLine: (ended, failed, cancelled) =>
    `[子代理完成] ${ended} 个结束${failed ? ` · ${failed} 失败` : ""}${cancelled ? ` · ${cancelled} 取消` : ""}`,
  thinkingPlaceholder: "正在思考…",
  messageSwallowedByTurn: "[消息被并入仍在生成的回合，将被丢弃，请重新发送]",
  interactionInterrupted: "交互中断：连接关闭或超时，请重新发起对话。",
  planApproveOption: "同意——退出计划模式",
  planRejectOption: "拒绝——继续规划",
  planPopupTitle: "退出计划模式",
  planFieldTitle: "请审阅计划，然后选择操作",
  askSkipOption: "跳过",
  askSkipQuestionTitle: "跳过此问题",
  askIncludeOption: (lb) => `包含：${lb}`,
  askSkipLabelOption: (lb) => `跳过：${lb}`,
  askQuestionsTitle: "问题",
  slashCompacting: "🔄 正在压缩上下文…\n",
  slashCompacted: "✓ 已压缩对话上下文",
  slashCompactedWithUsage: (used, post) => `✓ 已压缩对话上下文 ${used} → ${post}`,
  slashCompactNotShrunk: (used) =>
    `⚠ 上下文没有变小（${used}）——可压缩的内容太少，或摘要本身就这么大`,
  bootResumeAck: "⟲ 已恢复会话 · 历史已回放",
  slashCompactTimeout: "⚠ 压缩超时（300s），后端可能仍在处理——稍等片刻再发送",
  slashCompactFailed: "⚠ 压缩失败：后端未完成上下文压缩（详见日志）",
  slashCompactAlreadyRunning: "⏳ 已有压缩正在进行——已等待其完成",
  slashRenamed: (title) => `✓ 会话已重命名为 "${title}"`,
  slashErrRenameArg: "⚠ 用法：/rename <新标题>",
  slashGoalSet: (v) => `✓ 目标已设置：${v}`,
  slashAutoSet: (v) => `✓ auto loop：${v}`,
  slashErrAutoArg: "/auto 需要目标描述（或 status | pause | resume | stop）",
  goalStarted: (o) =>
    `🎯 goal loop 启动：${o}\n逐票推进，每轮结束汇报；发消息可插话，ESC 暂停，/auto status 查看进度。`,
  goalResumed: (r) => `🎯 goal loop 已恢复（已完成 ${r} 轮）`,
  goalStatus: (st, r, max, done, total, cur) =>
    `goal loop：${st} · ${r}/${max} 轮 · 票 ${done}/${total} 完成${cur ? ` · 当前：${cur}` : ""}`,
  goalPaused: (reason) => `⏸ goal loop 已暂停（${reason}）—— /auto resume 继续`,
  goalStopped: "⏹ goal loop 已停止并清除状态",
  goalComplete: (r) => `✅ goal loop 完成，共 ${r} 轮`,
  goalImpossible: (why) => `⛔ goal loop 判定目标无法完成：${why}`,
  goalVerifyFailed: (t, reason) => `⚠ 验证未通过（${t}）：${reason}——反馈已注入下一轮`,
  goalVerifyUnparsed: "验证回复无法解析",
  goalVerifyUnreadable: (t) =>
    `⏸ 验证回复两次无法解析（${t}）——循环已暂停，请人工确认后 /auto resume`,
  goalStallPaused: "⏸ goal loop 已暂停（连续多轮无工具活动）",
  goalReport: (r, max, t, done) => `[goal ${r}/${max}] ${done ? "✅ 已完成" : "进行中"}：${t}`,
  goalHintInterrupted: (o) => `⏸ goal loop（${o}）上次因桥接进程重启而中断 —— /auto resume 可继续`,
  goalHintPaused: "⏸ goal loop 处于暂停状态 —— /auto resume 可继续",
  goalQuotaWait: (until) =>
    `⏳ 配额已用尽${until ? `（预计 ${until} 重置）` : ""}——auto 任务挂起等待，恢复后自动继续；/auto stop 可取消`,
  goalQuotaResumed: "▶️ 配额已恢复，auto 任务自动继续…",
  workflowQuotaResumed: (label) => `▶️ 配额已恢复，工作流 ${label} 已自动续跑`,
  workflowQuotaResumeGaveUp: (label) =>
    `⚠️ 工作流 ${label} 多次自动续跑失败（配额仍未恢复）——请稍后手动恢复`,
  slashForked: (id) => `✓ 已分叉新会话：${id}`,
  slashModelSet: (v) => `✓ 模型 = ${v}`,
  slashTuiOnly: (cmd) => `⚠ /${cmd} 在 ACP 模式下不可用（需要 ZCode TUI）`,
  slashResumePickTitle: "选择要接续的会话",
  slashResumeNone: "没有可接续的历史会话",
  slashResumeCancelled: "已取消接续",
  slashResumeBusy: "⚠ 会话有正在运行的回复——先等它结束或取消",
  slashResumeNotEmpty: "⚠ 当前线程已有对话，无法接续——请新开线程再使用 /resume",
  slashResumeFailed: "⚠ 接续失败（后端 resume 出错）——会话保持原状",
  slashResumed: (t) => `✓ 已接续会话：${t}`,
  slashErrResumeArg: (a) => `⚠ 找不到会话 ${a}——用 /resume 查看可选列表`,
  loadUnknownAlias: (s) =>
    `⚠ 会话 ${s} 的占位别名已丢失或过期，无法恢复该线程——请新建会话；如需继续历史对话，可用 /resume 接续`,
  sessionEvicted: (s) => `⚠ 会话 ${s} 已被后端清理，该线程无法恢复——请新建会话`,
  replayCompactSummary: "压缩摘要",
  replayContextHandoff: "上下文交接",
  replayToolFallback: (tool) => `${tool} 工具`,
  changedFilesTitle: (count, preview) => `变更文件 (${count}): ${preview}`,
  affectedFilesList: (files) => `受影响文件:\n${files.join("\n")}`,
  mcpNone: "📡 尚未配置 MCP 服务器。\n请使用 ZCode 桌面应用添加 MCP 服务器。",
  mcpHeader: (n) => `📡 MCP 服务器 (${n})`,
  mcpFromConfig: "来自 config.json:",
  mcpFromPlugins: "来自插件:",
  mcpFooter: "MCP 工具会在需要时由模型自动调用。",
  mcpHealthHeader: (n) => `📡 MCP 服务器 (${n}) · 后端状态`,
  mcpHealthTools: (n) => `${n} 个工具`,
  turnCompleted: "✓ 已完成",
  turnCompletedCache: (c, t, r) =>
    `✓ 已完成 · 缓存 ${c}/${t} 条消息${r ? ` · ${r} 缓存读取 token` : ""}`,
  turnStoppedEarly: (rt) => `⚠ 提前结束：${rt}`,
  slashCommandDescriptions: {
    auto: "自治目标循环：开始、查看、暂停、恢复、停止",
    compact: "压缩对话上下文（释放 token）",
    goal: "设置或查看会话目标",
    fork: "在最新检查点分叉会话",
    mode: "切换权限模式（plan/build/edit/yolo）",
    model: "切换会话模型",
    thought: "设置思考深度",
    quota: "查看剩余用量配额（5 小时 / 周 / MCP）",
    rename: "重命名当前会话（标题）",
    resume: "在当前线程接续一个历史会话（弹窗选择）",
    mcp: "列出可用的 MCP 服务器",
    init: "创建或更新工作区 AGENTS.md 指令",
    workflow: "描述一个动态多步工作流，交给模型执行",
    workflows: "列出已保存的工作流与最近的运行",
  },
  workflowDisabled: "⚠ 工作流功能当前未开放",
  autoCompactStart: (used, threshold) =>
    `🔄 自动压缩: 上下文用量 ${used} ≥ 阈值 ${threshold},正在压缩…`,
  autoCompactTimeout: "⚠ 自动压缩超时（300s）——后端可能仍在处理",
  autoCompactDone: "✓ 自动压缩: 上下文已压缩",
  autoCompactDoneWithUsage: (used, post) => `✓ 自动压缩: 上下文已压缩 ${used} → ${post}`,
  autoCompactNotShrunk: (used) => `⚠ 自动压缩: 上下文没有变小（仍为 ${used}）`,
  autoCompactAboveThreshold: (threshold) =>
    `💡 压缩后仍不低于阈值 ${threshold},建议调高 autoCompact.threshold;用量再涨半个阈值之前不会重复压缩`,
  autoCompactFailed: (err) => `⚠ 自动压缩失败: ${err}`,
  autoCompactBackendFailed: "后端报告压缩失败（session_compact_failed）",
  autoCompactBusy: "🔄 压缩进行中，这条消息未发送；压缩完成后请重新发送。",
  autoCompactHeld: "🔄 会话仍在处理当前工作，这条消息已排队，完成后会自动发送。",
  autoCompactGoalWait: "⏳ 压缩进行中，auto 任务将在压缩结束后自动继续…",
  compactionStarted: "🔄 正在压缩上下文…",
  compactionDone: "✓ 上下文已压缩",
  compactionCancelled: "⚠ 压缩已取消",
  compactionFailed: (err) => `⚠ 压缩失败：${err}`,
  popupTitleExitPlan: "可以开始编码了吗？",
  popupTitleToolPermission: (tool) => `工具权限 (${tool})`,
  popupTitleInteraction: "交互",
  replayToolCallFallback: "工具调用",
  backgroundTaskTitle: (d) => (d ? `[后台] ${d}` : "[后台] 任务"),
  slashErrGoalArg: "/goal 需要目标描述",
  slashErrModelArg: "/model 需要模型 id",
  slashErrSwitchFailed: (model) => `模型切换失败: ${model}`,
  slashErrArg: (cmd) => `/${cmd} 需要参数`,
  slashErrUnknown: (cmd) => `未知命令 /${cmd}`,
  slashErrFailed: (cmd, msg) => `${cmd} 失败: ${msg}`,
  authErrUnknownMethod: (method) => `未知的认证方式: ${method}`,
  authErrNoCredentials:
    "未找到 ZCode 凭据：请先登录 ZCode 桌面端（或在 Settings → Model Provider 里以 API key 方式添加 Coding Plan key），或运行 zcode-acp setup 保存账号，然后重试登录。",
};

const en: Messages = {
  sandboxOptionAllowAlways: "Always allow",
  sandboxOptionAllowOnce: "Allow once",
  sandboxOptionRejectOnce: "Reject once",
  sandboxOptionRejectAlways: "Always reject",
  permissionAlwaysSession: "Always allow in this session",
  sandboxPopupTitle: (p) => `Sandbox write request: ${p}`,
  sandboxPopupDetails: (p, configFile) =>
    `The sandbox denied a write outside the whitelist: ${p}\n"Always allow" persists to the allow list of ${configFile}, "Always reject" to a deny list (editable to undo).`,
  sandboxProtectedHint:
    "[This path is sandbox-protected (the global config dir ~/.config/zcode-acp/, a workspace's own .zcode/acp/ config dir, or .git under strictGit) and cannot be granted via popup. strictGit can be disabled in ~/.config/zcode-acp/sandbox.json.]",
  sandboxOverBroadHint: (p) =>
    `[${p} is too broad ($HOME or an ancestor) for a popup grant; to allow it, edit the allow list in ~/.config/zcode-acp/sandbox.json by hand.]`,
  sandboxDenyListedHint: (p, configFile) =>
    `[${p} is in the deny list of ${configFile} (you chose "Always reject" earlier). Edit that file's deny array to undo.]`,
  sandboxRejectAlwaysPersisted: (p, configFile) =>
    `[Recorded as always-rejected: ${p} (deny list in ${configFile}, editable to undo).]`,
  sandboxRejectAlwaysUnpersisted: (p) =>
    `[Rejected ${p} (config not writable, nothing persisted; the same write will ask again.)]`,
  sandboxRejectOnceHint: (p) =>
    `[Sandbox grant rejected for ${p}; no decision was saved and the same write will ask again. To grant, edit the allow list in ~/.config/zcode-acp/sandbox.json (bridge-written, not agent-writable).]`,
  sandboxRejectContinuation: (p) =>
    `[The user rejected the sandbox write grant for ${p}; the sandbox is unchanged. Write inside already-granted directories, or adjust the plan and continue the task.]`,
  sandboxUnattendedTimeoutHint: (p) =>
    `[Sandbox ask for ${p} timed out while unattended (auto run / workflow): it counts as denied for the rest of this run; the task continues, writing only inside granted directories.]`,
  sandboxUnattendedTimeoutContinuation: (p) =>
    `[The sandbox grant request for ${p} timed out unanswered; for the rest of this automated run it counts as denied (no further asks). Write inside already-granted directories, or adjust the plan and continue the task.]`,
  sandboxAskUndeliveredHint: (p) =>
    `[The sandbox grant request for ${p} could not be delivered (client error or connection drop); it is treated as ungranted for now — no decision was saved, and the same write will ask again after the cooldown.]`,
  sandboxAskUndeliveredContinuation: (p) =>
    `[The sandbox grant request for ${p} could not be delivered (client error or connection drop) — no user decision was obtained; the write stays denied. Write inside already-granted directories, or adjust the plan and continue the task.]`,
  sandboxContinuationPrompt: (ps) =>
    `[Sandbox granted ${ps.join(", ")}; please continue the previous task.]`,
  sandboxContinuationFailed: (err) =>
    `[Sandbox granted, but the automatic continuation failed: ${err}. Resend a message (e.g. "continue the previous task") to resume the work.]`,
  sandboxDeniedContinuationFailed: (err) =>
    `[Sandbox grant declined, but the automatic continuation failed: ${err}. Resend a message (e.g. "continue the previous task") to carry on.]`,
  sandboxRestartHint: (p) =>
    `[Sandbox granted ${p}; the backend restarts in a few seconds to apply it (approvals meanwhile join the same restart). If the task does not auto-continue after the restart, resend a message (e.g. "continue the previous task").]`,
  sandboxResumedStatus: "[Sandbox backend restarted, session restored; continuing the task…]",
  sandboxGenericDenialHint:
    "[The sandbox denied a write outside the whitelist. To grant a directory: choose Allow in the popup, or edit ~/.config/zcode-acp/sandbox.json and restart the session.]",
  fsPermDeniedHint: (p) =>
    `[A command was denied by filesystem permissions (Permission denied): ${p}. This is not a sandbox block and cannot be granted via popup — check the directory's permissions (chmod/chown) or macOS privacy settings, or steer the agent to a path it may access. (One-time notice per path.)]`,
  networkRetry: (attempt, total) => `[Network error, retrying (${attempt}/${total})…]`,
  requestFailed: (err) => `[Request failed: ${err}. The session is still usable — please resend.]`,
  contentBlocked: (err) =>
    `[Request blocked by the provider's content-safety check: ${err}. Resending the same content will be blocked again — if this keeps happening in this conversation, the conversation context itself trips the check: switch to a model from another provider, or continue in a new conversation.]`,
  turnFailed: (err) =>
    `[Turn failed: ${err}. This reply was not completed — resolve the cause above, then resend.]`,
  backendRecovered: (attempt, total) =>
    `[Backend process was interrupted; it has been restarted and the session restored — continuing the task (${attempt}/${total})…]`,
  goalBackendRecovered:
    "[Backend process was interrupted; the auto task recovered automatically and is continuing…]",
  promptQueuedBehindTurn: "[The previous reply is still generating; sending once it finishes…]",
  heldFollowUpFailed:
    "[A background follow-up turn failed; its partial result stays in the conversation — send a message to continue.]",
  subagentStatusLine: (running, waiting, blocked) =>
    `[subagents] ${running} running${waiting ? ` · ${waiting} waiting` : ""}${blocked ? ` · ${blocked} blocked` : ""}`,
  subagentEndedLine: (ended, failed, cancelled) =>
    `[subagents finished] ${ended} ended${failed ? ` · ${failed} failed` : ""}${cancelled ? ` · ${cancelled} cancelled` : ""}`,
  thinkingPlaceholder: "Thinking…",
  messageSwallowedByTurn:
    "[The message was merged into a still-generating turn and will be dropped; please resend it.]",
  interactionInterrupted:
    "Interaction interrupted: the connection closed or timed out; please start the request again.",
  planApproveOption: "Approve — exit plan mode",
  planRejectOption: "Reject — keep planning",
  planPopupTitle: "Exit plan mode",
  planFieldTitle: "Review the plan, then choose an action",
  askSkipOption: "Skip",
  askSkipQuestionTitle: "Skip this question",
  askIncludeOption: (lb) => `Include: ${lb}`,
  askSkipLabelOption: (lb) => `Skip: ${lb}`,
  askQuestionsTitle: "questions",
  slashCompacting: "🔄 compacting conversation context…\n",
  slashCompacted: "✓ compacted conversation context",
  slashCompactedWithUsage: (used, post) => `✓ compacted conversation context ${used} → ${post}`,
  slashCompactNotShrunk: (used) =>
    `⚠ context did not shrink (${used}) — too little to compact, or the summary is as large`,
  bootResumeAck: "⟲ session resumed — history replayed",
  slashCompactTimeout:
    "⚠ compact timed out (300s), backend may still be processing — wait a bit before sending",
  slashCompactFailed: "⚠ compaction failed: the backend did not compress the context (see logs)",
  slashCompactAlreadyRunning: "⏳ a compaction was already running — waited for it to finish",
  slashRenamed: (title) => `✓ session renamed to "${title}"`,
  slashErrRenameArg: "⚠ usage: /rename <new title>",
  slashGoalSet: (v) => `✓ goal set: ${v}`,
  slashAutoSet: (v) => `✓ auto loop: ${v}`,
  slashErrAutoArg: "/auto requires an objective (or status | pause | resume | stop)",
  goalStarted: (o) =>
    `🎯 goal loop started: ${o}\nOne ticket per round, a report after each; send a message to steer, ESC to pause, /auto status for progress.`,
  goalResumed: (r) => `🎯 goal loop resumed (${r} rounds done)`,
  goalStatus: (st, r, max, done, total, cur) =>
    `goal loop: ${st} · ${r}/${max} rounds · tickets ${done}/${total} done${cur ? ` · current: ${cur}` : ""}`,
  goalPaused: (reason) => `⏸ goal loop paused (${reason}) — /auto resume to continue`,
  goalStopped: "⏹ goal loop stopped and state cleared",
  goalComplete: (r) => `✅ goal loop complete after ${r} rounds`,
  goalImpossible: (why) => `⛔ goal loop judged the objective impossible: ${why}`,
  goalVerifyFailed: (t, reason) =>
    `⚠ verification failed (${t}): ${reason} — feedback queued for the next round`,
  goalVerifyUnparsed: "verification reply unparseable",
  goalVerifyUnreadable: (t) =>
    `⏸ verification reply unreadable twice (${t}) — loop paused; confirm manually then /auto resume`,
  goalStallPaused: "⏸ goal loop paused (no tool activity for several rounds)",
  goalReport: (r, max, t, done) => `[goal ${r}/${max}] ${done ? "✅ done" : "in progress"}: ${t}`,
  goalHintInterrupted: (o) =>
    `⏸ goal loop (${o}) was interrupted by a bridge restart — /auto resume to continue`,
  goalHintPaused: "⏸ goal loop is paused — /auto resume to continue",
  goalQuotaWait: (until) =>
    `⏳ usage cap reached${until ? ` (resets ~${until})` : ""} — the auto loop is waiting and will continue after the reset; /auto stop to cancel`,
  goalQuotaResumed: "▶️ quota recovered — auto loop continuing",
  workflowQuotaResumed: (label) => `▶️ quota recovered — workflow ${label} resumed automatically`,
  workflowQuotaResumeGaveUp: (label) =>
    `⚠️ workflow ${label} gave up auto-resuming (quota still exhausted) — resume it manually later`,
  slashForked: (id) => `✓ forked new session: ${id}`,
  slashModelSet: (v) => `✓ model = ${v}`,
  slashTuiOnly: (cmd) => `⚠ /${cmd} is not available in ACP mode (requires ZCode TUI)`,
  slashResumePickTitle: "Choose a session to resume",
  slashResumeNone: "no past sessions available to resume",
  slashResumeCancelled: "resume cancelled",
  slashResumeBusy: "⚠ a reply is still running on this session — wait or cancel it first",
  slashResumeNotEmpty:
    "⚠ this thread already has a conversation — open a new thread before /resume",
  slashResumeFailed: "⚠ resume failed (backend error) — the thread is unchanged",
  slashResumed: (t) => `✓ resumed session: ${t}`,
  slashErrResumeArg: (a) => `⚠ session ${a} not found — run /resume to list candidates`,
  loadUnknownAlias: (s) =>
    `⚠ placeholder alias for ${s} was lost or expired — start a new thread, or /resume a listed session`,
  sessionEvicted: (s) =>
    `⚠ session ${s} no longer exists in the backend — this thread cannot be recovered; start a new thread`,
  replayCompactSummary: "Compact summary",
  replayContextHandoff: "Context handoff",
  replayToolFallback: (tool) => `${tool} tool`,
  changedFilesTitle: (count, preview) => `changed files (${count}): ${preview}`,
  affectedFilesList: (files) => `affected files:\n${files.join("\n")}`,
  mcpNone: "📡 No MCP servers configured.\nUse the ZCode desktop app to add MCP servers.",
  mcpHeader: (n) => `📡 MCP Servers (${n})`,
  mcpFromConfig: "From config.json:",
  mcpFromPlugins: "From plugins:",
  mcpFooter: "MCP tools are auto-invoked by the model when needed.",
  mcpHealthHeader: (n) => `📡 MCP Servers (${n}) · backend status`,
  mcpHealthTools: (n) => `${n} tools`,
  turnCompleted: "✓ completed",
  turnCompletedCache: (c, t, r) =>
    `✓ completed · cache ${c}/${t} messages${r ? ` · ${r} cache-read tokens` : ""}`,
  turnStoppedEarly: (rt) => `⚠ stopped early: ${rt}`,
  slashCommandDescriptions: {
    auto: "Autonomous goal loop: start, status, pause, resume, stop",
    compact: "Compress conversation context (free up tokens)",
    goal: "Set or show the session goal",
    fork: "Fork the session at the latest checkpoint",
    mode: "Switch permission mode (plan/build/edit/yolo)",
    model: "Switch the session model",
    thought: "Set the reasoning effort",
    quota: "Show remaining usage quota (5h / weekly / MCP)",
    rename: "Rename the current session (title)",
    resume: "Resume a past session into this thread (picker popup)",
    mcp: "List available MCP servers",
    init: "Create or update workspace AGENTS.md instructions",
    workflow: "Describe a dynamic multi-step workflow for the model to run",
    workflows: "List saved workflows and recent runs",
  },
  workflowDisabled: "⚠ Dynamic workflows are not available on this account yet",
  autoCompactStart: (used, threshold) =>
    `🔄 auto-compact: context usage ${used} ≥ threshold ${threshold}, compressing…`,
  autoCompactTimeout: "⚠ auto-compact timed out (300s) — backend may still be processing",
  autoCompactDone: "✓ auto-compact: context compressed",
  autoCompactDoneWithUsage: (used, post) => `✓ auto-compact: context compressed ${used} → ${post}`,
  autoCompactNotShrunk: (used) => `⚠ auto-compact: context did not shrink (still ${used})`,
  autoCompactAboveThreshold: (threshold) =>
    `💡 still at or above the threshold ${threshold} after compacting — raise autoCompact.threshold; it will not run again until usage grows by half a threshold`,
  autoCompactFailed: (err) => `⚠ auto-compact failed: ${err}`,
  autoCompactBackendFailed: "backend reported compaction failed (session_compact_failed)",
  autoCompactBusy:
    "🔄 compaction in progress — this message was NOT sent; resend it once the compaction finishes.",
  autoCompactHeld:
    "🔄 the session is still finishing its current work — this message is queued and will be sent automatically once it finishes.",
  autoCompactGoalWait:
    "⏳ compaction in progress — the auto run continues automatically once it finishes…",
  compactionStarted: "🔄 compacting context…",
  compactionDone: "✓ context compacted",
  compactionCancelled: "⚠ compaction cancelled",
  compactionFailed: (err) => `⚠ compaction failed: ${err}`,
  popupTitleExitPlan: "Ready to code?",
  popupTitleToolPermission: (tool) => `tool permission (${tool})`,
  popupTitleInteraction: "interaction",
  replayToolCallFallback: "tool call",
  backgroundTaskTitle: (d) => (d ? `[background] ${d}` : "[background] task"),
  slashErrGoalArg: "/goal requires a goal description",
  slashErrModelArg: "/model requires a model id",
  slashErrSwitchFailed: (model) => `model switch failed for ${model}`,
  slashErrArg: (cmd) => `/${cmd} requires an argument`,
  slashErrUnknown: (cmd) => `unknown /${cmd}`,
  slashErrFailed: (cmd, msg) => `${cmd} failed: ${msg}`,
  authErrUnknownMethod: (method) => `unknown auth method: ${method}`,
  authErrNoCredentials:
    "No ZCode credentials found: sign in to the ZCode desktop app (or add a coding-plan API key under Settings → Model Provider), or run zcode-acp setup to save an account, then retry.",
};

/** Current message table — resolved per call so env changes/tests apply live. */
export function messages(): Messages {
  return resolveLanguage() === "zh" ? zh : en;
}
