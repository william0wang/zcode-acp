# Handoff · t3code:zcode(ACP)会话 30 分钟空闲被整树拆除 — flavor 修复

| | |
| --- | --- |
| 状态 | 待实施(t3code agent 执行,本文档即工作单) |
| 修订 | 2026-11-30 t3code 复核:验证点 A 结案(探询信号源对 zcode 全暗,且 v1 协议下探询体首行短路);`followAgentWorkState` 受协议 v2 门控而 zcode 桥为 v1,原第 1 条主修无效。工作单重排:原 2 升主修,原 1 降为桥升 v2 后的联动项。行号复核于 `D:\Workspace\Opensource\t3code` |
| 目标仓库 | `D:\Code\Github\t3code` |
| 提出方 | zcode-acp 调查会话 2026-11-30(现场:acpRegistry_zcode 线程 `81153f8a-a114-42f2-acfc-8b8ad9ba3bfa`,连续 5 次"监控子代理随会话运行时崩溃丢失") |
| 联动文档 | 桥侧(并行实施):[2026-11-30-zcode-acp-bridge-observability.md](D:/Code/Github/zcode-acp/docs/handoff/2026-11-30-zcode-acp-bridge-observability.md) · ZCode 上游(暂缓):[2026-11-30-zcode-upstream-notify-loss.md](D:/Code/Github/zcode-acp/docs/handoff/2026-11-30-zcode-upstream-notify-loss.md) |

## 根因速览(三份 handoff 共享,内容一致)

现象:经 acpRegistry_zcode 接入 T3 Code 的会话里,后台监控子代理反复"随会话运行时崩溃丢失"。取证结论:**不是后端崩溃,是 T3 Code 的 ACP 会话空闲释放把桥接 + ZCode 后端整树强杀**:

1. T3 的 run 在助手消息落地即结算(不等 `session/prompt` 返回,也不感知后台子代理)→ 会话转入空闲并排定释放定时器;
2. ACP 适配器声明 `turns.supportsNativeResume: false`(provider-acp `adapter.ts:889`)→ 命中 `NO_NATIVE_RESUME_IDLE_TIMEOUT_MS = 30min`(orchestration-v2 `ProviderSessionManager.ts:83`;有 native resume 的才走 2min);
3. 释放前本有护栏:`releaseIfStillIdle` 探询 `runtime.hasPendingBackgroundWork`,有未决后台工作则 pin(≤4h)并整窗重试(`ProviderSessionManager.ts:1643-1736`);但 ACP 运行时把该钩子门控在 `canReportBackgroundWork`(provider-acp `adapter.ts:10305-10307`,= `continuationRequests !== undefined && (flavor.followAgentWorkState || flavor.enablePostSettleContinuation)`)之后,acpRegistry_zcode 两个标志全无 → 护栏形同虚设;
4. 30min 到点 `releaseEntry` 关闭会话 scope(30s 上限)→ 级联关闭 spawn 所在的 `runtimeScope` → Effect `releaseProcess` 在 Windows 执行 `taskkill /PID <pid> /T /F` → 桥接与 zcode app-server(含 plugin-host 子进程)整树死亡;
5. 后端内存里的后台子代理全灭;未送达的任务完成通知被上游直接丢弃(本机日志实锤 `runtime.background_task_notification.shutdown_dropped`,2026-11-27T08:47:39Z);
6. 下一个 run:T3 全新拉起桥接进程 + 协议级 resume(`session/load`/`session/resume`),对话无缝续上——只有子代理没了,即用户看到的"又崩了"。

时间证据:五例死亡时刻全部 = 所属线程上一 run 结束 +30min,精确到秒(11-27 03:36:31 / 10:25:51,11-30 02:55:58 / 03:00:09 / 03:36:24);11-24 起桥日志累计 26 次同类 `backend: reader exited`。本次会话的监控子代理最后活动 03:15:59,消失于 ≈03:19:42(= 02:49:42 + 30min);评测驱动是独立分离进程,故每次幸存。

三方分工:**t3code = 打开 flavor 门控让护栏生效(根修,本文档)**;**zcode-acp 桥 = 退出可观测性 + 显式 pending-work 信号(取证与联动)**;**ZCode 上游 = 运行时关停不丢通知(暂缓)**。

## T3 侧现状(2026-11-30 复核,file:line 为 `D:\Workspace\Opensource\t3code` checkout;与 `D:\Code\Github\t3code` 如有行号漂移,以符号名为准)

释放策略(`apps/server/src/orchestration-v2/ProviderSessionManager.ts`):

