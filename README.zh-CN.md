# zcode-acp-server

[![CI](https://github.com/william0wang/zcode-acp/actions/workflows/ci.yml/badge.svg)](https://github.com/william0wang/zcode-acp/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)

**[English](README.md)** | 简体中文 | **[한국어](README.ko.md)**

一个独立的 [Agent Client Protocol](https://agentclientprotocol.com/)（ACP）服务端，将无头模式的 **ZCode** app-server 桥接到支持 ACP 的编辑器，例如 [Zed](https://zed.dev) 和 JetBrains IDE。

本服务端以子进程方式启动 ZCode 无头 app-server（`zcode app-server --stdio`），将其内部事件流翻译为 ACP `session/update` 通知，并把 ZCode 的交互通道桥接到 ACP —— 当客户端支持时优先使用 `elicitation/create`，否则回退到 `session/request_permission` —— 从而让编辑器获得原生的、一流的编码助手体验。

## 为什么选 zcode-acp

- **编辑器原生体验** —— 流式改动以真实 diff 呈现，权限确认、计划模式都走 Zed / JetBrains 自己的 agent 面板，无需并排终端。
- **官方 harness，而非重新实现** —— 驱动真实的 `zcode app-server`：原生工具、skills、MCP 与斜杠命令、自动压缩、会话恢复/分叉。
- **不止于编辑器** —— 交互式终端聊天（`zcode-acp`，基于 [Martty](https://github.com/openma-ai/Martty) 的 TUI，SSH 下可用），手机/网页访问相同会话（`zcode-acp-remote`），可选的只限写入沙箱。凭据留在 `~/.zcode`。

由于驱动的是真实 ZCode 客户端，你现有的 GLM Coding Plan 原样生效——当前的套餐权益（150% 额度加成、高于直连 API 的请求优先级）和包月计费方式都和在官方 App 中一致。编辑器设置无需任何 API key。

## 状态

积极开发中。核心桥接、斜杠命令与 ZCode 扩展、自动压缩、面向手机/网页客户端的远程访问以及配额 API 均已就绪；后续计划请看项目看板。

## 提示词附件

ACP 内嵌资源会保留传入的内容：文本直接包含在提示词中，PDF/图片字节即使其 URI 不是可读的本地文件，也会作为原生附件转发。其他二进制资源会以私有权限暂存到 `$ZCODE_HOME/v2/acp-attachments`（默认 `~/.zcode/v2/acp-attachments`）下。资源链接仍保留为引用；桥接层不会下载远程 URI。

单次提示词最多接受 100 个块和 50 MiB 解码后内容，单张图片上限 10 MiB。暂存文件使用私有权限并持久化保存，以便原生工具读取和会话恢复；当这些会话不再需要时请手动清理。转换失败时会回滚该请求创建的文件。发送二进制附件前请先暂停活跃的 goal 循环（其排队提示词仅支持文本）。不支持音频转写。

## 环境要求

- **Node.js ≥ 22**（桥接层用 `node:sqlite` 同步 tasks-index；ZCode CLI 运行时需要 Node ≥ 22.16——CLI 0.18.4 会读取 `DatabaseSync#isTransaction`，Node 22.15 及更早版本没有）
- ZCode CLI：从桌面应用内置路径自动发现，或位于 `PATH` 上，或通过 `ZCODE_BIN` 指定（见下文）
- ZCode 凭证位于 `~/.zcode/v2/config.json`（由 ZCode App 创建）

## 安装

```bash
npm install -g zcode-acp-server
```

会同时安装两个 bin：`zcode-acp-server`（编辑器调用）和 `zcode-acp`（统一 CLI）。在你的 ACP 客户端里配置启动它 —— 见下方的 **在 Zed 中配置** 或你的编辑器的 ACP 文档。

<details>
<summary>改为从源码安装</summary>

```bash
git clone https://github.com/william0wang/zcode-acp.git
cd zcode-acp-server
pnpm install
pnpm build
```

编译产物入口为 `dist/index.js`（同时作为 `zcode-acp-server` bin 暴露）。

</details>

## 在 Zed 中配置

将本服务端作为自定义 agent server 添加到 Zed。在 `~/.config/zed/settings.json`（Windows 上为 `%APPDATA%\Zed\settings.json`）中：

```jsonc
{
  "agent_servers": {
    "ZCode": {
      "type": "custom",
      "command": "zcode-acp-server",
      "env": {
        // 仅自定义安装时需要——CLI 会从桌面应用内置路径或 PATH 自动发现
        // （见下方表格）。
        "ZCODE_BIN": "/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs",
      },
    },
  },
}
```

从源码运行？改用 `"command": "node"` 与 `"args": ["/absolute/path/to/zcode-acp-server/dist/index.js"]`。

重启 Zed，然后从 agent 下拉菜单中选择 **ZCode**。

## 在编辑器里使用其他引擎

同一个 bridge 还可以让其他 ACP agent 代替 ZCode 引擎：**Antigravity**（`agy acp`）、**DeepSeek Harness**（`dsh --profile acp`）、**Pi**（通过内置的 pi Engine Adapter），以及在用户配置文件 `backends.custom` 下声明的任意 agent。每个引擎同时支持 ACP v1 和 v2——用哪个版本由编辑器在 `initialize` 时协商决定。

两种接入方式：

- **万能入口（Universal Entry）**——沿用上面的 `ZCode` 配置。新线程默认跑在 ZCode 上；在**第一条消息之前**发送 `/engine:<缩写>`（`/engine:agy`、`/engine:pi`、`/engine:dsh`，自定义引擎用它的 id）即可把线程换到该引擎，`/engine:zcode` 换回。线程还空着时，这些命令会出现在编辑器的斜杠菜单里。会话列表会显示所有引擎的线程，标题前带引擎名。
- **引擎入口（Engine Entry）**——每个引擎一条配置（`zcode-acp server --backend <kind>`），适合一个入口只放一个 agent。

`zcode-acp agents` 打印引擎表（含每个引擎的就绪状态）和每个入口可直接粘贴的配置（它不会替你改编辑器的设置）：

```bash
zcode-acp agents
```

说明：

- 使用前请先登录对应 agent——bridge 不做任何鉴权。Pi 需要单独安装（`npm i -g @earendil-works/pi-coding-agent`）并配置好模型（`pi auth login` 或设置 provider 的 API key）。
- 只有线程里还没有任何消息时才能换引擎。
- 终端 TUI（`zcode-acp`）仍然只跑 ZCode 引擎。

### 运行时：Bun（可选，更低内存）

bridge 和 hub 默认运行在 Node 上。如果检测到 Bun **>= 1.4**（`~/.bun/bin/bun`、Homebrew 或 `PATH`），它们会自动以 `bun --smol` 重新执行——每个进程的空闲 RSS 从约 81 MB 降至约 48 MB，并发运行多个会话时收益明显。在 macOS 和 Linux 上，这次交接是原地替换启动进程（`process.execve`，需要 Node 22.15+ 或 Bun；PID、stdio、退出码都不变），不会留下 Node 进程常驻在 bridge 旁边；更老的 Node 仍保持两个进程的形式。无需任何配置，安装 Bun 后重启编辑器/CLI 即可。Bun < 1.4 会被忽略（相对 Node 无优势）。

如需强制回退到 Node（排查问题时）：

```jsonc
"env": { "ZCODE_ACP_RUNTIME": "node" } // 写在编辑器配置中，或在 shell 中 export
```

#### 就地编译（仅限 Bun >= 1.4）

装有上述 Bun 时，bridge 还会在**你自己的机器上**把自己编译一次：对自身的 `dist/cli.js` 执行 `bun build --compile`（Mac 上约 3 秒，其他平台约 2 秒；产物约 95 MB，放在 `~/.zcode/v2/acp-compiled/`）。编译在磁盘上的代码更新之后立刻进行——`npm install -g` 和本地的 `pnpm build` 都会先编译刚写入的 dist，再启动任何进程——所以升级之后的每次启动（bridge、hub、serve）都直接运行这个可执行文件。在 Apple 芯片的 Mac 上，到 ACP 握手完成比「先 Node 再转 Bun」的路径快约 85 毫秒，因为启动时不再从磁盘解析和加载模块。编译时还会在安装位置把这个可执行文件启动一次——macOS 对每个新路径上的可执行文件都要做一次约一秒的评估——所以升级后的第一次启动和后续一样快。

`bun install -g` 和 `pnpm add -g` 默认不执行包的安装脚本，要先放行（`bun pm -g trust zcode-acp-server`、`pnpm approve -g --all`）。放行之前，bridge 的第一次启动会在后台编译（见下文），之后的每次启动都运行这个可执行文件。pnpm 即使放行了也一样：它在一个随后会被改名移走的临时目录里执行脚本，那次编译出来的产物不会被找到。

这只是优化，绝不是前提条件。触发编译的安装或构建会等它完成（Mac 上约 3 秒，最多 60 秒），但绝不会因它失败；没有 Bun 时什么都不编译。如果启动时仍然找不到可执行文件（安装时跳过了脚本、构建失败），就在后台为下一次启动编译，本次照旧按原方式运行——没有任何一次启动会等编译。构建失败会记一天，起不来的可执行文件会被丢弃，这两种情况下解释执行路径照常服务。每个版本各有一条缓存（按代码指纹区分），被替换掉的旧版本会在下一次构建成功时清除。可执行文件旁边仍需要一个真实的 Node 或 Bun，用于少数必须从磁盘读取的部分（TUI 的 Martty、系统钥匙串读取）；`zcode` 后端照旧运行在 Node 上。

```jsonc
"env": { "ZCODE_ACP_COMPILE": "0" } // 从不编译，也不运行可执行文件
"env": { "ZCODE_ACP_COMPILE": "1" } // 现在就编译（本次启动会等），然后运行它
```

注意：`zcode` 后端子进程始终需要真正的 Node（它依赖 Bun 未实现的 `node:sea`）——安装 Bun 只会改变 bridge/hub 的运行时，Node >= 22.16 仍是必需条件。bridge 会自行挑选能运行 CLI 的 Node；找不到时，会话会报错并列出每个被拒绝的 Node 以及升级方法。

### 各平台的 `ZCODE_BIN` 路径

CLI 按以下顺序解析：`ZCODE_BIN` → `PATH` 上的 `zcode` → ZCode 桌面应用内置的 `zcode.cjs`（桌面应用不会将其加入 `PATH`）。自动发现已覆盖下方的标准安装位置，大多数环境无需配置 `ZCODE_BIN`，仅自定义安装时需要设置。

Linux 上 `PATH` 这一步只匹配 JS 入口（npm 方式安装的 CLI）。deb、pacman 和 rpm 包会把桌面启动器注册为 `PATH` 上的 `zcode`，运行它打开的是 GUI 而不是 CLI，因此它让位于内置的 `zcode.cjs`，只有在找不到内置入口时才会被使用：

| 平台        | 内置 `zcode.cjs` 路径                                                                                        |
| ----------- | ------------------------------------------------------------------------------------------------------------ |
| **macOS**   | `/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs`                                                   |
| **Windows** | `%LOCALAPPDATA%\Programs\ZCode\resources\glm\zcode.cjs`                                                      |
| **Linux**   | `/opt/ZCode/resources/glm/zcode.cjs`（deb、pacman、rpm）· `/usr/lib/zcode/glm/zcode.cjs`（Arch `zcode-bin`） |

AppImage 没有固定路径——挂载（`--appimage-mount`）后把 `ZCODE_BIN` 指向 `<挂载点>/resources/glm/zcode.cjs`。

> 如果路径与实际安装不符，可用以下命令定位：
>
> ```bash
> # macOS / Linux
> find / -name zcode.cjs 2>/dev/null
> # Windows (PowerShell)
> Get-ChildItem -Path $env:LOCALAPPDATA,$env:APPDATA,'C:\Program Files' -Recurse -Filter zcode.cjs -ErrorAction SilentlyContinue
> ```

## 用户配置文件

所有用户偏好都可以统一维护在 `~/.config/zcode-acp/config.json`（或 `$XDG_CONFIG_HOME/zcode-acp/config.json`）。逐字段优先级：**配置文件 > 环境变量 > 内置默认值**——环境变量全部保留为回退，但推荐用文件配置（GUI 启动的编辑器和 hub 守护进程继承不到 shell 的环境变量）。读取是实时的：改完下一次使用即生效，无需重启。唯一例外是 `interaction.timeoutMs`——与它的环境变量一样，在 bridge 启动时解析一次。

```jsonc
{
  "lang": "zh", // 用户可见文案语言："zh" | "en"
  "debug": false, // 详细诊断日志（ZCODE_ACP_DEBUG=1）
  "session": {
    "mode": "yolo", // 新会话初始 mode：plan|build|edit|guarded|yolo|auto（guarded 需 3.15.1+ 后端，旧后端自动回退）
    "showCompletionStatus": true, // 回合成功结束时的助手状态行（默认 true）
    "pinDefaultModel": true, // 将新会话固定到 session/new 菜单展示的模型（默认 true）
    "defaultThoughtLevel": "high", // 新会话启动时的默认思考深度（不设 = 各模型自身默认值；模型不支持时忽略）
  },
  "autoCompact": { "threshold": 240000 }, // 上下文用到 N token 时自动压缩（不设 = 关闭）
  "goal": {
    "maxTurns": 100, // goal/auto 循环回合预算
    "mode": "backend", // "backend" 恢复旧的后端 /goal 路由
  },
  "interaction": { "timeoutMs": 0 }, // 权限请求等待上限，毫秒（0 = 一直等）
  "sandbox": { "enabled": false }, // 全局 Seatbelt 开关（路径放行：sandbox.json）
  "memory": { "enabled": false }, // ZCode 项目记忆：桥接会话像桌面端会话一样加载并保存 MEMORY.md（默认关闭）
  "remote": {/* 见远程访问 */},
  "quota": {
    "autoResume": true, // 额度耗尽时等待窗口重置后自动继续（工作流 + /auto）
    /* quota 卡片凭据 */
  },
}
```

非法值会在 stderr 警告一次并丢弃（环境变量回退生效），bridge 绝不改写该文件。

对于像 T3 Code 这样将最后一条助手消息展示为最终回复的客户端，可将 `session.showCompletionStatus` 设为 `false`（或 `ZCODE_ACP_SHOW_COMPLETION_STATUS=0`）。这会省略成功完成/缓存状态行，让正文回答保持可见。错误和取消警告仍会显示；结构化用量更新和 prompt 响应中的用量不受影响。

刻意不进文件的是：进程态变量（`ZCODE_ACP_RESUME_SESSION`、`ZCODE_ACP_REMOTE_ORIGIN`、`ZCODE_ACP_REMOTE_PIN_CWD`、`ZCODE_ACP_TUI_CLI_PID`）和启动引导变量（`ZCODE_BIN`、`ZCODE_NODE`、`ZCODE_HOME`、`ZCODE_PROVIDER`、`ZCODE_MODEL`、`ZCODE_DISALLOWED_TOOLS`）——前者承载单次运行状态，后者在任何配置可读之前就已解析。

## 环境变量

下表中所有 `ZCODE_ACP_*` 偏好类变量都有对应的配置文件字段（见[用户配置文件](#用户配置文件)），文件值优先。

| 变量                               | 默认值               | 用途                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ---------------------------------- | -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ZCODE_BIN`                        | _（自动发现）_       | ZCode CLI 二进制文件路径或其 `.cjs` 入口。解析顺序：此变量 → `PATH` 上的 `zcode` → 桌面应用内置路径                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `ZCODE_NODE`                       | _（自动发现）_       | 显式指定运行 `ZCODE_BIN` 的 Node 二进制（必须支持 `node:sqlite` 与 `node:sea`；4.0 CLI 两者都 import，bun 的 node 垫片会被拒绝）                                                                                                                                                                                                                                                                                                                                                                                                             |
| `ZCODE_PROVIDER`                   | _（首个已启用项）_   | 固定 `config.json` 中的 provider id（如 `builtin:zai-coding-plan`）。仅从该 provider 读取凭据，模型下拉列表也只列出其模型。不设置时保持默认"首个已启用 provider 生效"。与 `ZCODE_MODEL` 一起设置可固定具体模型：每个新会话创建后会立即切换到 `ZCODE_PROVIDER`/`ZCODE_MODEL`，若后端拒绝该组合则创建失败。                                                                                                                                                                                                                                    |
| `ZCODE_HOME`                       | `~/.zcode`           | 替换 `~/.zcode` 作为 ZCode 数据根目录。桥接层从此处读取的所有内容都会跟随切换：凭据/provider 配置（`<dir>/v2/config.json`）、惰性会话别名存储（`<dir>/v2/acp-lazy-sessions.json`）、桌面应用设置与任务索引（`<dir>/v2/setting.json`、`<dir>/v2/tasks-index.sqlite`）、用户 skills（`<dir>/skills`），以及包含插件/skill/MCP 启用状态的 CLI 配置（`<dir>/cli/config.json` + 插件缓存）。凭据与任务索引路径在启动时解析一次，请在启动桥接前设置。                                                                                              |
| `ZCODE_MODEL`                      | _（来自 config）_    | 覆盖当前使用的模型 id                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `ZCODE_ACP_PIN_DEFAULT_MODEL`      | `1`                  | 将每个新创建的会话固定到 `session/new` 菜单声明的模型（`configOptions.model.currentValue`）。惰性 `session/new` 尚未创建后端会话，该值是投影值；否则 `session/create` 会按后端自身默认模型（如桌面端当前账号系）启动，客户端因两者一致而跳过切换时就会跑到用户未选的模型。设为 `0`（或 `session.pinDefaultModel: false`）则改为继承后端默认。                                                                                                                                                                                                    |
| `ZCODE_DISALLOWED_TOOLS`           | _（Cron 工具）_      | 以空格或逗号分隔的工具名，从桥接层创建或恢复的每个会话中移除（作为后端的会话级 `toolDenylist` 下发——注册表层面的移除，工具既不会提供给模型也无法执行），并与内置默认值合并——默认禁用 `CronCreate CronList CronUpdate CronDelete`（桥接层无法应答后端的 `automation/*` 客户端请求，这些工具对模型可见但必然失败，见 #192）。`Bash(git *)` 这类规则形式会移除整个工具。匹配按精确工具名进行，不支持通配符（`mcp__*` 不会命中任何工具）；MCP 工具需写完整名称 `mcp__<server>__<tool>`。后端过旧不认 `toolDenylist` 时告警一次并在无策略下运行。 |
| `ZCODE_ENABLE_AUTOMATION_TOOLS`    | _（未设置）_         | 设为 `1` 取消对 Cron* 工具的默认禁用——仅对真正实现了后端 `automation/*` 端口的宿主有意义。                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `ZCODE_ACP_AUTO_COMPACT_THRESHOLD` | _（未设置）_         | 触发自动压缩的绝对 token 阈值。每次回合成功完成后（`end_turn`），若 `contextUsed >= 阈值`，服务端会自动调用 `session/compact` 压缩上下文，为下一个 prompt 腾出空间。设为 `0` 或不设置则禁用（默认）。例如 `240000` 表示上下文达 24 万 token 时触发压缩。压缩目标由 ZCode 后端决定。                                                                                                                                                                                                                                                          |
| `ZCODE_ACP_QUOTA_AUTO_RESUME`      | `1`                  | GLM 额度耗尽（业务码 1308 等）时等待窗口重置后自动继续：因额度停止的 `/auto` goal 循环会在窗口重置后重新进入回合，因额度停止的工作流运行会在配额卡片报告重置后从日志（journal）恢复。设为 `0` 恢复为人工介入暂停。等待由桥接层执行（定时器 + 周期性日志扫描），即使编辑器/App 休眠或断开连接也能正常工作。                                                                                                                                                                                                                                        |
| `ZCODE_ACP_MODE`                   | `yolo`               | 新创建会话的起始模式。取值为后端自身模式：`plan`、`build`、`edit`、`yolo`、`auto`。不设置时保持桥接层历史默认值 `yolo`（无限制）。仅影响会话创建，仍可通过模式下拉菜单按会话切换。                                                                                                                                                                                                                                                                                                                                                         |
| `ZCODE_ACP_DEBUG`                  | _（未设置）_         | 设为 `1` 可开启详细诊断日志（事件流、探测循环、状态更新）。默认安静——只输出警告类日志（后端管道错误、命令/权限失败、锁等待超时）。诊断桥接问题时开启；日志出现在 `Zed.log` 中，前缀为 `[zcode-acp]`。                                                                                                                                                                                                                                                                                                                                        |
| `ZCODE_ACP_REMOTE`                 | _（未设置）_         | 设为 `1` 启用[远程访问](#远程访问)——通过 WebSocket 向更多 ACP 客户端提供相同会话。                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `ZCODE_ACP_REMOTE_TOKEN`           | _（未设置）_         | 远程访问的鉴权 token。启用 `ZCODE_ACP_REMOTE=1` 时**必填**；缺失则远程保持禁用。                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `ZCODE_ACP_HUB_PORT`               | `8377`               | 机器级 hub 守护进程的端口。隧道只映射这一个端口。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `ZCODE_ACP_HUB_HOST`               | `127.0.0.1`          | hub 绑定地址。`0.0.0.0` 会暴露仅 token 保护的明文面——只用于容器化隧道 agent 所在的私网接口（见[远程访问](#远程访问)）。                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `ZCODE_ACP_REMOTE_PORT`            | `8378`               | bridge ACP 端点的起始回环端口。每个 bridge（每个编辑器窗口）自动递增取下一个空闲端口。                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `ZCODE_ACP_SANDBOX`                | _（未设置）_         | 设为 `1` 全局启用 macOS Seatbelt 沙箱限制 Agent 的文件写入（与用户配置 `sandbox.enabled` 等效）；路径放行统一配置在 `~/.config/zcode-acp/sandbox.json`（见[沙箱](#沙箱)）。                                                                                                                                                                                                                                                                                                                                                                  |
| `ZCODE_ACP_LANG`                   | _（继承）_           | 桥的用户可见文案（弹窗、状态/提示行、命令菜单描述）语言：`zh` 或 `en`。未设置时继承 ZCode App 的语言设置（`~/.zcode/v2/setting.json` 的 `localePreference`/`locale`），再退回 `LC_ALL`/`LC_MESSAGES`/`LANG` 区域设置，默认英文。                                                                                                                                                                                                                                                                                                             |
| `ZCODE_ACP_MEMORY_ENABLED`         | _（未设置）_         | 设为 `1` 为桥接会话启用 ZCode 项目记忆：后端的 runtime-preferences 握手按 `memoryEnabled: true` 应答，会话像桌面端会话一样加载并保存 `MEMORY.md`。默认关闭——该功能由桌面端宿主自行把关，桥接层未经同意就开启会改变每个会话的 prompt 结构。与用户配置里的 `memory.enabled` 等效（两者都设时文件优先）；每次后端进程启动时读取，已在运行的后端要等它重启才生效。                                                                                                                                                                               |
| `ZCODE_ACP_SHOW_COMPLETION_STATUS` | `1`                  | 将回合成功结束状态作为助手文本输出。设为 `0` 或 `false` 可省略；`session.showCompletionStatus` 优先于环境变量。错误和取消警告仍保持可见。                                                                                                                                                                                                                                                                                                                                                                                                    |

## 沙箱

可选的 macOS Seatbelt 写入隔离：单一全局开关（`ZCODE_ACP_SANDBOX=1`，或 `~/.config/zcode-acp/config.json` 里 `"sandbox": {"enabled": true}`），路径放行是两层的并集——机器全局的 `~/.config/zcode-acp/sandbox.json`（首次启动自动创建，预置 `~/go`、`~/.gradle`、`~/.m2` 等工具链目录模板）与各工作区自己的 `.zcode/acp/sandbox.json`；白名单之外的写入会弹放行/拒绝确认，"始终"决定可见地持久化到对应的那一层；放行后后端自动以加宽的 profile 重启并续接被中断的任务。完整手册（英文）：[docs/SANDBOX.md](docs/SANDBOX.md)。

## 远程访问

设置 `ZCODE_ACP_REMOTE=1` 后，bridge 会额外通过机器级 hub 守护进程把**相同的会话**暴露到 WebSocket——手机或浏览器可以旁观、驱动、甚至在本机已知项目里直接创建新会话，Zed 仍是主客户端。发现 API、隧道、鉴权与语义：[docs/REMOTE.md](docs/REMOTE.md)；客户端集成契约：[docs/REMOTE-CLIENTS.md](docs/REMOTE-CLIENTS.md)。

## 统一 CLI（`zcode-acp`）

本包所有能力收敛在一条命令下：交互式终端聊天 TUI（`zcode-acp`，基于 Martty）、套餐用量卡片（`zcode-acp quota`，GLM + Opencode Go + Ollama Cloud）、远程 hub 守护进程（`zcode-acp hub`）、编辑器调用的 stdio server（`zcode-acp server`），以及引擎表和各编辑器配置（`zcode-acp agents`）。TUI 按键与配额配置详见 [docs/CLI.md](docs/CLI.md)。

## 手动配置 Coding Plan 账号

在已安装受支持的 ZCode CLI 的前提下，在你的终端中运行以下命令：

```bash
zcode-acp setup --provider zai       # 或：bigmodel
```

在隐藏提示中输入你的个人 Coding Plan API key。请勿把密钥放到命令参数或环境变量标志中。setup 会通过原子替换和排他锁保存到仅所有者可读写的 `~/.zcode/v2/acp-accounts.json`（`ZCODE_HOME` 会改变 `.zcode` 根目录），绝不修改桌面端的 `config.json`、`setting.json` 或 `provider_config.json`。

显式配置的桥接账号会在**内存中**覆盖该系列的桌面端密钥与启用状态。其他 provider 及其顺序保持不变；使用 `ZCODE_PROVIDER=builtin:zai-coding-plan`（或 `builtin:bigmodel-coding-plan`）可指定用于模型发现和配额查询的账号。套餐模型列表来自已安装的公开目录。运行时账号请求头、模型发现与配额查询共用同一份合并后的凭据来源。保存时不会校验套餐资格或密钥有效性，将在首次 provider 请求时校验。配置完成后请重启已连接的客户端。如需恢复为仅使用桌面端凭据，从私有账号文件中删除对应系列的条目即可（保留版本 `1` 及其他账号条目）。

这是手动终端配置，而非交互式 ACP 认证方法。T3 Code 及其他客户端可继续使用桥接层已声明的 agent-handled 认证；不会新增 OAuth/验证码流程或其他远程登录机制。

如果 setup 在保存过程中被强行中止，可能会留下 `acp-accounts.json.lock` 目录。确认没有 setup 进程在运行后，删除该空锁目录并重试。也可能会留下 `acp-accounts.json.<id>.tmp` 文件；该文件虽为仅所有者可读，但可能包含密钥，请将其删除。setup 会拒绝格式错误、符号链接或权限过宽的账号文件，且绝不覆盖。桥接层会带着警告忽略此类文件，并继续使用桌面端凭据。修复或删除该文件后再重新运行 setup。

## ACP Registry

本服务端兼容 [ACP Registry](https://agentclientprotocol.com/get-started/registry)。它在 `initialize` 时声明一个 `agent` 类型的认证方法——凭据来自桌面端配置或通过手动终端 setup 创建的私有桥接账号，**编辑器侧无需配置任何凭据**。

Registry 提交资产位于 [`registry/zcode-acp/`](registry/zcode-acp/)（`agent.json` + `icon.svg`）。包发布到 npm 后，将该目录复制到 [`agentclientprotocol/registry`](https://github.com/agentclientprotocol/registry) 的 fork 中并提 PR——CI 会校验 `agent.json` schema、图标，以及 `initialize` 返回的 `authMethods` 非空。

## 开发

```bash
pnpm install
pnpm build       # tsc → dist/
pnpm typecheck   # tsc --noEmit
pnpm lint        # eslint（警告为建议性质；错误会导致 CI 失败）
pnpm test        # vitest
pnpm format      # prettier on src/
```

CI 会在每次 push 和 pull request 时运行 `typecheck`、`lint`、`build` 和 `test` —— 推送前请在本地跑一遍（见 [CONTRIBUTING.md](CONTRIBUTING.md)）。

> **提示（Node 版本管理）**：本项目通过根目录的 `.node-version` 锁定 Node 22，
> 推荐配合 [fnm](https://github.com/Schniz/fnm) 或 [nvm](https://github.com/nvm-sh/nvm)
> 使用 —— 进入目录即自动切换到 Node 22。pnpm 的版本由本地环境（corepack）管理。

## 架构

服务端按 ACP 协议分层组织：

- `backend/` —— ZCode 子进程客户端：spawn、reader-loop 多路复用、事件流监听、同步请求/响应
- `translators/` —— 将 ZCode 事件转为 ACP `session/update` 通知（事件流 + 快照 diff）
- `interaction/` —— 将 ZCode `interaction/*` 服务端请求桥接到 ACP，优先 `elicitation/create`，回退 `session/request_permission`（工具授权、ExitPlanMode、AskUserQuestion）
- `handlers/` —— ACP 方法处理器（`session/new`、`session/prompt` 等）和 turn 引擎
- `config/` —— model / mode / thought-level 的 configOptions 和运行时模型切换
- `remote/` —— 可选的远程访问：回环 ACP 端点、多客户端广播、hub 注册
- `quota/` —— GLM Coding Plan / Opencode Go / Ollama Cloud 用量 API 客户端（`/quota` 命令、`zcode-acp quota` 子命令）
- `server.ts` —— 共享状态和处理器注册
- `index.ts` —— 通过 ACP SDK 的 stdio 连接

完整架构说明见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

## 版本兼容性

| ZCode CLI 版本 |  支持  | 说明                                                                                                                                                                                                                                                                            |
| :------------: | :----: | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **>= 0.16.0**  |  完整  | 上游移除了 steer/rewind（迁移至 v4 conversation API）；桥接层随之移除了 `session/steer`、`session/rewind`、`session/rewindCascade` 扩展以及 `/steer`、`/rewind` 斜杠命令。回合中转向通过跨适配器 `_session/steering` 扩展重新提供（`v4/command` sendText；见 [docs/PROTOCOL.md](docs/PROTOCOL.md)） |
| **>= 0.15.0**  |  完整  | 所有扩展方法可用                                                                                                                                                                                                                                                                |
| **>= 0.14.8**  |  完整  | 事件流推送、所有扩展方法                                                                                                                                                                                                                                                        |
|  **< 0.14.8**  | 不兼容 | 无事件流订阅能力                                                                                                                                                                                                                                                                |

## 文档

- [架构](docs/ARCHITECTURE.md) —— 事件流、双路径去重、模块职责
- [协议](docs/PROTOCOL.md) —— ZCode JSON-RPC 协议细节
- [配置选项](docs/CONFIG-OPTIONS.md) —— configOptions、model 值编码、`_meta.zcode` provider 元数据（ACP 客户端集成指南）
- [沙箱](docs/SANDBOX.md) —— 沙箱完整手册（开关、白名单、弹窗、验证）
- [远程访问](docs/REMOTE.md) —— hub、发现 API、隧道、远程创建会话
- [统一 CLI](docs/CLI.md) —— 交互式 TUI、配额卡片、hub/server 子命令
- [远程客户端](docs/REMOTE-CLIENTS.md) —— 远程访问集成契约（发现、传输、恢复）
- [回放指南](docs/REPLAY-GUIDE.md) —— 基于尾部回放构建客户端 UI
- [开发](docs/DEVELOPMENT.md) —— 本地开发、调试、新增扩展方法
- [故障排查](docs/TROUBLESHOOTING.md) —— 常见问题排查

## 贡献

欢迎贡献！请阅读 [CONTRIBUTING.md](CONTRIBUTING.md) 了解环境搭建、代码风格、commit 约定和 PR 检查清单。重要变更记录在 [CHANGELOG.md](CHANGELOG.md)。

感谢每一位贡献者（由[贡献者图谱](https://github.com/william0wang/zcode-acp/graphs/contributors)自动生成，覆盖全部历史贡献者）：

<a href="https://github.com/william0wang/zcode-acp/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=william0wang/zcode-acp" alt="贡献者" />
</a>

## 相关项目

- [glm-acp-agent](https://github.com/stefandevo/glm-acp-agent) —— 自包含的 ACP agent，直接调用 GLM API；zcode-acp 则桥接真实的 `zcode app-server`，继承其完整的官方 harness。
- [claude-agent-acp](https://github.com/agentclientprotocol/claude-agent-acp) / [codex-acp](https://github.com/agentclientprotocol/codex-acp) —— Claude 与 Codex CLI 的官方 ACP 适配器；zcode-acp 是同一思路在 ZCode CLI 上的实现。
- [zcode-open-bridge](https://github.com/tizerluo/zcode-open-bridge) —— 一个社区 Python 实现，将 ZCode 接入 MCP/ACP 生态。本项目参考了它的桥接架构和若干处理策略。

## 致谢

- [Agent Client Protocol](https://agentclientprotocol.com/)（Apache-2.0）—— ACP 协议规范
- [ZCode](https://zcode.z.ai) / [智谱 Z.AI](https://z.ai) —— GLM 模型与 ZCode CLI
- [zcode-open-bridge](https://github.com/tizerluo/zcode-open-bridge) —— 参考实现，本项目的设计借鉴了它的桥接架构

## 隐私

**无遥测、无追踪** —— 本服务端不向任何方上报任何信息。除 ACP SDK 外唯一运行时依赖是 `zod`。

你的提示词、代码、文件内容通过**本地管道**在编辑器与 ZCode 后端之间中转；这些数据会到达 GLM 云端 API，仅因 ZCode 后端本身为推理而发送——本服务端不增加任何额外去向。

| 方面 | 做什么 & 为什么                                                                                                                                                                                                                                                                                                                                   |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 网络 | 全代码库仅一处对外请求：配额 GET（`open.bigmodel.cn` / `api.z.ai`），只带 API key —— 为查询用量数字，不发送用户内容                                                                                                                                                                                                                               |
| 凭据 | Desktop 凭据或仅所有者可读写的 `~/.zcode/v2/acp-accounts.json` 用于认证原生请求和配额查询。手动 setup 只写入这个私有文件，不修改 Desktop 设置。从不记录日志。OAuth 仍由 ZCode 处理                                                                                                                                                                |
| 磁盘 | 除非运行 `zcode-acp setup`，否则不创建任何新文件。setup 以原子替换方式写入仅所有者可读写（0600）的 `~/.zcode/v2/acp-accounts.json`，保存期间临时使用 `acp-accounts.json.lock` 目录和 `.tmp` 文件。其余只写入已存在的 `~/.zcode/v2/tasks-index.sqlite` —— 这是**将会话同步到 ZCode App**，使其出现在历史列表和全文搜索中（存会话标题和首条提示词） |
| 日志 | 诊断信息输出到 stderr，用于排查桥接问题。即使开启 `ZCODE_ACP_DEBUG=1`，也绝不记录提示词/代码/密钥                                                                                                                                                                                                                                                 |

## 许可证

Apache-2.0。本项目沿用上游 ACP 规范的同一许可证。

## 免责声明

本项目为独立的社区项目，与智谱 Z.AI 官方无任何隶属、认可或赞助关系。ZCode 是智谱 Z.AI 的产品。

### 模型选择歧义

当多个 provider 暴露相同的模型 ID 时，`/model <id>` 存在歧义会被拒绝。请使用模型选择器中展示的带 provider 限定前缀的值。在获取到经过验证的后端目录之前，初始选择器可能会使用本地配置。
