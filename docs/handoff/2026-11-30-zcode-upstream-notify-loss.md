# Handoff · ZCode 上游:后台任务通知随运行时关停丢失(暂缓)

| | |
| --- | --- |
| 状态 | **保留 / 暂缓** — 等 t3code flavor 与桥侧可观测性落地后再评估优先级 |
| 目标仓库 | `D:\Code\Github\ZCode`(开源 checkout,4.0.0 `a4b44451`;动手前先 pull 最新并按 zcode-acp 的 AGENTS.md「ZCode upstream source」一节复核行号) |
| 联动文档 | t3code 根修:[2026-11-30-t3code-acp-idle-teardown.md](D:/Code/Github/zcode-acp/docs/handoff/2026-11-30-t3code-acp-idle-teardown.md) · 桥侧(并行):[2026-11-30-zcode-acp-bridge-observability.md](D:/Code/Github/zcode-acp/docs/handoff/2026-11-30-zcode-acp-bridge-observability.md) |

## 根因速览(三份 handoff 共享,内容一致)

现象:经 acpRegistry_zcode 接入 T3 Code 的会话里,后台监控子代理反复"随会话运行时崩溃丢失"。取证结论:**不是后端崩溃,是 T3 Code 的 ACP 会话空闲释放把桥接 + ZCode 后端整树强杀**:

1. T3 的 run 在助手消息落地即结算(不等 `session/prompt` 返回,也不感知后台子代理)→ 会话转入空闲并排定释放定时器;
2. ACP 适配器声明 `turns.supportsNativeResume: false`(provider-acp `adapter.ts:889`)→ 命中 `NO_NATIVE_RESUME_IDLE_TIMEOUT_MS = 30min`(orchestration-v2 `ProviderSessionManager.ts:83`;有 native resume 的才走 2min);
3. 释放前本有护栏:`releaseIfStillIdle` 探询 `runtime.hasPendingBackgroundWork`,有未决后台工作则 pin(≤4h)并整窗重试(`ProviderSessionManager.ts:1643-1736`);但 ACP 运行时把该钩子门控在 `canReportBackgroundWork`(provider-acp `adapter.ts:10305-10307`,= `continuationRequests !== undefined && (flavor.followAgentWorkState || flavor.enablePostSettleContinuation)`)之后,acpRegistry_zcode 两个标志全无 → 护栏形同虚设;
4. 30min 到点 `releaseEntry` 关闭会话 scope(30s 上限)→ 级联关闭 spawn 所在的 `runtimeScope` → Effect `releaseProcess` 在 Windows 执行 `taskkill /PID <pid> /T /F` → 桥接与 zcode app-server(含 plugin-host 子进程)整树死亡;
5. 后端内存里的后台子代理全灭;未送达的任务完成通知被上游直接丢弃(本机日志实锤 `runtime.background_task_notification.shutdown_dropped`,2026-11-27T08:47:39Z);
6. 下一个 run:T3 全新拉起桥接进程 + 协议级 resume(`session/load`/`session/resume`),对话无缝续上——只有子代理没了,即用户看到的"又崩了"。

时间证据:五例死亡时刻全部 = 所属线程上一 run 结束 +30min,精确到秒(11-27 03:36:31 / 10:25:51,11-30 02:55:58 / 03:00:09 / 03:36:24);11-24 起桥日志累计 26 次同类 `backend: reader exited`。本次会话的监控子代理最后活动 03:15:59,消失于 ≈03:19:42(= 02:49:42 + 30min);评测驱动是独立分离进程,故每次幸存。

三方分工:**t3code = 打开 flavor 门控让护栏生效(根修)**;**zcode-acp 桥 = 退出可观测性 + 显式 pending-work 信号**;**ZCode 上游 = 运行时关停不丢通知(本文档)**。

## 上游证据

- `runtime.background_task_notification.shutdown_dropped`("Dropped background task notification during runtime shutdown")——本机 `~/.zcode/cli/log/zcode-2026-11-27.jsonl` 08:47:39.184Z 实锤:运行时关停时未送达的后台任务通知被直接丢弃,结果只存在于被拆进程的内存里,桥端无法补救。
- 下列行号源自 zcode-acp 侧 2026-11-27 的只读调查(当时的检出分支与今天可能不同),**动手前必须对当前 checkout 逐条复核**。

## 工作单(C-1,三方中优先级第三)

1. 【关停不丢弃】`enqueueBackgroundTaskNotification` 的 `shuttingDown` 分支(`apps/zcode-cli/packages/core/src/runtime/methods/background-notifications.ts:20-30` 一带)改为仍写 ledger admission(`saveSessionInput` 已有,:61-71 一带)并标记 `delivery:"pending-shutdown"`,不再静默 return;
2. 【resume 重放】resume 对 `backgroundNotification` 类 admitted 记录不再收口为 `discarded(session_resumed)`,改为**重放**——重新入队,或向父会话注入"后台任务 N 于会话重启前完成:<结果摘要>"的合成输入(ledger `payload.text` 已存全文,数据都在);
3. 【可选 · close 护栏】`closeSession`(`bootstrap/src/zcode-protocol/server-operations.ts:2740` 一带)在 `record.app.runtime.hasRunningBackgroundTasks()` 为真且调用方未带 `force` 时返回 `{closed:false, reason:"background_work_running"}`,与常驻池的 `hasResidencyBlockingWork` 护栏对齐;zcode-acp 桥的 close 升级路径(bridge `src/handlers/session.ts` close-escalation 一带)按返回值降级为继续等待而非强拆。

## 与其他两单的关系

- 本单解决"拆树时**丢通知**"(即使未来仍发生拆除,结果也不丢);t3code 单解决"**不该拆**"(根修);桥侧单解决"**看得见谁死了**"。三者独立可交付,无顺序依赖;本单暂缓不影响另两单。
