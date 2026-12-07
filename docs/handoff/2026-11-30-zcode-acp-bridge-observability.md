# Handoff · zcode-acp:后端退出可观测性 + pending-work 信号(新会话执行)

| | |
| --- | --- |
| 状态 | 立即实施(本文档即工作单,由新开的实施会话执行) |
| 目标仓库 | `D:\Code\Github\zcode-acp`(本仓,桥) |
| 联动文档 | t3code 根修(并行):[2026-11-30-t3code-acp-idle-teardown.md](D:/Code/Github/zcode-acp/docs/handoff/2026-11-30-t3code-acp-idle-teardown.md) · ZCode 上游(暂缓):[2026-11-30-zcode-upstream-notify-loss.md](D:/Code/Github/zcode-acp/docs/handoff/2026-11-30-zcode-upstream-notify-loss.md) |

## 根因速览(三份 handoff 共享,内容一致)

现象:经 acpRegistry_zcode 接入 T3 Code 的会话里,后台监控子代理反复"随会话运行时崩溃丢失"。取证结论:**不是后端崩溃,是 T3 Code 的 ACP 会话空闲释放把桥接 + ZCode 后端整树强杀**:

1. T3 的 run 在助手消息落地即结算(不等 `session/prompt` 返回,也不感知后台子代理)→ 会话转入空闲并排定释放定时器;
2. ACP 适配器声明 `turns.supportsNativeResume: false`(provider-acp `adapter.ts:889`)→ 命中 `NO_NATIVE_RESUME_IDLE_TIMEOUT_MS = 30min`(orchestration-v2 `ProviderSessionManager.ts:83`;有 native resume 的才走 2min);
3. 释放前本有护栏:`releaseIfStillIdle` 探询 `runtime.hasPendingBackgroundWork`,有未决后台工作则 pin(≤4h)并整窗重试(`ProviderSessionManager.ts:1643-1736`);但 ACP 运行时把该钩子门控在 `canReportBackgroundWork`(provider-acp `adapter.ts:10305-10307`,= `continuationRequests !== undefined && (flavor.followAgentWorkState || flavor.enablePostSettleContinuation)`)之后,acpRegistry_zcode 两个标志全无 → 护栏形同虚设;
4. 30min 到点 `releaseEntry` 关闭会话 scope(30s 上限)→ 级联关闭 spawn 所在的 `runtimeScope` → Effect `releaseProcess` 在 Windows 执行 `taskkill /PID <pid> /T /F` → 桥接与 zcode app-server(含 plugin-host 子进程)整树死亡;
5. 后端内存里的后台子代理全灭;未送达的任务完成通知被上游直接丢弃(本机日志实锤 `runtime.background_task_notification.shutdown_dropped`,2026-11-27T08:47:39Z);
6. 下一个 run:T3 全新拉起桥接进程 + 协议级 resume(`session/load`/`session/resume`),对话无缝续上——只有子代理没了,即用户看到的"又崩了"。

时间证据:五例死亡时刻全部 = 所属线程上一 run 结束 +30min,精确到秒(11-27 03:36:31 / 10:25:51,11-30 02:55:58 / 03:00:09 / 03:36:24);11-24 起桥日志累计 26 次同类 `backend: reader exited`。本次会话的监控子代理最后活动 03:15:59,消失于 ≈03:19:42(= 02:49:42 + 30min);评测驱动是独立分离进程,故每次幸存。

三方分工:**t3code = 打开 flavor 门控让护栏生效(根修)**;**zcode-acp 桥 = 退出可观测性 + 显式 pending-work 信号(本档)**;**ZCode 上游 = 运行时关停不丢通知(暂缓)**。

## 本仓证据(取证摘要,2026-11-30)