- 常量 :93-97 — `DEFAULT_IDLE_TIMEOUT_MS` 2min / `NO_NATIVE_RESUME_IDLE_TIMEOUT_MS` 30min / `DEFAULT_MAX_IDLE_PIN_MS` 4h / `RELEASE_SCOPE_CLOSE_TIMEOUT_MS` 30s
- 计时选择 :653-661 `idleTimeoutFor`(`supportsNativeResume ? 2min : 30min`)
- 触发:turn 经 `busyTurn` 包装,`markBusy`(:2126-2154)取消定时器并清 pin,`markIdle`(:2155)重排;`touchActivity`(:1904)在 get/steer/respond/open 时重排(:2905、:2910、:2930、:3229、:3414、:3574)。**run 完成从不立即释放,只排定定时器**
- 释放:`scheduleIdleReleaseInternal`(:1868-1902)→ `releaseIfStillIdle`(:1754-1840)→ `releaseEntry({reason:"idle_timeout"})`(:1833);reason 枚举 :157-163
- 护栏:会话级 `hasPendingBackgroundWork` probe(:1769-1777)+ delegated child awaiting delivery;pin 循环直至 `maxIdlePinMs`(首次 pin 起算,provider 活动重置预算 — `touchActivity({providerActivity:true})` 清 `pinnedSinceMs`,:1895);thread 级 unload 也有 `hasPendingBackgroundWorkForThread`(:2335-2340、:2483-2486)

ACP 运行时:

- `supportsNativeResume: false` 恒定(`negotiatedCapabilities` 不改它,provider-acp `adapter.ts:979`;默认能力表 `AcpProviderCapabilitiesV2` :957-1045,subagents 全 false :1025-1032)
- 门控:`canReportBackgroundWork` = `adapter.ts:11449-11451`(= `continuationRequests !== undefined && (flavor.followAgentWorkState || flavor.enablePostSettleContinuation)`),为真才挂 `hasPendingBackgroundWork`(:11504-11511)
- **协议门(复核新发现)**:探询体 `sessionHasPendingBackgroundWork`(:11452-11485)首行短路 — `!postSettleContinuationEnabled && !followsAgentWorkState` 即 `return false`(:11453);而 `followsAgentWorkState` 另要求协商 `protocolVersion === 2`(:2893-2895)。zcode 桥 `PROTOCOL_VERSION = 1`(zcode-acp `src/utils.ts:15`)→ **v1 下仅设 `followAgentWorkState` 无效**(即便 `canReportBackgroundWork` 读的是 flavor 标志而为真,探询仍恒 false,护栏空转);`enablePostSettleContinuation` 无协议门(`readNegotiatedFlag` :820、赋值 :2896-2897)
- **验证点 A 结案**:探询信号源逐项核对,对 zcode 全暗 — `hasWorkingDescendant` 需 ACP 子会话(`nativeChildren`,:5218)、`agentWork`/`agentRequests` 需 v2 work-state、`wakeBuffer` 被 `enablePostSettleContinuation` 门控(:6634;关着时 set 后心跳走正常投影路径,run 已结算故不可见 — 即 C-2 现象)、`runningBackgroundTaskIds`/`midTurnUnreported…` 需 flavor `extractBackgroundTaskId`(provider-acp :709,registry 无任何 flavor 实现)、`continuationRequested` 无带外请求、子代理投影需 `extractSubagentUpdate`。**桥 held-prompt 不计入任何信号源**("让钩子把 prompt 请求 in flight 计入"需改 provider-acp 通用代码,否决)。唯一 v1 可行路径 = `enablePostSettleContinuation`(心跳入 wakeBuffer 点亮探询)
- registry flavor(`packages/provider-acp-registry/src/server/adapter.ts`):capabilities 原样透传(:281-292);flags:Claude :308-315(`followAgentWorkState` + extractors)、antigravity/Hermes :320-323(`enablePostSettleContinuation`/`deferFinalizeForBackgroundWork`)、Copilot :332-352(:346 `enablePostSettleContinuation: true`);`continuationRequests` driver 已注入(:465)
- **acpRegistry_zcode 无任何特判**;t3code 全库搜 "zcode" 零命中。识别信号现成 = initialize 响应的 `agentCapabilities._meta.zcode`(zcode-acp `src/server.ts:1778-1784`,当前含 `fs`/`turnState`/`rewind`)

杀树链(为什么是"整树"):

- `releaseEntry`(:1628 起)移除条目、终结订阅者、关会话 scope(`closeScopeWithin` :1594-1616,30s 上限)
- scope 关闭 → provider-acp `adapter.ts:3695-3701` 的 `runtimeScope` finalizer → spawn 挂在 `runtimeScope` 且 **非 detached**(`AcpSessionRuntime.ts:1546-1553`)→ Effect spawner release 走 win32 `taskkill /pid <pid> /T /F`(vendored effect `NodeChildProcessSpawner.ts`,`killProcessGroup` → `taskkill` :163-176;`AcpSessionRuntime` 自带的 taskkill/进程组拆除只用于 Grok 的 `ownDetachedProcessGroup` 模式,与 zcode 无关)

## 工作单(t3code)(2026-11-30 重排:原 1/2 对调,原 1 降级)

