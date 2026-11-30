# Agent Quota Relay

Agent Quota Relay 是一个**本地多 Agent 派活与验收中枢**。主控 AI 通过 MCP 把范围明确、可验证的任务交给执行 Agent；桥接器按优先级选择可用 Agent，独立重跑验收命令，并保留改动证据、用量和失败现场。它不是模型服务，也不代替执行 Agent 做最终决策。

## 当前进度

- **`main`：0.1.6 基线。** 内置 OpenCode、Qoder CN、CodeBuddy、GitHub Copilot CLI、TRAE CLI 五个执行端，提供状态探测、派活、独立验收、运行证据和本机控制台。
- **`feature/dynamic-agent-registry`：0.4.0 已完成，尚未合并 `main`。** 新增 ACP v1 与 CLI 双通道、用户级自定义 Agent/主控注册表、控制台注册管理、`bridge_agents` 发现工具，以及注册表、权限和运行 ID 的安全加固。该分支已通过 123 项测试、1 项 Windows 跳过、三端 MCP 握手和本地安装验证。

0.4.0 的完整说明见 [功能分支 README](https://github.com/yanghongt/agent-quota-relay/blob/feature/dynamic-agent-registry/README.md)。下面的安装与使用文档对应 `main` 的 0.1.6；如需 ACP、自定义 Agent/主控或新版控制台管理，请使用功能分支。

## 适合谁

- **你用的主力模型贵，或者套餐额度容易用完。** 可以让它负责理解需求、拆任务、定验收和审查改动，把补测试、按明确规则修改多处代码等工作交给更省额度的助手。这类工作写得清楚、测得出来时，可以用同一套测试判断结果是否达标。执行端既可以用账号里的免费额度，也可以用你已有的高额度套餐，例如能调用 DeepSeek Flash 的 OpenCode Go。[OpenCode Go 官方说明](https://opencode.ai/docs/console/go/)
- **你没有付费订阅，也没充值 API，平时靠各家的免费额度做项目。** 可以让一个主控 AI 把较大的任务拆开，分批交给有额度的助手。比如第一家做完一个小功能，第二家从已经验收的版本继续补测试。中间需要换助手时，主控会整理进展和做过的检查，省去手动复制聊天记录。只要有合适的免费执行端、各阶段的额度也够，较大的任务也可以这样接力完成。

免费额度和套餐权益取决于你的账号、地区、模型和服务规则。桥接器使用各家原有的额度，选择执行端时按各自的平台口径判断。

## 它解决什么问题

假设你要给项目增加导出按钮，还要补上测试。平时换一家 AI，你得重新说明要做什么、代码在哪、上一家改到哪一步。这次你可以在同一个对话里交代需求，由主控 AI 安排和检查后续工作。

1. **先看谁能接。** 主控把任务和检查方法交给桥接器。桥接器按指定顺序检查哪些助手装好了，有没有登录问题、限流或额度耗尽的记录。查不到余额时会显示未知。
2. **让一个助手动手。** 桥接器把完整的任务说明交给选中的助手，比如「只补导出按钮的测试，跑这条测试命令」。你可以一直留在原来的对话。
3. **看实际结果再继续。** 桥接器自己重跑指定的测试，把改了什么、测试是否通过、工具回报了多少用量带回主控。执行到一半失败时会保留现场。主控先检查已做的改动和已发生的操作，再决定是否从上一个已验收的版本交给另一家接力。

**主控 AI** 是你正在对话、负责安排和检查工作的助手。**执行助手（Agent CLI）** 是能在 Windows 终端里运行、可以查看项目文件或动手改代码的编程助手。**MCP** 是主控调用桥接器的接口。你可以把下一段提示词交给主控，让它先帮你检查怎么接上。

## 让 AI 帮你安装并试用

把下面整段复制给能操作你电脑终端、支持接入 MCP 的编程助手。把最后一行换成你想做的事，或先保留只检查安装的示例。

```text
请在这台 Windows 电脑上帮我安装并试用 Agent Quota Relay。

1. 先找本机已有的项目源码。如果没有，从 https://github.com/yanghongt/agent-quota-relay 下载到一个新目录，并读该版本的 README。若仓库需要访问权限，告诉我你卡在哪一步。
2. 检查 Node.js、当前主控以及本机已安装的执行助手。按 README 中对应当前主控的步骤安装 MCP，保留已有设置。遇到需要我登录、授权或重开对话的步骤时，告诉我在哪操作。
3. 在主控会话里调用 bridge_status（live=false），告诉我哪些助手可尝试使用、哪些需要处理，以及哪些余额未知。检查安装时不要发付费或消耗额度的试探请求。
4. 我提出实际任务后，先明确可改范围和检查方法，再优先用我已有的免费额度或指定套餐。额度未知就说明，别当成免费或有余额。写任务用 bridge_run 并传入 verify，拿到运行编号就等到结束，再读 bridge_report。中途失败先检查现场；可拆分的大任务按 README 的分阶段方式交接。

我的任务：先帮我装好，并确认哪些执行助手可用。
```

## 安装

需要 **Windows、Node.js 20+、一个能接入 MCP 的主控和至少一个已安装的执行助手**。在 GitHub 仓库点 **Code → Download ZIP**，解压后在项目目录打开 PowerShell。平时使用 Git 的读者也可以直接克隆。执行助手按自己平台的流程登录，再按你平时用来对话的主控选择下面的一项。

### Codex

在支持 `codex plugin` 的 Codex CLI 环境运行安装脚本。脚本会登记本地插件市场、安装插件并检查插件版本。

```powershell
.\install.ps1
```

也可以手动运行 `codex plugin marketplace add .` 和 `codex plugin add codex-agent-bridge@codex-agent-bridge-local`。

### Claude Code

在已安装 Claude Code 的环境运行 `.\install-claude.ps1`。脚本检查并复制插件文件，再通过 Claude Code 注册用户范围的本地 MCP。重复运行会刷新安装副本，保留 Claude 专属状态目录和现有设置。安装后在新会话用 `/mcp` 查看 `agent-bridge`，也可以运行 `claude mcp get agent-bridge` 检查登记。

### OpenCode

```powershell
.\install-opencode.ps1
.\install-opencode.ps1 -Check
```

第一条命令复制并校验插件，第二条只校验。插件副本放在 `~\.config\opencode\agent-bridge\plugin\`，运行记录放在相邻的 `state\`。第一次安装时，脚本会在终端打印需要加入 `~\.config\opencode\opencode.json` 顶层 `mcp` 对象的条目。把它合并进已有配置，再打开一个新会话。

### 其他主控

支持本机 stdio MCP 的主控可以启动同一个服务。配置命令为 `node`，参数为本仓库内 `plugins/codex-agent-bridge/server/mcp-server.mjs` 的绝对路径。环境变量 `AGENT_BRIDGE_HOST` 填当前主控标识，`AGENT_BRIDGE_HOME` 填专用状态目录的绝对路径。每个主控使用自己的状态目录，状态目录与派活工作目录分开。例如 `C:/BridgeTrial/state` 和 `C:/BridgeTrial/work`。

已实测 Qoder CN 在 `dont_ask` 模式下需要显式允许指定 MCP 查询与调用，CodeBuddy CLI 可用 `NoDefer(mcp__agent-bridge__bridge_status)` 暴露延迟加载的状态工具。桌面 WorkBuddy 连接器需单独验证。

<details>
<summary>DeepSeek Harness 无头模式的配置示例</summary>

在下面的 YAML 中替换本机 Node、桥接器入口及状态目录路径，保存为 `bridge.cordis.yml`。切换到独立任务目录，再运行 `dsh --profile headless --patch <补丁绝对路径> --permission-mode read-only --approval-policy never "<任务>"`。

```yaml
- insert:
    - id: agent-bridge
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: agent-bridge
        transport: stdio
        command: 'C:/Tools/node.exe'
        args: ['C:/AgentBridge/plugins/codex-agent-bridge/server/mcp-server.mjs']
        env:
          AGENT_BRIDGE_HOST: dsh
          AGENT_BRIDGE_HOME: 'C:/BridgeTrial/state'
```

如果 headless 没有加载已保存的登录信息，在同一补丁里启用认证组件。补丁只保存路径和宿主名称。[DSH 官方认证说明](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/bundle/headless/README.md#credentials)

</details>

### 确认装好了

在主控的新对话中调用 `bridge_status`（`live=false`），确认能读到当前主控和执行助手状态。同名执行端若显示 `current host`，表示桥接器已排除自派活。还可以用 `bridge_config` 的 `get` 查看状态目录。准备好额度后，选一个小任务走完 `bridge_run`、`bridge_wait` 和 `bridge_report`，以最终状态和实际测试结果确认派活链路。

## 快速使用

可以这样对主控说。

- 「先看看哪些执行助手装好了，有没有登录或额度问题」→ 调 `bridge_status`
- 「优先用我已有的免费额度做这个修复，跑项目测试验收」→ 调 `bridge_run`，运行尚未结束时用 `bridge_wait`
- 「上次派活的证据给我」→ 调 `bridge_report`

### 支持的执行助手

| 适配器 | 执行助手 | 使用的配置 |
|---|---|---|
| `opencode` | OpenCode CLI | 复用本机模型和 `executor` 配置，参与写任务 |
| `qoder` | Qoder CN CLI | 使用本机已登录的 Qoder CN 账号 |
| `codebuddy` | CodeBuddy CLI | 使用本机账号，允许按任务设置模型 |
| `copilot` | GitHub Copilot CLI | 复用本机登录和套餐 |
| `trae` | TRAE CLI | 使用本机已登录的 TRAE 账号 |

表中是源码的默认顺序。实际调用以你的配置和任务要求为准。

OpenCode 作为执行助手时，需要本机配置名为 `executor` 的 Agent，并把桥接器中的模型设为该账号可用的型号。可以先用其他已登录的执行助手完成首次验证。[OpenCode Agent 配置说明](https://opencode.ai/docs/agents/)

### 命令行调试

也可以直接在 PowerShell 里运行以下命令。

```powershell
cd .\plugins\codex-agent-bridge

# 静态状态（不消耗额度）
node .\bin\agent-bridge.mjs status

# 实时烟测（每个适配器发一条极小请求，消耗少量额度）
node .\bin\agent-bridge.mjs status --live

# 单适配器烟测
node .\bin\agent-bridge.mjs smoke --adapter trae

# 派一个写任务，并让桥接器自己验收
# 验收命令必须能真的失败，不要用 Get-Content（它几乎总是退出 0）
node .\bin\agent-bridge.mjs run `
  --cwd C:\path\to\repo `
  --task-file .\task.md `
  --verify "node verify-hello.mjs" `
  --order trae

# 只看证据
node .\bin\agent-bridge.mjs report
```

`verify` 的写法建议：

- 用仓库里已有的测试入口：`npm test`、`python -m pytest -q`、`node --test`。
- 需要断言文件内容时，写一个几行的校验脚本（例如 `verify-hello.mjs`），而不是
  `Get-Content` 或 `type`。
- 不要用 `findstr /x` 校验行内容：它在这台机器上对 LF 文件会返回 1、对 CRLF 才
  返回 0，会把换行风格问题伪装成任务失败。
- 含复杂引号的 `node -e "..."` 经过 `cmd.exe /d /s /c` 容易被拆坏，改用脚本文件。

## 查看 Copilot 账户额度

已有 GitHub Copilot 的用户可以选装 **Microsoft Copilot SDK**，手动查看账户额度。这个查询只读账号权益，无需发送模型提示。常规安装和派活路径无需安装 SDK，`bridge_status` 也会继续使用现有检查。

使用 Node.js 20.19.x（20 系列从 20.19.0 起）或 22.12.0 及以上版本。在 PowerShell 中运行以下命令。示例使用 Codex 的默认状态目录。OpenCode、Claude Code 等主控先用 `bridge_config` 的 `get` 查到 `bridgeHome`，再把示例的目录换成该值。

```powershell
$bridgeState = Join-Path $env:USERPROFILE '.codex\agent-bridge'
npm install --prefix (Join-Path $bridgeState 'copilot-sdk') --save-exact --ignore-scripts @microsoft/copilot-sdk@2.0.4
```

在主控中调用 `bridge_copilot_quota`，传入 `login`（你的 GitHub 用户名）。也可以在项目目录用 PowerShell 查询，将 `your-github-login` 换成实际用户名。

```powershell
$env:AGENT_BRIDGE_HOME = $bridgeState
node .\plugins\codex-agent-bridge\bin\agent-bridge.mjs quota --login your-github-login --json
```

查询前会核对本机 Copilot CLI 或 GitHub CLI 登录的用户名。结果分别报告高级请求、聊天和补全的权益，标注来源、观测时间、服务返回的重置时间，以及明确标出的不限量权益。查不到会显示「未知」。如果只有近期本机日志中的额度错误，会将其列为单独的线索，账号归属仍需核实。额度查询目前供查看，派活顺序、冷却和失败接续仍按原有规则运行。[SDK 额度说明](https://github.com/microsoft/copilot-sdk/blob/main/docs/features/usage-and-billing.md#account-quota-and-premium-interactions)

## 低额度分阶段模式

普通任务继续使用原有派活方式。多个 CLI 额度紧张，且任务可以按交付物独立验收时，由用户或主控选择分阶段模式。

1. 开始前由主控列出各阶段的交付物、验收命令、首选和备选 CLI。给最难拆的阶段先留额度。能连续完成时可以沿用同一 CLI。不同 CLI 的余额单位不可直接相加，未知余额按未知处理。
2. 每次派一个阶段。在 `bridge_run` 传入 `stage: { id, baseline, handoff? }`、`task`、仓库根目录 `cwd`、`verify` 和 `adapter`（锁定一个 CLI）或 `order`（启动前允许按顺序跳过不可用 CLI）。`id` 是阶段名，`baseline` 是 `git rev-parse HEAD` 返回的完整提交 ID。CLI 入口使用同样字段，通过 `run --request-file <json>` 传入。派活前须处于该提交且 Git 工作树干净。
3. 桥接器重跑验收命令后，主控复核实际改动，再把通过验收的成果提交到本地。下一阶段以新提交为基准，`handoff` 简要列明成果位置、已验证行为、关键约定和已发生的外部操作。
4. CLI 启动后报额度不足时，桥接器保留失败现场并报告本阶段基准。主控查阅证据和外部操作状态，再从同一提交准备干净工作树，沿用相同阶段 ID、任务、验收和交接说明，指定备选 CLI。失败现场可单独留存。Git 基准覆盖已提交的文件，忽略的文件和外部状态需要主控另行核对。

## 配置

配置保存在当前主控状态目录下的 `config.json`，首次运行会自动生成。Codex 的默认路径是 `%USERPROFILE%\.codex\agent-bridge\config.json`。其他主控的目录由安装配置或 `AGENT_BRIDGE_HOME` 指定。

主控可以通过 `bridge_config` 的 `get` 查询当前配置，通过 `set_order` 保存顺序，通过 `set_models` 为某个适配器保存 `read` 或 `write` 模型列表。保存时检查模型标识格式，模型对当前账号是否可用需要实际派活确认。

关键字段：

```jsonc
{
  "order": ["opencode", "qoder", "codebuddy", "copilot", "trae"],
  "routing": { "write": ["..."], "read": ["..."] },
  "policy": {
    "maxAttempts": 4,
    "timeoutSec": 900,
    "verifyTimeoutSec": 300,
    "cooldownMinutes": { "auth": 120, "quota": 60, "env": 15, "transient": 5 },
    "noPush": true
  },
  "adapters": {
    "opencode": { "models": { "write": ["opencodego/glm-5.3#high"], "read": ["opencodego/glm-5.3#high"] } },
    "qoder": { "models": { "write": ["Auto"], "read": ["Fast"] } },
    "codebuddy": { "models": { "write": ["glm-5.3-flash", "hy4flash-free"] } },
    "copilot": { "models": { "write": ["auto"] }, "maxAiCredits": 30 },
    "trae": { "models": { "write": ["glm-5.3-flash"] } }
  }
}
```

改调用顺序也可以走 CLI：

```powershell
node .\bin\agent-bridge.mjs config set-order trae,codebuddy,qoder,copilot
```

## 状态目录

| 路径 | 内容 |
|---|---|
| `~/.codex/agent-bridge/state.json` | 各适配器的静态缓存、额度、冷却期、最近错误 |
| `~/.codex/agent-bridge/ledger.jsonl` | 每次调用的适配器、模型、成本、耗时、验收结果 |
| `~/.codex/agent-bridge/runs/<run-id>/` | `request.json`、`run.json` |
| `~/.codex/agent-bridge/logs/<run-id>/` | 每次尝试的 prompt、stdout、stderr、验收日志 |

`run.json` 是一次派活的完整证据：`attempts[]`、`verify[]`、
`evidence.before/after/summary`、`result`、`error`。

`evidence.summary` 里三个字段含义不同，别混用：

| 字段 | 含义 |
|---|---|
| `changedFiles` | 运行结束时仍然脏的文件（含运行前就已存在的改动） |
| `changedDuringRun` | 运行前干净或不存在、运行后变脏的文件，最接近「这次改了什么」 |
| `contentChanged` | git 仓库中 `git diff HEAD` 的哈希是否变化；同一脏文件被再次修改也能发现 |

非 git 目录没有 diff 哈希，`contentChanged` 退化为「按大小/mtime 判断是否有变化」。

`run.json` 和日志都是无 BOM 的 UTF-8。Windows PowerShell 5 的 `Get-Content -Raw`
默认按本地代码页解码，中文会乱码；请加 `-Encoding UTF8`，或用 Node 读取。

## 成功判定

写任务成功需要同时满足：

1. 适配器进程退出码为 0 且没有结构化错误；
2. `verify` 中每条命令都由桥接器重跑并退出 0；
3. 没有检测到 upstream 位移（疑似 push）。

只读任务额外要求返回非空正文。

从 0.1.1 起，OpenCode 只参与写任务。对 OpenCode 发出只读请求时，桥接器会在启动前跳过该适配器。写任务失败后，先用 `bridge_report` 检查已有改动，再决定如何接续。

同一台 Windows 机器上的 0.1.1 桥接进程会按实际工作目录协调写任务。遇到 `busy` 时等待已有任务完成再发起。该锁覆盖通过桥接器发起、实际工作目录相同的写任务。宿主异常退出后，重试前需要确认旧 CLI 及其子进程已经结束。

**CLI 自己的「已完成」不算成功。**

## 安全边界

- 任务说明会要求执行助手只在工作目录内改动，避开凭据和无关重构，并禁止推送、发版和改写 Git 历史。实际工具权限由所用执行助手和运行环境控制。
- 桥接器会拒绝在 `verify` 里执行受限制的命令，例如 `git push`。默认策略检查跟踪分支对应的上游提交是否变化，发现异常会让该次运行以失败结束。
- 任务书、CLI 输出和验收结果会写入本地状态目录。任务内容也会按所选 CLI 的正常流程提交给其服务。请按所用服务的数据规则选择任务，避免在任务书里放入凭据，并将日志与备份保留在本机。

## 已知限制

- 常规状态检查里的 `quota: unknown` 表示剩余额度未确认。实时探测 `status --live` 会发送一个小的模型请求来试用，可能消耗额度。Copilot 可另外查询[账户额度](#查看-copilot-账户额度)。
- Copilot 的月度额度错误没有重置时间。桥接器会读取本地
  `~/.copilot/session-state/*/events.jsonl` 的最近 quota 错误，在额度恢复前
  直接跳过；观测超过 24 小时的旧记录会降级为 unknown，允许重新探测。
- `verify` 命令通过 `cmd.exe /d /s /c` 执行。含复杂引号的命令（例如
  `node -e "..."`）建议改写成脚本文件再调用。
- 崩溃恢复是「把上次未完成的 run 标为 interrupted」，不会自动重跑。
- 超时后进程树会被强制结束，该次尝试一律判失败，即使 CLI 已经打印了结果。
  超时错误只保留最后几行输出，不再是整段 JSONL。
- 部分 CLI（尤其 TRAE）会自行追加额外检查，任务写得越开放耗时越长。任务里明确
  「只跑这一条验收命令，通过就停」能显著缩短时间；默认单次超时 900 秒。
- `status --live` 会占用运行锁，Copilot 额度耗尽时单次探测可能 60-90 秒；这期间
  新的 `run` 会等待 10 秒后报 busy。
- **安装目录是副本**：`~\.codex\plugins\cache\...\<version>`。改完
  插件源码必须重新安装，否则 Codex 仍加载旧副本：

  ```powershell
  .\install.ps1
  ```
- Windows 专属：路径、`.cmd` 处理、`taskkill` 都按 Windows 实现。

## 本地备份

- `backup-codex-state.ps1`：把 `~/.codex/agent-bridge`（config、ledger、state、runs、logs）复制到 `backups\codex-state-<时间戳>\`，并写 `manifest.json`（逐文件 SHA256）。运行中的任务会在清单里标注。

## 交接契约（handoff）

跨 agent 传递产物时传清单和路径，不传正文。参照 DeepSeek Harness（MIT）子代理的过滤原则：子会话的推理、工具日志、stderr、diff 不进入父会话，只回选定的答案和终止状态。

```powershell
# 发送方：为产物目录生成清单（路径、字节数、mtime、SHA256、整体 digest）
node tools\handoff-manifest.mjs build --root <目录> --out <文件> --label "Task artifacts"

# 接收方：先校验再使用，added/modified/missing 全空才认
node tools\handoff-manifest.mjs verify --file <文件>
```

- 超过 `--max-hash-bytes`（默认 50 MB）的文件只登记不哈希，并写入 `unhashed` 计数，不会假装校验过。
- `verify` 退出码 0 表示完全一致，1 表示有漂移，2 表示参数错误。
- 正文超过约 8 KB 一律落盘；需要摘要时由子代理读原文后只回摘要。

## 子进程环境清洗

委派出去的所有 CLI 都从 `src/util.mjs` 的 `runProcess()` 启动，后者现在默认调用 `cleanChildEnv()`：

- 剥离凭据形状的变量：`*_API_KEY`、`*_TOKEN`、`*_SECRET`、`*_PASSWORD`、`*_CREDENTIAL`、`*_PRIVATE_KEY`，以及 `AWS_*`/`GOOGLE_APPLICATION_*` 中带密钥后缀的项。
- 保留 `PATH`、`APPDATA`、`AGENT_BRIDGE_HOME` 等运行必需项；`AWS_REGION`、`GOOGLE_CLOUD_PROJECT` 这类非密钥变量不会被误删。
- 显式传入的 `env` 永远保留并覆盖宿主值——真需要给某个适配器传 key 时，必须写在配置里，而不是指望继承。

## 目录结构

```
codex-agent-bridge/
├─ .agents/plugins/marketplace.json     # 本地 marketplace
├─ install.ps1                          # Codex 安装/重装
├─ install-claude.ps1                   # Claude Code 安装及 MCP 注册
├─ install-opencode.ps1                 # OpenCode 副本安装 + 一致性校验
├─ backup-codex-state.ps1               # Codex 状态备份 + 哈希清单
├─ tools/handoff-manifest.mjs           # 交接清单生成与校验
├─ plugins/codex-agent-bridge/
│  ├─ .codex-plugin/plugin.json         # 插件清单
│  ├─ .mcp.json                         # MCP stdio 服务声明
│  ├─ bin/agent-bridge.mjs              # 手工调试 CLI
│  ├─ server/mcp-server.mjs             # MCP 服务
│  ├─ skills/delegate/                  # Codex skill + CLI playbook
│  └─ src/                              # 适配器、探测、执行器、状态
└─ README.md
```
