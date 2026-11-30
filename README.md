# Agent Quota Relay

Agent Quota Relay 是一个**本地多 Agent 派活与验收中枢**。主控 AI 通过 MCP 把范围明确、可验证的任务交给执行 Agent；桥接器按优先级选择可用 Agent，支持 **ACP** 与 **CLI** 两种连接方式，独立重跑验收命令，并保留改动证据、用量和失败现场。

它不是模型服务，也不显示账户余额；不会自动签到或绕过平台限制。需要查看余额时，建议使用 Pane 等成熟工具。仓库名为 `agent-quota-relay`，内部引擎、CLI 命令和 MCP 名称保留 `agent-bridge`，以兼容现有安装。本项目与 OpenCode、Qoder CN、CodeBuddy、GitHub Copilot、TRAE、WorkBuddy 等厂商无隶属或背书关系；相关名称仅用于说明兼容对象。

[English summary](README.en.md)

## 当前进度（0.4.0，main）

0.4.0 已合并到 `main`。

`main` 由 Windows CI 验证 Node.js 22/24、完整测试套件、MCP 握手和跟踪文件的秘密扫描；完整集成也可在本机运行 `npm test` 和 `npm run test:mcp`。

- 内置 OpenCode、Qoder CN、CodeBuddy、GitHub Copilot CLI、TRAE CLI 五个执行 Agent。
- OpenCode 支持原有 CLI 路径与可选 ACP v1 通道；自定义 Agent 也统一通过 ACP/CLI 接入。
- 用户级注册表支持添加自定义 ACP Agent、CLI Agent 和 MCP 主控，各主控共享定义、隔离运行状态。
- 本机网页控制台可管理 Agent/主控、调用顺序、模型、试跑、运行证据、官方领取入口和每日提醒。
- 写任务必须通过桥接器独立验收；执行 Agent 启动后失败会停止自动回退，保留现场供主控检查。
- 面向 Windows 本机使用，无新增运行时依赖。

## 目录