1. 【必须 · 最小根修】给 acpRegistry flavor 加 zcode 分支,打开 `enablePostSettleContinuation: true`(对齐 Copilot :346):
   - 识别:`isZcode` = initialize 响应 `agentCapabilities._meta.zcode` 存在(仿 `isHermes` :186-188 的判定风格);
   - 这是唯一不依赖协议 v2 的门(`readNegotiatedFlag` :820 无协议门;`continuationRequests` registry driver 已注入 :465):打开后 set 后心跳入 `wakeBuffer`(:6634 门解除),`hasPendingBackgroundWork` 探询点亮 → idle 释放前发现未决后台工作即 pin(≤4h,provider 活动重置预算),30min 拆树消失;
   - 【验证点 A · 已结案】探询信号源对 zcode 全暗(见 T3 侧现状"协议门/验证点 A"两条),桥 held-prompt 不计入任何信号源;"让钩子把 prompt in flight 计入"需改 provider-acp 通用代码,否决;桥侧 `_zcode/pendingBackgroundWork` 显式扩展(桥侧文档 §2)保留为回退信号;
   - 同时把带外文本作为 post-settle continuation run 注入主会话——顺带解决"子代理结果回调不可见"(zcode-acp 侧 2026-11-27 调查的 C-2 结论;Hermes/agy/Copilot 已验证该路径)。需回归:与桥 held-prompt 语义兼容(桥在 hold 期把收尾结算推迟到链尾);若实测冲突,回退 = 消费桥侧显式扩展。
2. 【联动 · 桥升 v2 后再开】`followAgentWorkState: true`(对齐 Claude :308-315):受协议 v2 门控(`followsAgentWorkState` 需协商 `protocolVersion === 2`,provider-acp `adapter.ts:2893-2895`;zcode 桥 `PROTOCOL_VERSION = 1`,zcode-acp `src/utils.ts:15`)。**v1 下单开无效**——即便 `canReportBackgroundWork`(:11449-11451)读 flavor 标志而为真,探询体首行短路(:11453)仍恒 false,护栏空转。原方案 1 作废;本条并入桥侧 v2 升级路线,届时探询走 agentWork/agentRequests 主路径,wakeBuffer 降为辅助。
3. 【可选 · 后续】`extractSubagentUpdate`:桥的 `bg_<uuid>` 卡(`_meta.backgroundTask`)分类为子代理(对齐 antigravity 提取器);桥侧会补 `toolName`/`description` 字段(桥侧文档 §3)。可一并评估 flavor `extractBackgroundTaskId`(provider-acp :709,registry 目前无 flavor 实现)让 bg 卡直接点亮 `runningBackgroundTaskIds`。
4. 【禁止】不要为 zcode 改 `supportsNativeResume`(协议级 resume 已工作,改了会把空闲窗缩到 2min);不要动全局 idle 常量;不要在 Orchestrator 层为 zcode 加特判(pin 机制已够;注意 pin 为 4h 预算且 provider 活动会重置,长时后台工作期间无活动则到期仍拆树)。

## 验证方案(t3code)

- 复现:acpRegistry_zcode 会话发起含长时后台子代理的 prompt(T3 run 会在助手消息后提前结算)→ 静置 >30min:修复后应出现 `orchestration-v2.driver-session.idle-release-deferred` 日志(探询经 wakeBuffer 心跳点亮)、进程树存活(桥 + 后端);子代理收尾后的下一个 30min 窗口正常释放。
- 边界:后台工作持续超过 4h 且期间无 provider 活动,pin 预算到期仍拆树(`orchestration-v2.driver-session.idle-release-pin-expired`);由 ZCode 上游"关停不丢通知"(暂缓文档)兜底,不在本单范围。
- 回归:无后台工作的普通 zcode 会话 30min 后照常释放(护栏不触发);Claude/Copilot/antigravity/Hermes 行为不变;thread unload 路径同样验证。
- 现场参照:zcode-acp 桥日志(`~/.zcode/cli/log/zcode-acp-2026-11-30.log`)的 `reader exited` 时间点 = 上一 run 结束 +30min;桥侧修复后 exit 日志带 exit code/signal 与"主动拆除/自行退出"归因,便于联调对时。

## 协调契约(与桥侧文档联动)

- 桥侧提供:①后端退出日志(exit code/signal + 主动拆除 vs 自行退出归因);②`_zcode/pendingBackgroundWork` 查询扩展 + bg 卡心跳的 `_meta` 内联信号。验证点 A 已结案(探询对 zcode 全暗):显式扩展定位为方案 1(held-prompt 语义冲突)实测冲突时的回退信号,以桥侧扩展为准(见桥侧文档 §2);字段以桥侧 PR 为最终定稿,发现不匹配请回改本文档。
- ZCode 上游"关停不丢通知"(暂缓文档)落地后,pin 期间的通知语义会更完整,但不是本单依赖。