- 今日桥日志 3 次 `backend: reader exited (stdout closed)`(`~/.zcode/cli/log/zcode-acp-2026-11-30.log` 02:55:58 / 03:00:09 / 03:36:24);11-24 起累计 26 次(每日 4/5/7/7/0/3)。
- 五例核对:死亡时刻 = 所属线程上一 run 结束 +30min(精确到秒)。
- 监控子代理(后台任务)轨迹 02:49:54 → 02:53:05 → 02:56:43 → 03:06:05 → **03:15:59** 后消失(≈03:19:42 = 02:49:42+30min);评测驱动是独立分离进程,每次幸存——"驱动正常、子代理丢失"的固定形态。
- 桥对后端 stderr 直接 ignore(`src/backend/jsonrpc-child.ts:77` `stdio:["pipe","pipe","ignore"]`),也没有独立的 `proc.on("exit")` 日志——本次"拆除 vs 崩溃"只能靠时间差反推。上游空闲期退出前日志完全静默(无任何 error)。
- 桥接退出路径:`src/index.ts` 编辑器模式与 serve 模式各有一处 `shutdown()`(stdin close / 信号 / backend dead 轮询触发),内部 `backend.close()` 杀树后自退;`reader exited` 是树死后的结果,不是原因。

## 工作单(桥)

1. 【必须】后端退出可观测性(`src/backend/jsonrpc-child.ts`):
   - `proc.on("exit", (code, signal))` → `warn()` 一次性输出 `zcode backend exited code=… signal=…`;
   - stderr 采集:换掉 `"ignore"`,用有界环形缓冲(约 256KB)持续排空(防 backpressure 阻塞),退出时把最后 N 行经 `warn()`/diary 落盘;**严禁进入 stdout**(ACP JSON-RPC 流);
   - 归因:`shutdown()` 主动 `backend.close()` 杀树前置标志,exit 日志区分「主动拆除(随桥退出)」vs「后端自行退出(backend dead → shutdown 路径)」;两处 shutdown 语义别动。
2. 【必须】pending-work 信号扩展(与 t3code flavor 的契约,见 t3code 文档「协调契约」):
   - ACP 扩展方法 `_zcode/pendingBackgroundWork`(只读):返回 `{subagentsOutstanding, count, callIds, tasks:[{callId, toolName?, title?, startedAt}]}`;数据源现成:`BackgroundTaskListener.subagentWorkOutstanding()` / `outstandingSubagentCallIds()`(`src/handlers/background-tasks.ts:256` / `:267`);注册风格对齐 `src/handlers/extensions.ts` 现有扩展,并在 initialize 的 `_meta.zcode`(`src/server.ts:1776-1783`)里声明方法名(参考 `_session/steering` 的 `_meta` 声明惯例);
   - 轻量内联信号:bg_* 卡的 `tool_call_update` 心跳(held-prompt 循环已重发 `in_progress`,`src/handlers/session.ts:5066-5080`)在 params 带 `_meta.zcode.pendingBackgroundWork`(计数或布尔),T3 不主动查询也能读。
3. 【可选】bg 卡 `_meta.backgroundTask` 补 `toolName` / `description` / 终态 `resultText`(`TaskStatusPayload.toolName` 已解析 `:59`;卡构造 `:426-433` 一带)→ 供 t3code `extractSubagentUpdate` 分类(t3code 文档 §3)。

## 约束

- 不动 held-prompt 语义(它是桥对子代理存活的正确姿势);不做"阻止桥退出"类对抗(T3 侧释放是外部根因,t3code 文档负责根修);
- 所有新日志走 `warn()`/`log()`(stderr),绝不碰 stdout;
- 测试沿用 hermetic HOME 套路(`tests/setup/hermetic-home.ts`),新测试不得直写真实 `~/.zcode`。

## 验证

- 单测:exit 日志(code/signal、主动 vs 自行归因)、stderr 环形 dump、`_zcode/pendingBackgroundWork`(hold 期有未决 vs 空闲期无)、bg 卡 `_meta` 字段;
- `pnpm typecheck && pnpm test && pnpm lint` 全绿;
- 手工冒烟:起桥 → 杀后端进程 → diary 含归因行;
- PR:worktree 分支 + PR,正文引用本文档与根因速览;`docs/handoff/` 三份文档(在主检出、未提交)复制进 worktree 随 PR 一并入库。