- [安装](#安装)
- [快速使用](#快速使用)
- [本机网页控制台](#本机网页控制台)
- [官方领取与每日提醒](#官方领取与每日提醒)
- [低额度分阶段模式](#低额度分阶段模式)
- [配置](#配置)
- [状态目录](#状态目录)
- [成功判定](#成功判定)
- [安全边界](#安全边界)
- [隐私与数据](#隐私与数据)
- [已知限制](#已知限制)
- [卸载与清理](#卸载与清理)
- [本地备份](#本地备份)
- [交接契约（handoff）](#交接契约handoff)
- [子进程环境清洗](#子进程环境清洗)
- [开发与验证](#开发与验证)
- [目录结构](#目录结构)
- [第三方组件](THIRD_PARTY_NOTICES.md)

## 适合谁

- **你用的主力模型贵，或者套餐额度容易用完。** 可以让它负责理解需求、拆任务、定验收和审查改动，把补测试、按明确规则修改多处代码等工作交给更省额度的助手。这类任务写得清楚、测得出来时，可以用同一套测试判断结果是否达标。执行端既可以用账号里的免费额度，也可以用你已有的高额度套餐，例如能调用 DeepSeek Flash 的 OpenCode Go。[OpenCode Go 官方说明](https://opencode.ai/docs/console/go/)
- **你没有付费订阅，也没充值 API，平时靠各家的免费额度做项目。** 可以让一个主控 AI 把较大的任务拆开，分批交给有额度的助手。比如第一家做完一个小功能，第二家从已经验收的版本继续补测试。中间需要换助手时，主控会整理进展和做过的检查，省去手动复制聊天记录。只要有合适的免费执行端、各阶段的额度也够，较大的任务也可以这样接力完成。
- **你有自己的本地 Agent 或主控。** 可以通过注册表加入支持 ACP v1 的 Agent，或输出标准结果的 CLI Agent；支持 stdio MCP 的主控也可以接入同一个桥接器。

免费额度和套餐权益取决于你的账号、地区、模型和服务规则。桥接器使用各家原有的额度，选择执行端时按各自的平台口径判断。

## 它解决什么问题

假设你要给项目增加导出按钮，还要补上测试。平时换一家 AI，你得重新说明要做什么、代码在哪、上一家改到哪一步。这次你可以在同一个对话里交代需求，由主控 AI 安排和检查后续工作。

1. **先看谁能接。** 主控用 `bridge_agents` 查看已注册 Agent 的能力与连接方式，再用 `bridge_status` 检查安装、登录、冷却和近期耗尽记录。它不展示账户余额。
2. **让一个 Agent 动手。** 桥接器把完整任务说明通过 ACP 或 CLI 交给选中的 Agent，例如「只补导出按钮的测试，跑这条验收命令」。你可以一直留在原来的对话。
3. **看实际结果再继续。** 桥接器自己重跑指定测试，把改了什么、测试是否通过、Agent 回报的用量带回主控。执行到一半失败时保留现场；主控先检查已做的改动和外部操作，再决定是否从上一个已验收版本交给另一家接力。

**主控 AI** 是负责安排、审查和最终决策的助手。**执行 Agent** 是提供 ACP Server 或命令行的编程助手。**MCP** 是主控调用桥接器的接口；**ACP** 是主控与 Agent 之间的标准连接协议；**CLI** 是不支持 ACP 时的兼容通道。

## 让 AI 帮你安装并试用

把下面整段复制给能操作你电脑终端、支持接入 MCP 的编程助手。把最后一行换成你想做的事，或先保留只检查安装的示例。

```text
请在这台 Windows 电脑上帮我安装并试用 Agent Quota Relay。

1. 先找本机已有的项目源码。如果没有，从 https://github.com/yanghongt/agent-quota-relay 下载到一个新目录，并读该版本的 README。如果下载或安装失败，告诉我你卡在哪一步。
2. 检查 Node.js、当前主控以及本机已安装的执行 Agent。按 README 中对应当前主控的步骤安装 MCP，保留已有设置。遇到需要我登录、授权或重开对话的步骤时，告诉我在哪操作。
3. 在主控会话里调用 bridge_agents 和 bridge_status（live=false），告诉我哪些 Agent 可尝试使用、哪些需要处理。检查安装时不要发付费或消耗额度的试探请求。账户余额请建议我使用 Pane 等成熟工具查看。
4. 我提出实际任务后，先明确可改范围和检查方法，再优先用我已有的免费额度或指定套餐。写任务用 bridge_run 并传入 verify，拿到运行编号就等到结束，再读 bridge_report。中途失败先检查现场；可拆分的大任务按 README 的分阶段方式交接。

我的任务：先帮我装好，并确认哪些执行 Agent 可用。
```

## 安装

需要 **Windows 10/11、Node.js 22+、一个能接入 MCP 的主控和至少一个已安装的执行 Agent**。在 GitHub 仓库点 **Code → Download ZIP**，解压后在项目目录打开 PowerShell。平时使用 Git 的读者也可以直接克隆。执行 Agent 按自己平台的流程登录，再按你平时用来对话的主控选择下面的一项。

如果 PowerShell 拒绝执行从网络下载的脚本，先对已核对来源的文件解除锁定：

```powershell
Unblock-File .\install.ps1, .\install-claude.ps1, .\install-opencode.ps1
```

必要时可以用 `powershell -ExecutionPolicy Bypass -File .\install.ps1`，但这会绕过本机执行策略，只对已核对来源的文件使用。

### Codex

在支持 `codex plugin` 的 Codex CLI 环境运行安装脚本。脚本会登记本地插件市场、安装插件并检查插件版本。

```powershell
.\install.ps1
```

也可以手动运行 `codex plugin marketplace add .` 和 `codex plugin add agent-quota-relay@agent-quota-relay-local`。

### Claude Code

在已安装 Claude Code 的环境运行 `.\install-claude.ps1`。脚本检查并复制插件文件，再通过 Claude Code 注册用户范围的本地 MCP。重复运行会刷新 Claude 专属副本，保留 `%USERPROFILE%\.claude\agent-bridge\state`。如果旧登记指向 OpenCode 或其他宿主，脚本先备份 `.claude.json`，再切换到 Claude 专属目录；已有 Claude 配置不覆盖。安装后在新会话用 `/mcp` 查看 `agent-bridge`，也可以运行 `claude mcp get agent-bridge` 检查登记。

### OpenCode

```powershell
.\install-opencode.ps1
.\install-opencode.ps1 -Check
```

第一条命令复制并校验插件，第二条只校验。插件副本放在 `~\.config\opencode\agent-bridge\plugin\`，运行记录放在相邻的 `state\`。第一次安装时，脚本会在终端打印需要加入 `~\.config\opencode\opencode.json` 顶层 `mcp` 对象的条目。把它合并进已有配置，再打开一个新会话。

### 其他主控

支持本机 stdio MCP 的主控可以启动同一个服务。配置命令为 `node`，参数为本仓库内 `plugins/agent-quota-relay/server/mcp-server.mjs` 的绝对路径。环境变量 `AGENT_BRIDGE_HOST` 填当前主控标识，`AGENT_BRIDGE_HOME` 填专用状态目录的绝对路径。每个主控使用自己的状态目录，状态目录与派活工作目录分开。例如 `C:/BridgeTrial/state` 和 `C:/BridgeTrial/work`。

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
        args: ['C:/AgentBridge/plugins/agent-quota-relay/server/mcp-server.mjs']
        env:
          AGENT_BRIDGE_HOST: dsh
          AGENT_BRIDGE_HOME: 'C:/BridgeTrial/state'
```

如果 headless 没有加载已保存的登录信息，在同一补丁里启用认证组件。补丁只保存路径和宿主名称。[DSH 官方认证说明](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/bundle/headless/README.md#credentials)

</details>

### 确认装好了

在主控的新对话中调用 `bridge_agents` 和 `bridge_status`（`live=false`），确认能读到当前主控和执行 Agent 状态。同名执行端若显示 `current host`，表示桥接器已排除自派活。还可以用 `bridge_config` 的 `get` 查看状态目录。准备好额度后，选一个小任务走完 `bridge_run`、`bridge_wait` 和 `bridge_report`，以最终状态和实际测试结果确认派活链路。

升级时重新运行对应安装脚本即可；脚本会刷新插件副本并保留状态目录。升级前建议先按「本地备份」备份，升级后重新调用一次 `bridge_agents` 和 `bridge_status`，确认主控登记与版本一致。

## 快速使用

可以这样对主控说。

- 「先看看哪些执行 Agent 装好了，有没有登录或额度问题」→ 调 `bridge_agents` 和 `bridge_status`
- 「优先用我已有的免费额度做这个修复，跑项目测试验收」→ 调 `bridge_run`，运行尚未结束时用 `bridge_wait`
- 「上次派活的证据给我」→ 调 `bridge_report`

### 支持的执行 Agent

| 适配器 | 执行 Agent | 使用的配置 |
|---|---|---|
| `opencode` | OpenCode CLI / ACP（可选） | 复用本机模型和 `executor` 配置，参与写任务 |
| `qoder` | Qoder CN CLI | 使用本机已登录的 Qoder CN 账号 |
| `codebuddy` | CodeBuddy CLI | 使用本机账号，允许按任务设置模型 |
| `copilot` | GitHub Copilot CLI | 复用本机登录和套餐 |
| `trae` | TRAE CLI | 使用本机已登录的 TRAE 账号 |
| 自定义 ID | ACP Agent / CLI Agent | 用户级注册表，声明模型、能力与权限边界 |

表中是源码的默认顺序。实际调用以你的配置和任务要求为准。

OpenCode 作为执行 Agent 时，需要本机配置名为 `executor` 的 Agent，并把桥接器中的模型设为该账号可用的型号。可以先用其他已登录的执行 Agent 完成首次验证。[OpenCode Agent 配置说明](https://opencode.ai/docs/agents/)

### OpenCode ACP（可选）

默认仍使用原来的 `opencode run --agent executor` CLI 路径。只有显式把当前主控 `config.json` 中的 `adapters.opencode.transport` 设为 `"acp"` 才启用 ACP；设为 `"cli"`、删除该字段或填入其他值都会回退 CLI。

```jsonc
{
  "adapters": {
    "opencode": {
      "transport": "acp",
      "models": {
        "write": ["opencodego/glm-5.3#high"],
        "read": ["opencodego/glm-5.3#high"],
        "smoke": ["opencodego/glm-5.3#high"]
      }
    }
  }
}
```

ACP 使用 v1 的换行分隔 JSON-RPC stdio，提示词只通过 `session/prompt` 发送，不进入命令行参数。每次派活创建独立会话，不注册 MCP，并按 OpenCode 实际暴露的 `configOptions` 设置 `model`、`effort` 和 `executor` 模式。CLI 的 `provider/model#variant` 在 OpenCode 将型号与档位分开时会映射为 `model=provider/model`、`effort=variant`；ACP 原生暴露 `provider/model/variant` 时则直接选择该型号。OpenCode 启动时的模型列表可能暂时不完整，客户端以 `session/set_config_option` 的返回值和 `currentValue` 确认型号与模式，并仅对启动期 `model not found` 做有限重试；型号、档位或 `executor` 模式最终不可用会在发 prompt 前失败。

权限策略只处理 ACP 的结构化权限请求：工作区内的读取、写任务的编辑，以及带明确工作区 `cwd`/`workdir` 的终端操作可选择 `allow_once`。目录外、UNC、异盘、环境变量展开、通配符、未知工具、错误会话和歧义目录都会拒绝或取消；只读模式拒绝编辑和终端请求。该策略不是操作系统沙箱，不能限制已经获准执行的终端命令随后访问外部资源。实时烟测禁用一切权限请求，收到任何权限请求即失败。

成功必须同时满足 `stopReason: "end_turn"`、进程退出码 0、无协议错误，以及原有独立验收和证据检查。运行记录中的 `meta.transport: "acp"` 可区分 ACP 尝试。遇到 ACP 协议或权限问题，先把 transport 改回 `"cli"`，再重新打开主控会话；不要自动重试已启动但失败的 ACP 任务。

### 自定义 Agent 与主控

从 0.4.0 起，Agent Bridge 使用用户级注册表：

```text
%USERPROFILE%\.agent-bridge\registry.json
```

所有主控共享这份 Agent/主控定义；每个主控仍在各自的 `config.json` 中保存顺序、模型覆盖、启用状态、运行记录和日志。合并优先级为：

```text
内置 Agent 默认值 < 用户注册表定义 < 当前主控 config.json 覆盖项
```

主控可以通过只读 `bridge_agents` 查询已注册 Agent 的 `id`、连接方式、能力、权限和模型。添加、删除或修改可执行命令只允许在本机控制台或本地 CLI 完成，MCP 不提供注册表写操作。

#### 添加 ACP Agent

```jsonc
{
  "id": "my-acp-agent",
  "label": "我的 ACP Agent",
  "transport": "acp",
  "command": ["node", "C:/Tools/my-agent.mjs", "acp"],
  "models": {
    "write": ["provider/model"],
    "read": ["provider/model"],
    "smoke": ["provider/model"]
  },
  "capabilities": { "read": true, "write": true },
  "permissions": "workspace-v1",
  "acp": {
    "protocolVersion": 1,
    "modelOptionId": "model",
    "effortOptionId": "effort",
    "modeOptionId": "mode",
    "modeValue": "build"
  }
}
```

`effortOptionId` 和 `mode` 可选。通用 ACP Agent 只需暴露标准 `session/new`、`session/set_config_option`、`session/prompt`、`session/update` 和权限请求；OpenCode 的 `executor` 模式只是它的 profile，不再写死在通用客户端里。

#### 添加 CLI Agent

CLI 没有统一输出格式。新 CLI 需要输出 `bridge-result-v1`，现有五个 CLI 继续使用各自的内置 parser：

```jsonc
{
  "id": "my-cli-agent",
  "label": "我的 CLI Agent",
  "transport": "cli",
  "command": ["node", "C:/Tools/my-cli.mjs"],
  "stdin": "prompt",
  "models": {
    "write": ["model-a"],
    "read": ["model-a"],
    "smoke": ["model-a"]
  },
  "capabilities": { "read": true, "write": true },
  "permissions": "agent-managed",
  "cli": {
    "args": ["--model", "{{model}}", "--mode", "{{mode}}"],
    "output": { "profile": "bridge-result-v1" }
  }
}
```

可用模板变量为 `{{model}}`、`{{prompt}}`、`{{cwd}}`、`{{mode}}`、`{{usageFile}}`。`stdin: "prompt"` 时提示词通过 stdin 发送，`cli.args` 不能再包含 `{{prompt}}`；`stdin: null` 时 `cli.args` 必须包含 `{{prompt}}`，避免任务静默丢失。标准结果示例：

```json
{
  "type": "result",
  "ok": true,
  "text": "最终报告",
  "sessionId": "可选",
  "usage": {},
  "cost": {},
  "error": null,
  "meta": {}
}
```

进程退出码 0、`ok: true`、无结构化错误，只是执行成功；写任务仍必须通过桥接器独立重跑的 `verify` 和证据检查。

#### 本机管理命令

```powershell
node .\plugins\agent-quota-relay\bin\agent-bridge.mjs agents list
node .\plugins\agent-quota-relay\bin\agent-bridge.mjs agents add --file .\my-agent.json
node .\plugins\agent-quota-relay\bin\agent-bridge.mjs agents test my-acp-agent
node .\plugins\agent-quota-relay\bin\agent-bridge.mjs agents remove my-acp-agent

node .\plugins\agent-quota-relay\bin\agent-bridge.mjs controllers add --id my-editor --label "我的主控" --bridge-home "C:\Users\me\.agent-bridge\hosts\my-editor"
node .\plugins\agent-quota-relay\bin\agent-bridge.mjs controllers list
node .\plugins\agent-quota-relay\bin\agent-bridge.mjs controllers remove my-editor

node .\plugins\agent-quota-relay\bin\agent-bridge.mjs registry status
node .\plugins\agent-quota-relay\bin\agent-bridge.mjs registry off
node .\plugins\agent-quota-relay\bin\agent-bridge.mjs registry on
```

也可以双击 `open-console.cmd`，在“Agent 与主控注册”区域用表单管理。`agents test` 只做静态探测，不发送模型请求；真实试跑仍使用 `smoke --adapter <id>` 或控制台试跑按钮。

#### 添加自定义主控

自定义主控需要支持本机 stdio MCP。先注册一个独立状态目录，再把 MCP Server 地址和以下环境变量填入主控：

```text
AGENT_BRIDGE_HOST=<主控 ID>
AGENT_BRIDGE_HOME=<该主控的绝对状态目录>
```

如果主控自身也是可执行 Agent，在 Agent 定义中设置 `hostId`（控制台表单也有该字段），桥接器会跳过自派活。注册表关闭或删除定义不会删除历史运行、日志和 ledger。

#### 安全边界

- 注册表是本地可执行配置，只允许当前 Windows 用户修改。
- 不在注册表保存 API Key、Token、Cookie 或凭据；Agent 使用自己的登录态。
- 命令以 argv 数组执行，`shell: false`，不接受 `.cmd`/`.bat` 包装器。
- ACP 的 `workspace-v1` 只控制结构化权限请求，不是操作系统沙箱；只读模式会拒绝编辑和终端请求。
- CLI 的 `agent-managed` 表示工具权限由 CLI 自己负责，桥接器不能把它变成沙箱。
- 注册表会拒绝凭据命名的字段，并扫描命令/参数数组中的常见密钥赋值；仍不要把秘密写进命令参数。
- 静态探测不消耗模型额度；实时探测会明确发送一次小请求。

### 命令行调试

也可以直接在 PowerShell 里运行以下命令。

```powershell
cd .\plugins\agent-quota-relay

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

## 本机网页控制台

在 Windows 上双击根目录的 `open-console.cmd`。终端会启动本机服务并打开默认浏览器，保持终端运行即可。可在终端按 Ctrl+C 关闭服务。

控制台支持切换已登记主控、管理用户级 Agent/主控注册、分别调整读写任务的调用顺序和模型、试跑单个助手、查阅近期派活和验收摘要，以及打开官方领取入口和设置每日 Windows 提醒。配置保存应用到所选主控的状态目录；注册表定义按当前 Windows 用户共享；提醒与手动确认也按当前用户保存。共用目录会在页面中标明。

打开页面时读取本机状态，不自动查询账户余额，也不自动签到或领取。「官方领取与每日提醒」只通过官方 URL Protocol 打开 WorkBuddy、TRAE CN、Qoder CN 客户端；签到、领取和资格确认都由你在官方界面完成。Windows 提醒默认关闭，可在控制台启用；点击通知会打开对应官方客户端。试跑发送一次模型请求，页面会先提示。低额度分阶段是主控可读取的偏好，建议根据最近有验收结果的同类运行生成，并可加入草稿后显式保存。

```powershell
node .\plugins\agent-quota-relay\bin\agent-bridge.mjs console --no-open

# 可选：固定本机端口，便于脚本或预览工具连接
node .\plugins\agent-quota-relay\bin\agent-bridge.mjs console --no-open --port 4318
```

上面的命令只启动服务并打印登录链接。本机控制台仅监听 `127.0.0.1`，本次启动链接用于验证访问身份。启动链接中的 `#token=...` 是本次控制台的访问令牌，不要发到聊天、截图或公开日志里。

## 官方领取与每日提醒

Agent Bridge 不提供账户余额查询。需要查看 OpenCode、Qoder、CodeBuddy、TRAE 等平台余额时，推荐使用 [Pane](https://github.com/Aafff623/pane) 这类成熟方案；本项目的 `bridge_status` 只报告安装、登录、冷却和近期耗尽记录，不返回剩余额度。

每日签到或领取请在官方客户端完成。控制台提供：

- WorkBuddy / CodeBuddy CN：打开官方客户端，查看当前积分与活动入口；官方未公开统一每日签到规则。
- TRAE CN：打开官方客户端，在头像菜单签到；官方说明免费用户每日 100 积分、会员每日 200 积分。
- Qoder CN：打开官方客户端，在用量面板领取；免费体验版自 2026-11-19 起不再开放，需符合试用、付费订阅或会员卡资格。
- 每日 Windows 提醒：默认关闭；启用后每天在设定时间提醒未手动确认的平台。点击通知通过官方 URL Protocol 打开对应客户端。

```powershell
# 查看官方入口和提醒状态
node .\plugins\agent-quota-relay\bin\agent-bridge.mjs rewards status

# 打开官方客户端
node .\plugins\agent-quota-relay\bin\agent-bridge.mjs rewards open trae

# 在官方客户端完成后手动确认
node .\plugins\agent-quota-relay\bin\agent-bridge.mjs rewards confirm trae

# 启用每日提醒（默认 10:05）
node .\plugins\agent-quota-relay\bin\agent-bridge.mjs rewards reminder on

# 更改提醒时间
node .\plugins\agent-quota-relay\bin\agent-bridge.mjs rewards reminder on --time 09:30

# 关闭提醒
node .\plugins\agent-quota-relay\bin\agent-bridge.mjs rewards reminder off

# 立即发送一次提醒测试
node .\plugins\agent-quota-relay\bin\agent-bridge.mjs rewards toast workbuddy
```

提醒只发送 Windows 通知，不读取 Cookie、Token 或设备指纹，不模拟点击，不调用社区逆向端点，也不会自动提交签到或领取。手动确认按当前 Windows 用户保存，所有主控共享；确认记录会在 14 天后自动清理。官方规则和资格可能变化，请以官方客户端当时显示为准。

## 低额度分阶段模式

普通任务继续使用原有派活方式。多个 CLI 额度紧张，且任务可以按交付物独立验收时，由用户或主控选择分阶段模式。

1. 开始前由主控列出各阶段的交付物、验收命令、首选和备选 CLI。给最难拆的阶段先留额度。能连续完成时可以沿用同一 CLI。不同 CLI 的余额单位不可直接相加，未知余额按未知处理。
2. 每次派一个阶段。在 `bridge_run` 传入 `stage: { id, baseline, handoff? }`、`task`、仓库根目录 `cwd`、`verify` 和 `adapter`（锁定一个 CLI）或 `order`（启动前允许按顺序跳过不可用 CLI）。`id` 是阶段名，`baseline` 是 `git rev-parse HEAD` 返回的完整提交 ID。CLI 入口使用同样字段，通过 `run --request-file <json>` 传入。派活前须处于该提交且 Git 工作树干净。
3. 桥接器重跑验收命令后，主控复核实际改动，再把通过验收的成果提交到本地。下一阶段以新提交为基准，`handoff` 简要列明成果位置、已验证行为、关键约定和已发生的外部操作。
4. CLI 启动后报额度不足时，桥接器保留失败现场并报告本阶段基准。主控查阅证据和外部操作状态，再从同一提交准备干净工作树，沿用相同阶段 ID、任务、验收和交接说明，指定备选 CLI。失败现场可单独留存。Git 基准覆盖已提交的文件，忽略的文件和外部状态需要主控另行核对。

## 配置

配置保存在当前主控状态目录下的 `config.json`，首次运行会自动生成。Codex 的默认路径是 `%USERPROFILE%\.codex\agent-bridge\config.json`。其他主控的目录由安装配置或 `AGENT_BRIDGE_HOME` 指定。

主控可以通过 `bridge_config` 的 `get` 查询当前配置，通过 `set_order` 保存顺序，通过 `set_models` 为某个适配器保存 `read` 或 `write` 模型列表。为 `set_order` 指定 `mode` 只更新对应任务模式，省略时更新两项。保存时检查模型标识格式，模型对当前账号是否可用需要实际派活确认。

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
    "opencode": { "transport": "cli", "models": { "write": ["opencodego/glm-5.3#high"], "read": ["opencodego/glm-5.3#high"], "smoke": ["opencodego/glm-5.3#high"] } },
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

| 宿主 | 独立状态目录 | 独立插件副本 |
|---|---|---|
| Codex | `%USERPROFILE%\.codex\agent-bridge` | Codex 插件市场安装副本 |
| OpenCode | `%USERPROFILE%\.config\opencode\agent-bridge\state` | `%USERPROFILE%\.config\opencode\agent-bridge\plugin` |
| Claude Code | `%USERPROFILE%\.claude\agent-bridge\state` | `%USERPROFILE%\.claude\agent-bridge\plugin` |

每个宿主的状态目录分别保存 `state.json`、`ledger.jsonl`、`runs/` 和 `logs/`。Claude Code 不再共用 OpenCode 的副本或状态；安装脚本会备份旧登记，并在 Claude 配置不存在时只迁移旧 `config.json`，不复制运行历史。官方领取提醒与手动确认按 Windows 登录用户保存在 `%LOCALAPPDATA%\AgentBridge\rewards.json`，不属于宿主状态目录。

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

运行记录、日志和备份默认只保留在本机，不会自动上传到任何中心服务。需要删除时，先备份，再按「卸载与清理」里的路径处理。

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

- 任务说明会要求执行 Agent 只在工作目录内改动，避开凭据和无关重构，并禁止推送、发版和改写 Git 历史。CLI 路径的实际工具权限由所用执行 Agent 和运行环境控制；ACP 的 `workspace-v1` 只按结构化路径和工作目录决定 `allow_once`，不是操作系统沙箱。
- 桥接器会拒绝在 `verify` 里执行受限制的命令，例如 `git push`。默认策略检查跟踪分支对应的上游提交是否变化，发现异常会让该次运行以失败结束。
- 任务书、CLI 输出和验收结果会写入本地状态目录。任务内容也会按所选 CLI 的正常流程提交给其服务。请按所用服务的数据规则选择任务，避免在任务书里放入凭据，并将日志与备份保留在本机。
- 官方领取提醒只使用代码内置的官方 URL Protocol 和 Windows 通知，不接受请求方传入任意 URL，不读取平台 Cookie、Token 或设备指纹，也不自动提交签到或领取。

## 隐私与数据

- 桥接器自身没有遥测、分析或账号上报；它不会把运行记录、日志或用量发送到项目维护者。
- 本机网页控制台只监听 `127.0.0.1`，使用随机访问令牌和 CSP；启动链接本身含令牌，不要分享。
- 任务说明、执行 Agent 的提示词和输出会按所选 ACP/CLI Agent 的正常流程提交给对应服务商，适用该服务商的隐私和数据处理规则。
- 任务书、CLI 输出、验收结果、`run.json`、`ledger.jsonl`、`logs/` 和备份保存在本机状态目录，可能包含项目代码和敏感上下文。分享前请脱敏。
- 注册表和宿主配置不保存 API Key、Token、Cookie 或密码；凭据由各 Agent 自己的登录态管理。
- 删除本地数据的方法见「卸载与清理」。删除前请先备份需要保留的运行证据。

## 已知限制

- 常规状态检查只报告安装、登录、冷却和近期额度错误，不展示账户余额。实时探测 `status --live` 会发送一个小的模型请求来试用，可能消耗额度。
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
- Windows 专属：路径、`.cmd` 处理、`taskkill` 都按 Windows 实现；需要 Node.js 22 或更高版本。

## 卸载与清理

先备份需要保留的 `runs/`、`logs/`、`ledger.jsonl` 和 `state.json`。下面的删除操作不可恢复。

### Codex

```powershell
codex mcp remove agent-bridge
codex plugin remove agent-quota-relay@agent-quota-relay-local
codex plugin marketplace remove agent-quota-relay-local
Remove-Item -LiteralPath "$env:USERPROFILE\.codex\agent-bridge" -Recurse -Force
```

### Claude Code

```powershell
claude mcp remove agent-bridge
Remove-Item -LiteralPath "$env:USERPROFILE\.claude\agent-bridge" -Recurse -Force
```

### OpenCode

从 `~\.config\opencode\opencode.json` 的 `mcp` 对象中删除 `agent-bridge` 条目，再删除：

```powershell
Remove-Item -LiteralPath "$env:USERPROFILE\.config\opencode\agent-bridge" -Recurse -Force
```

### 共享用户数据

官方领取提醒和手动确认保存在 `%LOCALAPPDATA%\AgentBridge\rewards.json`；如果不再使用，可以单独删除。`backup-codex-state.ps1` 生成的备份在 `backups\` 下，默认已被 `.gitignore` 忽略。

如果只想停止使用但保留运行证据，只移除插件/MCP 登记，不要删除状态目录。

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
- 显式传入的 `env` 永远保留并覆盖宿主值，但只能用于非凭据的运行参数。自定义 Agent 的 API Key、Token 和登录态应由 Agent 自己管理，不写入注册表或主控配置。

## 开发与验证

需要 Node.js 22+ 和 Windows。以下命令都在 `plugins/agent-quota-relay` 目录运行：

```powershell
npm test
npm run test:mcp
```

`npm test` 是完整测试套件，也是 CI 使用的入口；`npm run test:ci` 是更快的精选子集。提交改动前请至少跑完整套件和 MCP 握手，并确认没有把凭据、个人路径或真实任务日志写进仓库。贡献说明见 [CONTRIBUTING.md](CONTRIBUTING.md)，安全问题见 [SECURITY.md](SECURITY.md)，社区行为见 [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)。

## 目录结构

```
agent-quota-relay/
├─ .agents/plugins/marketplace.json     # 本地 marketplace
├─ .github/                             # CI、CodeQL、Dependabot、issue/PR 模板
├─ install.ps1                          # Codex 安装/重装
├─ install-claude.ps1                   # Claude Code 安装及 MCP 注册
├─ install-opencode.ps1                 # OpenCode 副本安装 + 一致性校验
├─ open-console.cmd                     # Windows 本机网页控制台入口
├─ backup-codex-state.ps1               # Codex 状态备份 + 哈希清单
├─ tools/handoff-manifest.mjs           # 交接清单生成与校验
├─ plugins/agent-quota-relay/
│  ├─ .codex-plugin/plugin.json         # 插件清单
│  ├─ .mcp.json                         # MCP stdio 服务声明
│  ├─ bin/agent-bridge.mjs              # 手工调试 CLI
│  ├─ server/mcp-server.mjs             # MCP 服务
│  ├─ server/local-console.mjs          # 本机控制台服务
│  ├─ server/console/                   # 控制台页面与交互
│  ├─ skills/delegate/                  # Codex skill + CLI playbook
│  └─ src/                              # 适配器、探测、执行器、状态、官方提醒
├─ README.md
├─ README.en.md                         # 英文摘要
├─ CHANGELOG.md
├─ CONTRIBUTING.md
├─ CODE_OF_CONDUCT.md
├─ THIRD_PARTY_NOTICES.md
└─ SECURITY.md
```
