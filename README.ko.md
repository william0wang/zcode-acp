# zcode-acp-server

[![CI](https://github.com/william0wang/zcode-acp/actions/workflows/ci.yml/badge.svg)](https://github.com/william0wang/zcode-acp/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)

**[English](README.md)** | **[简体中文](README.zh-CN.md)** | 한국어

이 프로젝트는 독립형 [Agent Client Protocol](https://agentclientprotocol.com/)(ACP) 서버입니다. 헤드리스 **ZCode** app-server를 [Zed](https://zed.dev), JetBrains IDE 같은 ACP 호환 에디터에 연결합니다.

이 서버는 ZCode 헤드리스 app-server(`zcode app-server --stdio`)를 자식 프로세스로 실행하고 내부 이벤트 스트림을 ACP `session/update` 알림으로 변환합니다. ZCode의 인터랙션 채널도 ACP로 브리지합니다(클라이언트가 지원하면 `elicitation/create`를 우선 사용하고 아니면 `session/request_permission`으로 폴백). 덕분에 에디터에서 네이티브 수준의 코딩 에이전트 경험을 그대로 사용할 수 있습니다.

## 왜 zcode-acp인가

- **에디터 네이티브 경험** - 스트리밍 diff, 권한 프롬프트, 플랜 모드가 Zed / JetBrains 자체 에이전트 패널에서 동작합니다. 별도 터미널을 나란히 띄울 필요가 없습니다.
- **재구현이 아닌 공식 하네스** - 실제 `zcode app-server`를 구동하므로 네이티브 도구, 스킬, MCP, 슬래시 커맨드, 자동 압축, 세션 재개/포크를 모두 쓸 수 있습니다.
- **에디터 밖에서도 확장** - 대화형 터미널 채팅(`zcode-acp`, [Martty](https://github.com/openma-ai/Martty) 기반 TUI, SSH 환경 지원), 같은 세션에 대한 모바일/웹 접속(`zcode-acp-remote`), 선택적 쓰기 전용 샌드박스를 제공합니다. 자격 증명은 `~/.zcode`에 그대로 유지됩니다.

실제 ZCode 클라이언트를 구동하므로 기존 GLM Coding Plan이 그대로 적용됩니다. 현재 플랜 혜택(150% 쿼터 보너스, 일반 API 대비 우선 라우팅)과 정액제 요금 구조도 공식 앱과 동일합니다. 에디터 설정에 별도 API 키를 넣을 필요도 없습니다.

## 상태

활발히 개발 중입니다. 핵심 브리지, 슬래시 커맨드 및 ZCode 확장 기능, 자동 압축, 모바일/웹 클라이언트용 원격 접속, 쿼터 API가 구현되어 있습니다. 향후 계획은 프로젝트 보드에 있습니다.

## 프롬프트 첨부 파일

ACP 임베디드 리소스는 전달된 내용을 보존합니다. 텍스트는 프롬프트에 포함됩니다. PDF/이미지 바이트는 URI가 읽을 수 있는 로컬 파일이 아니더라도 네이티브 첨부 파일로 전달됩니다. 브리지는 그 외 바이너리 리소스를 `$ZCODE_HOME/v2/acp-attachments`(기본값 `~/.zcode/v2/acp-attachments`) 아래에 비공개 권한으로 스테이징합니다. 리소스 링크는 참조로 남기고 원격 URI는 다운로드하지 않습니다.

프롬프트는 블록 최대 100개, 디코딩 기준 콘텐츠 50 MiB까지 허용합니다. 이미지당 제한은 10 MiB입니다. 스테이징된 파일은 비공개 권한으로 저장되며 네이티브 도구 읽기와 세션 재개를 위해 남아 있습니다. 해당 세션이 더 이상 필요하지 않으면 직접 삭제해야 합니다. 변환에 실패하면 브리지가 해당 요청에서 생성한 파일을 롤백합니다. 바이너리 첨부 파일을 보내기 전에는 활성 goal 루프를 일시 중지하세요(큐에 쌓인 프롬프트는 텍스트만 지원합니다). 오디오 텍스트 변환은 지원하지 않습니다.

## 요구 사항

- **Node.js >= 22** (브리지가 tasks-index 동기화에 `node:sqlite`를 사용하며 ZCode CLI 런타임은 Node >= 22.16이 필요합니다 — CLI 0.18.4는 Node 22.15 이하에 없는 `DatabaseSync#isTransaction`을 읽습니다)
- ZCode CLI: 데스크톱 앱 번들에서 자동 탐지되거나, `PATH`에 있거나, `ZCODE_BIN`으로 지정 (아래 참고)
- `~/.zcode/v2/config.json`의 ZCode 자격 증명 (ZCode 앱에서 생성)

## 설치

```bash
npm install -g zcode-acp-server
```

바이너리 두 개가 함께 설치됩니다: `zcode-acp-server`(에디터가 실행)와 `zcode-acp`(통합 CLI). 아래 **Zed 설정** 또는 사용 중인 에디터의 ACP 문서를 참고해 실행하도록 구성하세요.

<details>
<summary>소스에서 설치하기</summary>

```bash
git clone https://github.com/william0wang/zcode-acp.git
cd zcode-acp-server
pnpm install
pnpm build
```

컴파일된 진입점은 `dist/index.js`입니다(`zcode-acp-server` bin으로도 노출됩니다).

</details>

## Zed 설정

Zed에 커스텀 에이전트 서버로 추가합니다. `~/.config/zed/settings.json`(Windows에서는 `%APPDATA%\Zed\settings.json`)에 다음을 넣으세요:

```jsonc
{
  "agent_servers": {
    "ZCode": {
      "type": "custom",
      "command": "zcode-acp-server",
      "env": {
        // 커스텀 설치 경로일 때만 필요합니다 - CLI는 데스크톱 앱 번들이나
        // PATH에서 자동으로 탐지됩니다(아래 표 참고).
        "ZCODE_BIN": "/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs",
      },
    },
  },
}
```

소스에서 직접 실행하려면 `"command": "node"`와 `"args": ["/absolute/path/to/zcode-acp-server/dist/index.js"]`를 사용하세요.

Zed를 재시작한 뒤 에이전트 드롭다운에서 **ZCode**를 선택합니다.

## 에디터에서 다른 엔진 사용

같은 브리지가 ZCode 엔진 대신 다른 ACP 에이전트도 실행할 수 있습니다: **Antigravity**(`agy acp`), **DeepSeek Harness**(`dsh --profile acp`), **Pi**(번들된 pi Engine Adapter 경유), 그리고 사용자 설정 파일의 `backends.custom`에 선언한 모든 에이전트. 각 엔진은 ACP v1과 v2를 모두 지원하며, 어느 쪽을 쓸지는 에디터가 `initialize`에서 협상합니다.

두 가지 연결 방법:

- **Universal Entry** — 위의 `ZCode` 설정을 그대로 사용합니다. 새 스레드는 기본적으로 ZCode에서 실행되고, **첫 메시지를 보내기 전에** `/engine:<약어>`(`/engine:agy`, `/engine:pi`, `/engine:dsh`, 커스텀 엔진은 해당 id)를 보내면 그 엔진으로 옮겨갑니다. `/engine:zcode`를 보내면 다시 ZCode로 돌아옵니다. 스레드가 아직 비어 있는 동안에는 이 명령들이 에디터의 슬래시 메뉴에 표시됩니다. 세션 목록에는 모든 엔진의 스레드가 엔진 이름과 함께 나타납니다.
- **Engine Entry** — 엔진별로 설정 하나(`zcode-acp server --backend <kind>`), 하나의 항목에 에이전트 하나.

`zcode-acp agents`는 엔진 표(각 엔진의 준비 상태 포함)와 모든 항목에 바로 붙여넣을 수 있는 설정을 출력합니다(에디터의 설정 파일은 직접 수정하지 않습니다):

```bash
zcode-acp agents
```

참고:

- 사용하기 전에 해당 에이전트에 로그인하세요 — 브리지는 인증을 대신 처리하지 않습니다. Pi는 따로 설치해야 합니다(`npm i -g @earendil-works/pi-coding-agent`). 모델도 구성되어 있어야 합니다(`pi auth login` 또는 provider API 키).
- 스레드에 메시지가 하나도 없을 때만 엔진을 바꿀 수 있습니다.
- 터미널 TUI(`zcode-acp`)는 계속 ZCode 엔진만 실행합니다.

### 런타임: Bun (선택 사항, 메모리 절감)

브리지와 허브는 기본적으로 Node에서 실행됩니다. Bun **>= 1.4**가 설치되어 있으면(`~/.bun/bin/bun`, Homebrew 또는 `PATH`) 자동으로 `bun --smol`로 재실행됩니다. 프로세스당 유휴 RSS가 약 81 MB에서 약 48 MB로 줄어들므로 여러 세션을 동시에 실행할 때 효과가 큽니다. macOS와 Linux에서는 이 handover가 시작 프로세스를 그 자리에서 교체하므로(`process.execve`, Node 22.15+ 또는 Bun 필요; PID·stdio·종료 코드 그대로) 브리지 옆에 Node 프로세스가 남지 않으며, 더 오래된 Node에서는 프로세스 두 개 형태가 유지됩니다. 별도 설정은 필요 없습니다. Bun을 설치한 뒤 에디터/CLI를 재시작하면 됩니다. Bun < 1.4는 무시됩니다(Node 대비 이점이 없음).

문제 해결 등의 이유로 기존 동작을 강제하려면 다음을 설정하세요:

```jsonc
"env": { "ZCODE_ACP_RUNTIME": "node" } // 에디터 설정에 넣거나 셸에서 export
```

#### 제자리 컴파일 (Bun >= 1.4 전용)

위 Bun이 있으면 브리지는 **사용자의 머신에서** 자기 자신을 한 번 컴파일하기도 합니다. 자신의 `dist/cli.js`에 대해 `bun build --compile`을 실행합니다(Mac에서 약 3초, 그 외 약 2초; 약 95 MB 실행 파일이 `~/.zcode/v2/acp-compiled/`에 저장됨). 이 빌드는 디스크의 코드가 바뀐 직후에 실행됩니다. `npm install -g`과 로컬 `pnpm build`는 방금 기록한 dist를 어떤 프로세스가 시작되기 전에 먼저 컴파일하므로, 업그레이드 이후의 모든 실행 — 브리지, 허브, serve — 은 그 실행 파일을 직접 구동합니다. Apple 실리콘 Mac에서 ACP 핸드셰이크까지 Node에서 Bun으로 넘어가는 경로보다 약 85 ms 빨라지는데, 시작할 때 디스크에서 모듈을 파싱하거나 resolve하는 일이 없어지기 때문입니다. 빌드 때에는 설치된 위치에서 실행 파일을 한 번 시작하기도 합니다. macOS가 새 경로의 실행 파일을 검사하는 데 약 1초가 걸리기 때문이며, 덕분에 업그레이드 후 첫 실행도 나머지 실행만큼 빠릅니다.

`bun install -g`와 `pnpm add -g`는 패키지의 설치 스크립트를 신뢰하기 전까지 실행하지 않습니다(`bun pm -g trust zcode-acp-server`, `pnpm approve -g --all`). 그 전에는 브리지의 첫 실행이 백그라운드 빌드를 시작하고(아래 참고) 그 이후의 모든 실행은 실행 파일을 구동합니다. 스크립트를 승인한 pnpm에서도 마찬가지인데, pnpm은 스크립트를 나중에 이름을 바꿔 치우는 임시 디렉터리에서 실행하기 때문에 그 빌드로 만든 실행 파일은 찾을 수 없습니다.

이것은 최적화일 뿐 요구 사항이 아닙니다. 이 빌드를 일으키는 설치나 빌드는 빌드가 끝나기를 기다리지만(Mac에서 약 3초, 최대 60초) 빌드 때문에 실패하지는 않으며, Bun이 없으면 아무것도 빌드하지 않습니다. 그래도 실행 시점에 실행 파일이 없으면(스크립트를 건너뛴 설치, 실패한 빌드) 다음 실행을 위해 백그라운드로 빌드를 시작하고 해당 실행은 예전 방식대로 진행합니다. 어떤 실행도 빌드를 기다리지 않습니다. 실패한 빌드는 하루 동안 기억되고, 시작되지 않는 실행 파일은 버려지며, 두 경우 모두 인터프리터 경로가 계속 동작합니다. 릴리스마다 자체 항목이 만들어지고(코드 핑거프린트가 키), 교체된 빌드의 항목은 다음 빌드가 성공할 때 제거됩니다. 실행 파일 옆에는 디스크에서 읽어야 하는 소수의 부분(TUI의 Martty, OS 키링 읽기)을 위해 여전히 실제 Node 또는 Bun이 필요하며, `zcode` 백엔드는 이전처럼 Node에서 실행됩니다.

```jsonc
"env": { "ZCODE_ACP_COMPILE": "0" } // 실행 파일을 빌드하지도 실행하지도 않음
"env": { "ZCODE_ACP_COMPILE": "1" } // 지금 빌드하고(이 실행은 기다림) 그다음 실행
```

참고: `zcode` 백엔드 자식 프로세스는 항상 실제 Node가 필요합니다(`node:sea`를 사용하는데 Bun은 이를 구현하지 않음). Bun 설치는 브리지/허브의 런타임만 바꿉니다. Node >= 22.16 요구 사항은 변하지 않습니다. 브리지가 CLI를 실행할 수 있는 Node를 스스로 찾으며, 없으면 세션이 거부된 Node 목록과 업그레이드 방법을 담은 메시지와 함께 실패합니다.

### 플랫폼별 `ZCODE_BIN` 경로

CLI는 다음 순서로 탐색됩니다: `ZCODE_BIN` -> `PATH`의 `zcode` -> ZCode 데스크톱 앱 번들 내 `zcode.cjs`(앱은 이를 `PATH`에 추가하지 않습니다). 자동 탐지가 아래 표준 설치 경로를 모두 커버합니다. 그래서 대부분의 환경에서는 `ZCODE_BIN`을 설정할 필요가 없고 커스텀 설치일 때만 지정하면 됩니다.

Linux에서는 `PATH` 단계가 JS 진입점(npm 스타일 CLI 설치)만 매칭합니다. deb, pacman, rpm 패키지는 데스크톱 런처를 `PATH`의 `zcode`로 등록합니다. 이를 실행하면 CLI가 아니라 GUI가 열립니다. 따라서 Linux의 `PATH` 단계는 번들된 `zcode.cjs`보다 뒤로 밀리며 번들을 찾지 못한 경우에만 사용됩니다:

| 플랫폼      | 번들된 `zcode.cjs` 경로                                                                                     |
| ----------- | ----------------------------------------------------------------------------------------------------------- |
| **macOS**   | `/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs`                                                  |
| **Windows** | `%LOCALAPPDATA%\Programs\ZCode\resources\glm\zcode.cjs`                                                     |
| **Linux**   | `/opt/ZCode/resources/glm/zcode.cjs` (deb, pacman, rpm) / `/usr/lib/zcode/glm/zcode.cjs` (Arch `zcode-bin`) |

AppImage는 고정 경로가 없으므로 마운트(`--appimage-mount`)한 뒤 `ZCODE_BIN`을 `<mount>/resources/glm/zcode.cjs`로 지정하세요.

> 경로가 실제 설치 위치와 다르면 아래 명령으로 찾을 수 있습니다:
>
> ```bash
> # macOS / Linux
> find / -name zcode.cjs 2>/dev/null
> # Windows (PowerShell)
> Get-ChildItem -Path $env:LOCALAPPDATA,$env:APPDATA,'C:\Program Files' -Recurse -Filter zcode.cjs -ErrorAction SilentlyContinue
> ```

## 사용자 설정 파일

모든 사용자 설정은 `~/.config/zcode-acp/config.json`(또는 `$XDG_CONFIG_HOME/zcode-acp/config.json`) 한 곳에서 관리할 수 있습니다. 필드별 우선순위는 **설정 파일 > 환경 변수 > 내장 기본값**입니다. 모든 환경 변수는 폴백으로 계속 동작합니다. 다만 GUI로 실행되는 에디터나 hub 데몬은 셸 환경 변수를 상속받지 못하므로 설정 파일 사용을 권장합니다. 브리지는 파일을 실시간으로 읽으므로 수정 내용이 재시작 없이 다음 사용부터 바로 반영됩니다. 유일한 예외는 `interaction.timeoutMs`로, 해당 환경 변수와 마찬가지로 브리지 시작 시 한 번만 해석됩니다.

```jsonc
{
  "lang": "zh", // 사용자 표시 문자열 언어: "zh" | "en"
  "debug": false, // 상세 진단 로그 (ZCODE_ACP_DEBUG=1)
  "session": {
    "mode": "yolo", // 초기 모드: plan|build|edit|guarded|yolo|auto (guarded는 3.15.1+, 구버전 백엔드에서는 폴백)
    "showCompletionStatus": true, // 정상 턴 종료 시 어시스턴트 상태 줄 표시 (기본값 true)
    "pinDefaultModel": true, // 새 세션을 session/new 메뉴에 표시된 모델로 고정 (기본값 true)
    "defaultThoughtLevel": "high", // 새 세션의 기본 추론(thought) 수준 (미설정 = 모델별 기본값, 미지원 모델에서는 무시)
  },
  "autoCompact": { "threshold": 240000 }, // 사용 토큰이 N에 도달하면 자동 압축 (미설정 = 비활성화)
  "goal": {
    "maxTurns": 100, // goal/auto 루프 최대 라운드 수
    "mode": "backend", // "backend"로 설정하면 기존 백엔드 /goal 라우팅 복원
  },
  "interaction": { "timeoutMs": 0 }, // 권한 요청 대기 제한 시간(ms, 0 = 무제한 대기)
  "sandbox": { "enabled": false }, // 전역 Seatbelt 스위치 (경로 허용 목록: sandbox.json)
  "memory": { "enabled": false }, // ZCode 프로젝트 메모리: 브리지 세션도 데스크톱 앱처럼 MEMORY.md를 로드 및 저장 (기본값 꺼짐)
  "remote": {/* 원격 접속 참고 */},
  "quota": {
    "autoResume": true, // 사용량 한도 해제까지 대기 후 자동 재개 (워크플로우 + /auto)
    /* 쿼터 카드 자격 증명 */
  },
}
```

브리지는 잘못된 값이 있으면 stderr에 경고를 출력하고 그 값을 무시합니다(환경 변수 폴백이 적용됨). 설정 파일 자체는 절대 수정하지 않습니다.

T3 Code처럼 마지막 어시스턴트 메시지를 최종 응답으로 표시하는 클라이언트에서는 `session.showCompletionStatus`를 `false`(또는 `ZCODE_ACP_SHOW_COMPLETION_STATUS=0`)로 설정하세요. 이렇게 하면 정상 완료/캐시 상태 줄이 생략되어 실제 답변이 그대로 표시됩니다. 오류 및 취소 경고는 계속 표시됩니다. 구조화된 사용량 업데이트와 프롬프트 응답의 사용량 정보도 유지됩니다.

의도적으로 파일 설정에서 제외된 항목: 프로세스별 내부 전달 변수(`ZCODE_ACP_RESUME_SESSION`, `ZCODE_ACP_REMOTE_ORIGIN`, `ZCODE_ACP_REMOTE_PIN_CWD`, `ZCODE_ACP_TUI_CLI_PID`)와 시작 시점 부트스트랩 변수(`ZCODE_BIN`, `ZCODE_NODE`, `ZCODE_HOME`, `ZCODE_PROVIDER`, `ZCODE_MODEL`, `ZCODE_DISALLOWED_TOOLS`)는 실행별 상태를 담거나 설정 파일을 읽기 전에 한 번만 해석되기 때문입니다.

## 환경 변수

아래 표의 모든 `ZCODE_ACP_*` 설정 변수는 [사용자 설정 파일](#사용자-설정-파일)에 대응하는 필드가 있으며, 설정 파일 값이 우선합니다.

| 변수                               | 기본값           | 용도                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ---------------------------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ZCODE_BIN`                        | _(자동 탐지)_    | ZCode CLI 바이너리 또는 `.cjs` 진입점 경로. 탐색 순서: 이 변수 -> `PATH`의 `zcode` -> 데스크톱 앱 번들                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `ZCODE_NODE`                       | _(탐지됨)_       | `ZCODE_BIN`을 실행할 Node 바이너리를 직접 지정합니다. `node:sea`를 지원하는 Node 22.16 이상이어야 합니다(4.0 CLI는 둘 다 필요로 하며 `DatabaseSync#isTransaction`을 읽으므로, Bun의 node 심(shim)과 Node < 22.16은 거부됨). CLI를 실행할 수 있는 Node가 머신에 없으면 세션이 거부된 Node 목록과 업그레이드 방법을 담은 메시지와 함께 실패합니다                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `ZCODE_PROVIDER`                   | _(첫 활성 항목)_ | `config.json`의 프로바이더 ID를 고정합니다(예: `builtin:zai-coding-plan`). 자격 증명은 해당 프로바이더에서만 읽으며 모델 드롭다운에도 그 프로바이더의 모델만 표시합니다. 미설정 시 기본 동작인 "첫 번째 활성 프로바이더 우선"을 따릅니다. `ZCODE_MODEL`과 함께 지정하면 정확한 모델까지 고정합니다. 이때 새 세션은 생성 직후 `ZCODE_PROVIDER`/`ZCODE_MODEL`로 전환되고, 백엔드가 이 조합을 거부하면 세션 생성이 실패합니다.                                                                                                                                                                                                                                                                                                                                                     |
| `ZCODE_HOME`                       | `~/.zcode`       | ZCode 데이터 루트로 `~/.zcode` 대신 사용할 디렉터리입니다. 브리지가 이 루트에서 읽는 항목은 모두 이 설정을 따릅니다: 자격 증명/프로바이더 설정(`<dir>/v2/config.json`), 지연 세션 별칭 저장소(`<dir>/v2/acp-lazy-sessions.json`), 데스크톱 앱 설정 및 작업 인덱스(`<dir>/v2/setting.json`, `<dir>/v2/tasks-index.sqlite`), 사용자 스킬(`<dir>/skills`), 플러그인/스킬/MCP 활성화가 담긴 CLI 설정(`<dir>/cli/config.json` + 플러그인 캐시). 자격 증명과 작업 인덱스 경로는 시작 시 한 번만 해석하므로 브리지를 실행하기 전에 설정하세요.                                                                                                                                                                                                                                         |
| `ZCODE_MODEL`                      | _(설정값 사용)_  | 활성 모델 ID를 재정의합니다.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `ZCODE_ACP_PIN_DEFAULT_MODEL`      | `1`              | 새로 만든 세션을 `session/new` 메뉴에 표시된 모델(`configOptions.model.currentValue`)로 고정합니다. 지연 `session/new` 시점에는 아직 백엔드 세션이 없으므로 메뉴 값은 예측값입니다. 고정하지 않으면 `session/create`는 백엔드 자체 기본값(예: 데스크톱 활성 계정 계열)으로 시작하는데, 이 값은 메뉴 값과 다를 수 있습니다. 그러면 두 값이 같다고 보고 모델 전환을 건너뛴 클라이언트에서는 사용자가 선택한 적 없는 모델이 실행됩니다. 백엔드 기본값을 그대로 쓰려면 `0`(또는 `session.pinDefaultModel: false`)으로 설정하세요.                                                                                                                                                                                                                                                   |
| `ZCODE_DISALLOWED_TOOLS`           | _(Cron 도구)_    | 브리지가 생성하거나 재개하는 모든 세션에서 제거할 도구 이름 목록입니다(공백 또는 쉼표로 구분). 목록은 백엔드의 세션별 `toolDenylist`로 전달됩니다. 도구가 레지스트리 수준에서 제거되므로 모델에 노출되지 않고 실행할 수도 없습니다. 여기에 `CronCreate CronList CronUpdate CronDelete`를 막는 내장 기본값이 병합됩니다. 브리지는 백엔드의 `automation/*` 클라이언트 요청을 처리할 수 없어서, 이 도구들은 노출되더라도 동작하지 않기 때문입니다(#192 참고). `Bash(git *)` 같은 규칙 형태는 도구 전체를 제거합니다. 정확한 도구 이름만 매칭하고 와일드카드는 지원하지 않습니다. `mcp__*`는 아무것도 매칭하지 않으므로 MCP 도구는 `mcp__<server>__<tool>` 전체 이름으로 지정하세요. `toolDenylist`를 지원하지 않는 구버전 백엔드에서는 경고를 한 번 출력하고 정책 없이 실행합니다. |
| `ZCODE_ENABLE_AUTOMATION_TOOLS`    | _(미설정)_       | `1`로 설정하면 Cron* 도구를 더 이상 막지 않습니다. 백엔드의 `automation/*` 포트를 실제로 구현한 호스트에서만 의미가 있습니다.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `ZCODE_ACP_AUTO_COMPACT_THRESHOLD` | _(미설정)_       | 자동 컨텍스트 압축을 시작하는 절대 토큰 수입니다. 턴이 성공적으로 끝날 때마다(`end_turn`) `contextUsed >= threshold`이면 다음 프롬프트 전에 `session/compact`를 호출해 컨텍스트를 확보합니다. `0`이거나 미설정이면 비활성화됩니다(기본값). 예를 들어 `240000`이면 240K 토큰에서 압축합니다. 압축 후 목표 크기는 ZCode 백엔드가 정합니다.                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `ZCODE_ACP_QUOTA_AUTO_RESUME`      | `1`              | GLM 사용량 한도 소진(비즈니스 코드 1308 등)을 기다렸다가 자동으로 이어 갑니다. 한도 때문에 멈춘 `/auto` goal 루프는 사용량 윈도우가 리셋되면 라운드를 다시 시작합니다. 한도 때문에 멈춘 워크플로우 실행은 쿼터 카드가 리셋을 보고하면 저널에서 재개합니다. 사람이 직접 재개하던 방식으로 되돌리려면 `0`으로 설정하세요. 대기(타이머와 주기적인 저널 스캔)는 브리지가 맡으므로 에디터/앱이 절전 상태이거나 연결이 끊겨 있어도 동작합니다.                                                                                                                                                                                                                                                                                                                                        |
| `ZCODE_ACP_MODE`                   | `yolo`           | 새로 만든 세션이 시작할 모드입니다. 값은 백엔드 자체 모드인 `plan`, `build`, `edit`, `yolo`, `auto` 중 하나입니다. 미설정 시 브리지가 원래 쓰던 기본값 `yolo`(제한 없음)를 유지합니다. 세션을 생성할 때만 적용되며 세션별 전환은 모드 드롭다운에서 그대로 할 수 있습니다.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `ZCODE_ACP_DEBUG`                  | _(미설정)_       | `1`로 설정하면 상세 진단 로그(이벤트 흐름, 프로브 루프, 상태 업데이트)를 출력합니다. 기본값은 조용한 모드라서 경고(백엔드 파이프 오류, 명령/권한 실패, 락 타임아웃)만 출력합니다. 브리지 문제를 진단할 때 켜세요. 로그는 `Zed.log`에 `[zcode-acp]` 접두사를 달고 기록됩니다.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `ZCODE_ACP_REMOTE`                 | _(미설정)_       | `1`로 설정하면 [원격 접속](#원격-접속)을 활성화하여 추가 ACP 클라이언트에 WebSocket으로 같은 세션을 제공합니다.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `ZCODE_ACP_REMOTE_TOKEN`           | _(미설정)_       | 원격 접속용 인증 토큰. `ZCODE_ACP_REMOTE=1`일 때 **필수**입니다. 없으면 원격 접속이 비활성화 상태로 남습니다.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `ZCODE_ACP_HUB_PORT`               | `8377`           | 머신 단위 hub 데몬의 포트입니다. 터널에는 이 포트 하나만 매핑하면 됩니다.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `ZCODE_ACP_HUB_HOST`               | `127.0.0.1`      | hub가 바인드할 주소입니다. `0.0.0.0`으로 설정하면 토큰 인증만 있고 암호화되지 않은 엔드포인트가 노출됩니다. 사설 인터페이스에서 컨테이너로 실행하는 터널 에이전트에만 사용하세요([원격 접속](#원격-접속) 참고).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `ZCODE_ACP_REMOTE_PORT`            | `8378`           | 브리지 ACP 엔드포인트가 사용할 첫 루프백 포트입니다. 브리지(에디터 창)마다 비어 있는 다음 포트로 자동 증가합니다.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `ZCODE_ACP_SANDBOX`                | _(미설정)_       | `1`로 설정하면 macOS Seatbelt 샌드박스로 에이전트의 파일 쓰기를 전역으로 제한합니다(사용자 설정의 `sandbox.enabled`와 동일). 경로 허용 목록은 `~/.config/zcode-acp/sandbox.json`에 있습니다([샌드박스](#샌드박스) 참고).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `ZCODE_ACP_LANG`                   | _(상속)_         | 브리지가 사용자에게 보여 주는 문자열(팝업, 상태/힌트 줄, 명령 메뉴 설명)의 언어입니다: `zh` 또는 `en`. 미설정 시 ZCode 앱 언어(`~/.zcode/v2/setting.json`의 `localePreference`/`locale`)를 따릅니다. 그 값이 없으면 `LC_ALL`/`LC_MESSAGES`/`LANG` 로캘을 보고, 로캘도 없으면 영어를 씁니다.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `ZCODE_ACP_MEMORY_ENABLED`         | _(미설정)_       | `1`로 설정하면 브리지 세션에서 ZCode 프로젝트 메모리를 켭니다. 백엔드의 runtime-preferences 핸드셰이크에 `memoryEnabled: true`로 응답하므로 세션이 데스크톱 앱 세션처럼 `MEMORY.md`를 로드하고 저장합니다. 기본값은 꺼짐입니다. 이 기능은 데스크톱 호스트가 직접 제어하며, 브리지가 임의로 켜면 모든 세션의 프롬프트 형태가 바뀌기 때문입니다. 사용자 설정의 `memory.enabled`와 같은 설정입니다(어느 방향이든 파일이 우선). 백엔드를 스폰할 때마다 읽으므로 실행 중인 백엔드는 다시 스폰될 때까지 기존 값을 유지합니다.                                                                                                                                                                                                                                                         |
| `ZCODE_ACP_SHOW_COMPLETION_STATUS` | `1`              | 정상적인 턴 종료 상태를 어시스턴트 텍스트로 출력합니다. 생략하려면 `0` 또는 `false`로 설정하세요(`session.showCompletionStatus`가 환경 변수보다 우선). 오류 및 취소 경고는 계속 표시됩니다.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

## 샌드박스

선택적 macOS Seatbelt 격리 기능으로, 에이전트가 쓰는 모든 파일을 제한합니다. 단일 전역 스위치(`ZCODE_ACP_SANDBOX=1` 또는 `~/.config/zcode-acp/config.json`의 `"sandbox": {"enabled": true}`), 머신 전역 허용 목록 `~/.config/zcode-acp/sandbox.json`(`~/go`, `~/.gradle`, `~/.m2` 등 툴체인 템플릿과 함께 자동 생성)과 각 워크스페이스의 `.zcode/acp/sandbox.json`의 합집합, 화이트리스트 밖 쓰기에 대한 허용/거부 팝업(결정은 해당 파일에 눈으로 확인할 수 있게 저장), 허용 후 자동 백엔드 재시작 및 작업 이어가기를 지원합니다. 전체 매뉴얼: [docs/SANDBOX.md](docs/SANDBOX.md).

## 원격 접속

`ZCODE_ACP_REMOTE=1`을 설정하면 브리지가 머신 단위 hub 데몬을 통해 **같은 세션**을 WebSocket으로도 제공합니다. Zed가 주 클라이언트로 유지되는 동안 모바일이나 브라우저에서 알려진 프로젝트의 세션을 실시간으로 보거나 조작하고 새 세션을 만들 수도 있습니다. 디스커버리 API, 터널, 인증 및 동작 규약: [docs/REMOTE.md](docs/REMOTE.md); 클라이언트 연동 계약: [docs/REMOTE-CLIENTS.md](docs/REMOTE-CLIENTS.md).

## 통합 CLI (`zcode-acp`)

명령 하나로 모든 기능을 다룹니다: 대화형 터미널 채팅 TUI(`zcode-acp`, Martty 기반), 플랜 쿼터 카드(`zcode-acp quota`, GLM + Opencode Go + Ollama Cloud), 원격 hub 데몬(`zcode-acp hub`), 에디터가 실행하는 stdio 서버(`zcode-acp server`), 그리고 엔진 표와 에디터별 설정(`zcode-acp agents`). TUI 단축키 및 쿼터 설정: [docs/CLI.md](docs/CLI.md).

## 수동 Coding Plan 계정 설정

지원되는 ZCode CLI가 설치된 상태에서 터미널에서 다음 명령을 실행하세요:

```bash
zcode-acp setup --provider zai       # 또는: bigmodel
```

숨김 프롬프트에 개인 Coding Plan API 키를 입력하세요. 명령 인자나 환경 플래그에 키를 넣지 마세요. setup은 원자적 교체와 배타적 락을 사용해 소유자 전용 `~/.zcode/v2/acp-accounts.json` 파일에 저장합니다(`ZCODE_HOME`이 `.zcode` 루트 위치를 변경합니다). 데스크톱 앱의 `config.json`, `setting.json`, `provider_config.json`은 절대 수정하지 않습니다.

명시적으로 설정한 브리지 계정은 해당 계열의 데스크톱 키와 활성화 상태를 **메모리 내에서** 덮어씁니다. 다른 프로바이더와 순서는 보존됩니다. 모델 탐색과 쿼터 조회에 특정 계정을 지정하려면 `ZCODE_PROVIDER=builtin:zai-coding-plan`(또는 `builtin:bigmodel-coding-plan`)을 사용하세요. 플랜의 모델 목록은 설치된 공개 카탈로그에서 가져옵니다. 런타임 계정 헤더, 모델 탐색, 쿼터 조회는 모두 동일한 병합 자격 증명 소스를 사용합니다. setup은 저장할 때 플랜 가입 여부나 키 유효성을 검증하지 않습니다. 검증은 첫 프로바이더 요청 때 이루어집니다. 설정 후 연결된 클라이언트를 재시작하세요. 데스크톱 전용 자격 증명으로 돌아가려면 비공개 계정 파일에서 버전 `1`과 다른 계정 항목을 유지한 채 해당 계열 항목만 제거하면 됩니다.

이 기능은 대화형 ACP 인증 메서드가 아니라 수동 터미널 설정입니다. T3 Code 및 기타 클라이언트는 브리지가 이미 선언하는 에이전트 처리 인증을 그대로 쓰면 됩니다. 별도의 OAuth/캡차 플로우나 대체 원격 로그인 메커니즘은 추가되지 않습니다.

저장 도중 setup이 강제 종료되면 `acp-accounts.json.lock` 디렉터리가 남을 수 있습니다. 실행 중인 setup 프로세스가 없음을 확인한 뒤 해당 빈 락 디렉터리를 삭제하고 다시 시도하세요. `acp-accounts.json.<id>.tmp` 파일이 남을 수도 있습니다. 이 파일은 소유자 전용이지만 키를 포함할 수 있으므로 삭제하세요. setup은 형식이 잘못되었거나 심볼릭 링크이거나 권한이 과도하게 열린 계정 파일을 거부하며 절대 덮어쓰지 않습니다. 브리지는 그런 파일을 경고와 함께 무시하고 데스크톱 자격 증명을 계속 사용합니다. 파일을 수정하거나 제거한 뒤 setup을 다시 실행하세요.

## ACP Registry

이 서버는 [ACP Registry](https://agentclientprotocol.com/get-started/registry)와 호환됩니다. `initialize` 시점에 단일 `agent` 타입 인증 메서드를 선언합니다. 자격 증명은 데스크톱 설정이나 수동 터미널 설정으로 만든 비공개 브리지 계정에서 가져오므로 **에디터 측 자격 증명 설정이 필요하지 않습니다**.

레지스트리 제출 에셋은 [`registry/zcode-acp/`](registry/zcode-acp/)(`agent.json` + `icon.svg`)에 있습니다. 패키지가 npm에 배포되면 해당 디렉터리를 [`agentclientprotocol/registry`](https://github.com/agentclientprotocol/registry) 포크로 복사해 PR을 열면 됩니다. CI가 `agent.json` 스키마, 아이콘, 그리고 `initialize`가 비어 있지 않은 `authMethods`를 반환하는지 검증합니다.

## 개발

```bash
pnpm install
pnpm build       # tsc -> dist/
pnpm typecheck   # tsc --noEmit
pnpm lint        # eslint (경고는 참고용, 오류는 CI 실패)
pnpm test        # vitest
pnpm format      # src/ 대상 prettier 실행
```

CI는 모든 push와 pull request에서 `typecheck`, `lint`, `build`, `test`를 실행하므로 push 전에 로컬에서 먼저 실행하세요([CONTRIBUTING.md](CONTRIBUTING.md) 참고).

> **팁 (Node 버전)**: 이 저장소는 루트 `.node-version` 파일로 Node 22를 고정합니다.
> [fnm](https://github.com/Schniz/fnm)이나 [nvm](https://github.com/nvm-sh/nvm)과 함께 쓰면
> `cd` 시 자동으로 전환됩니다. pnpm 자체는 로컬 환경(corepack)으로 관리합니다.

## 아키텍처

서버는 ACP 프로토콜 구조에 맞춰 계층별로 구성되어 있습니다:

- `backend/` - ZCode 자식 프로세스 클라이언트: 프로세스 스폰, reader-loop 멀티플렉서, 이벤트 스트림 리스너, 동기 요청/응답
- `translators/` - ZCode 이벤트를 ACP `session/update` 알림으로 변환 (이벤트 스트리밍 + 스냅샷 diff)
- `interaction/` - ZCode `interaction/*` 서버 요청을 ACP로 브리지 (`elicitation/create` 우선, `session/request_permission` 폴백 - 도구 승인, ExitPlanMode, AskUserQuestion)
- `handlers/` - ACP 메서드 핸들러(`session/new`, `session/prompt` 등) 및 턴 엔진
- `config/` - model / mode / thought-level `configOptions` 및 런타임 모델 전환
- `remote/` - 선택적 원격 접속: 루프백 ACP 엔드포인트, 멀티 클라이언트 브로드캐스트, hub 등록
- `quota/` - GLM Coding Plan / Opencode Go / Ollama Cloud 사용량 API 클라이언트 (`/quota` 명령, `zcode-acp quota` 하위 명령)
- `server.ts` - 공유 상태 및 핸들러 등록
- `index.ts` - ACP SDK를 통한 stdio 연결

전체 아키텍처 문서는 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)를 참고하세요.

## 버전 호환성

| ZCode CLI 버전 |   지원    | 비고                                                                                                                                                                                                                                                                                                                                            |
| :------------: | :-------: | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **>= 0.16.0**  | 전체 지원 | upstream에서 steer/rewind가 제거되어(v4 conversation API로 이동) 브리지에서도 `session/steer`, `session/rewind`, `session/rewindCascade` 확장과 `/steer`, `/rewind` 슬래시 커맨드를 제거했습니다. 턴 도중 스티어링은 어댑터 공용 `_session/steering` 확장(`v4/command` sendText; [docs/PROTOCOL.md](docs/PROTOCOL.md) 참고)으로 다시 지원됩니다 |
| **>= 0.15.0**  | 전체 지원 | 모든 확장 메서드 사용 가능                                                                                                                                                                                                                                                                                                                      |
| **>= 0.14.8**  | 전체 지원 | 이벤트 스트림 푸시, 모든 확장 메서드                                                                                                                                                                                                                                                                                                            |
|  **< 0.14.8**  |  비호환   | 이벤트 스트림 구독 불가                                                                                                                                                                                                                                                                                                                         |

## 문서

- [아키텍처](docs/ARCHITECTURE.md) - 이벤트 스트림, 이중 경로 중복 제거, 모듈 책임
- [프로토콜](docs/PROTOCOL.md) - ZCode JSON-RPC 프로토콜 상세
- [설정 옵션](docs/CONFIG-OPTIONS.md) - configOptions, 모델 값 인코딩, `_meta.zcode` 프로바이더 메타데이터 (ACP 클라이언트 가이드)
- [샌드박스](docs/SANDBOX.md) - 샌드박스 전체 매뉴얼 (스위치, 화이트리스트, 팝업, 검증)
- [원격 접속](docs/REMOTE.md) - hub, 디스커버리 API, 터널, 원격 세션 생성
- [통합 CLI](docs/CLI.md) - 대화형 TUI, 쿼터 카드, hub/server 하위 명령
- [원격 클라이언트](docs/REMOTE-CLIENTS.md) - 원격 접속 연동 계약 (디스커버리, 전송, 복구)
- [리플레이 가이드](docs/REPLAY-GUIDE.md) - tail 리플레이 기반 클라이언트 UI 구축
- [개발 가이드](docs/DEVELOPMENT.md) - 로컬 개발, 디버깅, 확장 메서드 추가
- [문제 해결](docs/TROUBLESHOOTING.md) - 자주 발생하는 문제 해결

## 기여

기여를 환영합니다! 개발 환경 설정, 코드 스타일, 커밋 규칙, PR 체크리스트는 [CONTRIBUTING.md](CONTRIBUTING.md)를 참고하세요. 주요 변경 사항은 [CHANGELOG.md](CHANGELOG.md)에 기록됩니다.

기여해 주신 모든 분들께 감사드립니다([기여자 그래프](https://github.com/william0wang/zcode-acp/graphs/contributors)에서 자동 업데이트):

<a href="https://github.com/william0wang/zcode-acp/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=william0wang/zcode-acp" alt="기여자" />
</a>

## 관련 프로젝트

- [glm-acp-agent](https://github.com/stefandevo/glm-acp-agent) - GLM API를 직접 호출하는 독립형 ACP 에이전트입니다. 반면 zcode-acp는 실제 `zcode app-server`를 브리지해 공식 하네스 전체를 상속합니다.
- [claude-agent-acp](https://github.com/agentclientprotocol/claude-agent-acp) / [codex-acp](https://github.com/agentclientprotocol/codex-acp) - Claude 및 Codex CLI용 공식 ACP 어댑터입니다. zcode-acp는 같은 접근 방식을 ZCode CLI에 적용한 프로젝트입니다.
- [zcode-open-bridge](https://github.com/tizerluo/zcode-open-bridge) - ZCode를 MCP/ACP 생태계에 연결하는 커뮤니티 Python 구현체입니다. 이 서버의 설계는 해당 프로젝트의 브리지 아키텍처와 여러 처리 전략을 참고했습니다.

## 감사의 글

- [Agent Client Protocol](https://agentclientprotocol.com/) (Apache-2.0) - ACP 명세
- [ZCode](https://zcode.z.ai) / [Zhipu Z.AI](https://z.ai) - GLM 모델 및 ZCode CLI
- [zcode-open-bridge](https://github.com/tizerluo/zcode-open-bridge) - 이 서버 설계에 영감을 준 참조 구현체

## 개인정보 보호

**텔레메트리나 추적이 없습니다** - 이 서버는 외부에 아무것도 보고하지 않습니다. ACP SDK 외의 유일한 런타임 의존성은 `zod`입니다.

프롬프트, 코드, 파일 내용은 **로컬 파이프**를 통해 에디터와 ZCode 백엔드 사이에서만 중계됩니다. 이 데이터가 GLM 클라우드 API로 전송되는 것은 ZCode 백엔드 자체가 추론을 위해 전송하기 때문입니다. 이 서버는 별도의 전송 대상을 추가하지 않습니다.

| 항목      | 내용 및 이유                                                                                                                                                                                                                                                                                                                                                                                                  |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 네트워크  | 전체 코드베이스에서 외부 요청은 하나뿐입니다: 사용량 수치를 조회하기 위한 쿼터 GET(`open.bigmodel.cn` / `api.z.ai`)으로, API 키만 전송하며 사용자 콘텐츠는 전송하지 않습니다                                                                                                                                                                                                                                  |
| 자격 증명 | 데스크톱 자격 증명 또는 소유자 전용 `~/.zcode/v2/acp-accounts.json`이 네이티브 요청과 쿼터 조회를 인증합니다. 수동 setup은 비공개 브리지 파일만 작성하며 데스크톱 설정은 보존합니다. 로그에 기록하지 않으며, OAuth는 계속 ZCode가 처리합니다                                                                                                                                                                  |
| 디스크    | `zcode-acp setup`을 실행하지 않는 한 새 파일을 만들지 않습니다. setup은 저장 중 일시적인 `acp-accounts.json.lock` 디렉터리와 `.tmp` 파일을 사용해 소유자 전용(0600) `~/.zcode/v2/acp-accounts.json`을 원자적 교체로 작성합니다. 그 외에는 기존 `~/.zcode/v2/tasks-index.sqlite`에만 기록합니다. 이는 **세션을 ZCode 앱과 동기화**해 기록 목록과 전문 검색에 표시하기 위함입니다(세션 제목과 첫 프롬프트 저장) |
| 로깅      | 브리지 문제 해결을 위한 진단 정보를 stderr에 출력합니다. `ZCODE_ACP_DEBUG=1`을 켜도 프롬프트, 코드, 키는 절대 기록되지 않습니다                                                                                                                                                                                                                                                                               |

## 라이선스

Apache-2.0. 이 프로젝트는 상위 ACP 명세와 동일한 라이선스를 따릅니다.

## 면책 조항

이 프로젝트는 독립적인 커뮤니티 프로젝트이며 Zhipu Z.AI와 제휴, 보증 또는 후원 관계가 없습니다. ZCode는 Zhipu Z.AI의 제품입니다.

### 모델 선택 모호성

여러 프로바이더가 동일한 모델 ID를 노출하는 경우 `/model <id>`는 모호하므로 거부됩니다. 모델 선택기에 표시되는 프로바이더 한정 값을 사용하세요. 초기 선택기는 검증된 백엔드 카탈로그를 사용할 수 있을 때까지 로컬 설정을 사용할 수 있습니다.
