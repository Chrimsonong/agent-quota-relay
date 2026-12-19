# Agent Quota Relay

Agent Quota Relay 是一个**本地多 Agent 派活与验收工具**。你平时对话的 AI（主控）通过 MCP 把范围明确、可验证的任务交给另一个已安装的编程 Agent；桥接器负责选择可用 Agent、独立重跑验收命令，并保留改动证据和失败现场。

它不是模型服务，也不显示账户余额；不会自动签到或绕过平台限制。需要查看余额时，建议使用 Pane 等成熟工具。仓库名为 `agent-quota-relay`，内部引擎、CLI 命令和 MCP 名称保留 `agent-bridge`，以兼容现有安装。本项目与 OpenCode、Qoder CN、CodeBuddy、GitHub Copilot、TRAE、WorkBuddy 等厂商无隶属或背书关系；相关名称仅用于说明兼容对象。

> **关于 Antigravity：** 它的[服务条款](https://antigravity.google/terms)禁止把 Antigravity 提供的凭据（如 OAuth 令牌）拿到官方运行时之外使用、修改或绕过运行时、或把它改造成供外部代理循环使用的原始模型代理，也禁止在多用户间共享、合并或转卖额度；违反可能导致 Antigravity 访问被暂停（可申诉，官方说明不影响 Google 账号）。通过受支持接口调用是条款明确允许的，例如经 ACP 接入、作为其他主控的子代理、或无头 CLI。本项目只支持这类受支持方式，请勿在官方运行时之外搬运或转用它的凭据。

[English README](README.en.md)

> 这份 README 按**完全没接触过 MCP/ACP 的 Windows 用户**来写。你只需要会解压文件、在 PowerShell 里运行命令。遇到不懂的名词，先看下面的「先把名词说清楚」。

## 当前版本（0.6.0）

下载 [最新正式版](https://github.com/Chrimsonong/agent-quota-relay/releases/latest)，或查看 [变更日志](CHANGELOG.md)。

0.6.0 提供 Windows x64 原生便携包（Rust + Tauri），包含 `agent-bridge.exe` 和 `aqr-desktop.exe`。托盘仪表盘采用无边框浮窗，点击其他窗口后自动收起。原生 Relay 运行需要 WebView2 Runtime（桌面端），无需 Node.js 或 Electron；外部执行 Agent 仍使用自身所需的运行环境。下方 Node.js 安装流程适用于仍受支持的 0.5.3 兼容版。[原生版使用与迁移说明](native/README.md)。

`main` 由 Windows CI 验证 Node.js 22/24、完整测试套件、MCP 握手和跟踪文件的秘密扫描；完整集成也可在本机运行 `npm test` 和 `npm run test:mcp`。

- 内置 OpenCode、Qoder CN、CodeBuddy、GitHub Copilot CLI、TRAE CLI 五个执行 Agent。
- OpenCode 支持原有 CLI 路径与可选 ACP v1 通道；自定义 Agent 也统一通过 ACP/CLI 接入。
- 用户级注册表支持添加自定义 ACP Agent、CLI Agent 和 MCP 主控，各主控共享定义、隔离运行状态。
- 本机网页控制台可管理 Agent/主控、调用顺序、模型、试跑、运行证据、官方领取入口和每日提醒。
- 写任务必须通过桥接器独立验收；执行 Agent 启动后失败会停止自动回退，保留现场供主控检查。
- 面向 Windows 本机使用，无新增运行时依赖。

## 目录

- [先把名词说清楚](#先把名词说清楚)
- [你需要准备什么](#你需要准备什么)
- [5 分钟安装](#5-分钟安装)
- [打开控制台](#打开控制台)
- [桌面客户端（可选）](#桌面客户端可选)
- [控制台第一次设置](#控制台第一次设置)
- [添加自定义 Agent](#添加自定义-agent)
- [添加自定义主控](#添加自定义主控)
- [从主控派活](#从主控派活)
- [看懂运行结果](#看懂运行结果)
- [常见问题](#常见问题)
- [安全与隐私](#安全与隐私)
- [升级、备份、卸载](#升级备份卸载)
- [进阶参考](#进阶参考)
- [开发与验证](#开发与验证)
- [目录结构](#目录结构)
- [第三方组件](THIRD_PARTY_NOTICES.md)

## 先把名词说清楚

| 名词 | 用大白话说 |
|---|---|
| **主控** | 你平时聊天的那个 AI，比如 Codex、Claude Code、OpenCode。它负责理解需求、拆任务、验收结果。 |
| **执行 Agent** | 真正动手改代码的编程助手，比如 OpenCode、Qoder CN、CodeBuddy、GitHub Copilot CLI、TRAE CLI，或你自己接入的 Agent。 |
| **MCP** | 主控调用外部工具的标准接口。桥接器就是一个本机 MCP 服务。 |
| **ACP** | 一种更通用的 Agent 连接协议。支持 ACP 的 Agent 可以直接对话；不支持时走 CLI。 |
| **CLI** | 命令行方式。桥接器启动 Agent 的命令行程序，把任务交给它。 |
| **状态目录** | 桥接器保存配置、运行记录、日志和证据的文件夹。每个主控用自己的目录，不要和工作区共用。 |
| **注册表** | 保存自定义 Agent 和主控定义的本机文件，默认在 `%USERPROFILE%\.agent-bridge\registry.json`。 |

整个流程可以想成：

```text
你 → 主控 AI → MCP → Agent Quota Relay → 执行 Agent（ACP 或 CLI）→ 改代码
                                      ↓
                                独立跑验收命令
                                      ↓
                                保存证据和结果
```

## 你需要准备什么

开始前只需要四样东西：

1. **Windows 10 或 Windows 11**。这个项目目前只支持 Windows。
2. **原生桌面版需要 WebView2 Runtime；Node.js 兼容版需要 Node.js 22 或更高版本。** 下方安装流程针对兼容版。
3. **一个能接入 MCP 的主控**：Codex、Claude Code、OpenCode，或其他支持本机 stdio MCP 的工具。
4. **至少一个已安装并登录的执行 Agent**：OpenCode、Qoder CN、CodeBuddy、GitHub Copilot CLI、TRAE CLI 中的一个，或你自己按 ACP/CLI 接入的 Agent。

不需要把 API Key、Token、Cookie 填进这个项目。执行 Agent 用它们自己的登录状态；桥接器只负责派活和验收。

## 5 分钟安装

### 第 1 步：安装 Node.js 22+

1. 打开 [Node.js 官网](https://nodejs.org/)。
2. 下载 **LTS** 版本（22 或 24 都可以）。
3. 一路点下一步安装。
4. 关闭旧 PowerShell 窗口，重新打开一个，输入：

```powershell
node -v
```

看到 `v22.x.x` 或 `v24.x.x` 就对了。如果看到 `v20` 或更低，说明还是旧版本，请重新安装 Node 22+。

### 第 2 步：下载项目

1. 打开 [最新正式版](https://github.com/Chrimsonong/agent-quota-relay/releases/latest)。
2. 在 **Assets** 下下载 **Source code (zip)**。
3. 解压到一个简单路径，例如：

```text
C:\AgentQuotaRelay
```

路径里可以有中文，但为了少出问题，建议先用短英文路径。

### 第 3 步：在项目目录打开 PowerShell

在解压后的文件夹里，按住 `Shift` 点右键，选择 **在此处打开 PowerShell 窗口**。或者打开 PowerShell 后输入：

```powershell
cd C:\AgentQuotaRelay
```

确认当前目录对了：

```powershell
Get-Location
```

应该显示 `C:\AgentQuotaRelay`。

### 第 4 步：解除脚本锁定（只做一次）

从浏览器下载的 ZIP 可能带“来自 Internet”的标记，PowerShell 会拒绝运行脚本。先执行：

```powershell
Unblock-File .\install.ps1, .\install-claude.ps1, .\install-opencode.ps1
```

如果仍然提示“禁止运行脚本”，可以只对这次安装使用：

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

`-ExecutionPolicy Bypass` 会绕过本机执行策略，只对已经核对来源的文件使用。

### 第 5 步：安装到你的主控

按你平时用的主控选一个，**不要三个都装**。

#### Codex

```powershell
.\install.ps1
```

脚本会登记本地插件市场、安装插件，并检查插件版本。

#### Claude Code

```powershell
.\install-claude.ps1
```

脚本会复制 Claude 专用插件副本，并注册用户范围的 MCP。重复运行会刷新副本，保留 `%USERPROFILE%\.claude\agent-bridge\state`。

#### OpenCode

```powershell
.\install-opencode.ps1
```

脚本会复制插件并校验。第一次安装时，它会在终端打印一段需要加入 `~\.config\opencode\opencode.json` 顶层 `mcp` 对象的条目；把它合并进已有配置，再打开一个新会话。

#### 其他支持 stdio MCP 的主控

配置命令为 `node`，参数为本仓库内：

```text
C:\AgentQuotaRelay\plugins\agent-quota-relay\server\mcp-server.mjs
```

环境变量：

```text
AGENT_BRIDGE_HOST=<主控 ID>
AGENT_BRIDGE_HOME=<该主控的绝对状态目录>
```

每个主控使用自己的状态目录，例如 `C:\AgentQuotaRelayState\my-editor`。

### 第 6 步：确认装好了

1. 打开主控的**新对话**（旧对话可能还看不到新 MCP 工具）。
2. 让主控调用 `bridge_agents`。
3. 再调用 `bridge_status`，参数 `live=false`。
4. 如果 Claude Code 看不到，输入 `/mcp` 检查 `agent-bridge` 是否已连接。
5. 如果 OpenCode 看不到，确认 `opencode.json` 里的 `mcp` 条目已经合并，并重启会话。

能读到 Agent 列表和状态，就说明安装成功。下一步是打开控制台。

## 打开控制台

控制台是管理 Agent、主控、调用顺序、模型和运行记录的本机网页。它只监听 `127.0.0.1`，不会暴露到局域网或公网。

### 启动

在项目目录双击：

```text
open-console.cmd
```

会弹出一个黑色终端窗口，并自动打开默认浏览器。**不要关闭这个终端窗口**；关闭它控制台就停了。用完后在终端里按 `Ctrl+C` 停止服务。

如果浏览器没有自动打开，看终端里打印的链接，复制到浏览器打开。链接长这样：

```text
http://127.0.0.1:4319/#token=一长串随机字符
```

`#token=` 后面是本次控制台的访问令牌。**不要把这个链接发到聊天、截图或公开日志里。**

### 如果页面打不开

| 现象 | 处理 |
|---|---|
| 提示 `Node.js 22 or later is required` | 安装 Node 22+，重新打开终端。 |
| 浏览器显示 `401` 或“请使用启动器提供的链接打开控制台” | 不要直接打开 `http://127.0.0.1:4319`，使用终端里带 `#token=` 的完整链接。 |
| 端口被占用 | 用固定端口启动：`node .\plugins\agent-quota-relay\bin\agent-bridge.mjs console --no-open --port 4318`，再打开打印的链接。 |
| 页面空白或一直转圈 | 看终端里的错误；按 `Ctrl+C` 关掉后重新双击 `open-console.cmd`。 |

### 页面总览

![控制台总览，使用演示数据](assets/screenshots/console-overview.png)

从上到下依次是：

1. **宿主**：当前正在管理哪个主控。Codex 默认显示 `Codex`；自定义主控会出现在下拉框里。
2. **状态目录**：这个主控的配置、运行记录和日志放在哪里。
3. **Agent 与主控注册**：添加、编辑、删除自定义执行 Agent 和自定义主控。
4. **调用配置**：分别设置「写任务」和「只读任务」的 Agent 优先级、模型。
5. **推荐 / 低额度分阶段**：基于近期运行记录的提示，默认不改变你的配置。
6. **助手状态**：显示每个 Agent 是否已安装、登录是否未知，以及「试跑」按钮。
7. **官方领取与每日提醒**：只打开官方客户端，不自动签到。
8. **最近运行**：查看派活记录和验收摘要。

> 截图来自一个临时演示状态目录，不是你的真实数据。

## 桌面客户端（可选）

### 原生便携版（0.6.0）

从 [GitHub Release](https://github.com/Chrimsonong/agent-quota-relay/releases/latest) 下载 `AgentQuotaRelay-0.6.0-windows-x64.zip`，解压至固定目录，核对包内 `SHA256SUMS.txt`，双击 `aqr-desktop.exe`。已有 MCP 主控可以按[原生迁移说明](native/README.md#已安装宿主迁移)切换到 `agent-bridge.exe`，保留原状态目录和历史记录。

- 单击托盘图标打开或收起仪表盘；点击其他窗口时，面板自动收起。
- 仪表盘没有 Windows 系统标题栏和外围描边，拖动面板品牌栏可以移动。
- 右键托盘可打开面板、控制台、刷新宿主列表、重置位置、开机自启或退出。
- 从仪表盘或托盘菜单打开控制台时，使用独立应用窗口。双击 `open-console.cmd` 也可直接打开控制台。

### Electron 兼容版（0.5.3）

除了网页控制台，仓库里还有一个常驻托盘的桌面客户端：点托盘图标弹出面板，点面板以外的区域自动收起，不需要一直留着浏览器窗口。

它和网页控制台共用同一套本机服务与配置，两者可以同时使用。

#### 运行

要求和安装插件时相同：Node.js 22 及以上。

```powershell
cd desktop
npm ci
npm start
```

第一次启动会弹出面板，任务栏右下角也会出现托盘图标。

#### 打包安装包

```powershell
cd desktop
npm run dist
```

产物是 `desktop\release\AgentQuotaRelay-Setup-0.5.3.exe`。按当前用户安装，不需要管理员权限。

#### 使用

- 单击托盘图标：打开或收起面板
- 拖动面板顶栏：移到想要的位置，下次打开仍在原处；位置超出当前屏幕时自动回到托盘旁
- 点击面板以外的区域：自动收起
- 按 `Esc`：先关闭运行详情，再按一次收起面板
- 右键托盘图标：打开面板、打开网页控制台、重置面板位置、开机自启、退出
- 关闭面板不会退出程序，只有托盘菜单里的「退出」才真正结束

面板可以查看 Agent 状态、试跑、查看或停止运行，以及处理每日领取。调整调用顺序或模型请用网页控制台。

#### 说明

- 桌面客户端会启动自己的本机服务实例，网页控制台仍按原方式启动，两者互不影响。
- 访问令牌只在桌面主进程中使用，不会出现在页面里。
- 安装包未做代码签名，首次运行可能出现 SmartScreen 提示。

## 控制台第一次设置

第一次打开时，只做下面 4 步就够了。不要一上来就改所有东西。

### 第 1 步：确认宿主

看页面右上角的 **宿主** 下拉框：

- 用 Codex 安装的，选 `Codex`。
- 用 Claude Code 安装的，选 `Claude Code`。
- 用 OpenCode 安装的，选 `OpenCode`。
- 如果你添加了自定义主控，选它的名字。

如果下拉框里没有你的主控，先看后面的「添加自定义主控」。

### 第 2 步：看助手状态

往下找到 **助手状态**。每个执行 Agent 会显示：

- **已安装**：本机找得到它的命令。
- **未安装**：需要先安装对应 CLI。
- **登录未知**：桥接器没有拿到登录证据，不代表一定没登录；先按该 Agent 官方方式登录，再重新打开控制台。
- **试跑**：发送一次真实模型请求，可能消耗额度。第一次只建议点一个，确认链路能通。

控制台不会替你安装 Agent，也不会保存 Agent 的账号密码。

### 第 3 步：设置调用顺序

在 **调用配置** 里，有两个标签：

- **写任务**：会让 Agent 修改代码的任务。
- **只读任务**：只让 Agent 阅读、分析、给建议，不改代码。

每个标签下是一列 Agent。**从上到下就是尝试顺序**：最上面的先试，失败或不可用再往下。

![控制台调用配置页，使用演示数据](assets/screenshots/console-config.png)

用右侧的 `↑` `↓` 按钮调整顺序。例如你想先让 CodeBuddy 做写任务：

```text
1. CodeBuddy CLI
2. Qoder CN CLI
3. TRAE CLI
4. ...
```

调整完以后，点右上角的 **保存更改**。看到“已保存”再离开页面。

### 第 4 步：设置模型（可选）

每个 Agent 下面有一个模型输入框：

```text
opencodego/glm-5.3#high
```

规则：

- **一行一个模型**。
- 留空表示不指定模型，由该 Agent 自己决定默认模型。
- 保存后影响**下一次**派活，不会改动已经在跑的任务。
- 模型名必须是你账号实际可用的；填错不会在保存时报错，但派活时会失败。

改完同样点 **保存更改**。

### 可选：低额度分阶段

默认关闭。只有当你至少两个执行 Agent 额度紧张，而且任务能拆成可独立验收的阶段时，再打开。打开后主控可以按阶段规划，但不会自动帮你判断余额。

## 添加自定义 Agent

如果你用的 Agent 不在内置五个里，或者你想接入自己的 ACP/CLI Agent，点 **添加 Agent**。

![添加 Agent 对话框上半部分](assets/screenshots/console-registry-dialog.png)

### 字段怎么填

| 字段 | 怎么填 |
|---|---|
| **ID** | 小写字母、数字、点、下划线或短横线，例如 `my-agent`。创建后不能改。不要用 `constructor` 这类保留词。 |
| **显示名称** | 给人看的名字，例如 `我的 ACP Agent`。 |
| **连接方式** | 优先选 **ACP v1**；Agent 不支持 ACP 时选 **CLI**。 |
| **权限策略** | ACP 固定 `workspace-v1`；CLI 固定 `agent-managed`。 |
| **宿主 ID（可选）** | 如果这个 Agent 同时也是一个主控，填那个主控的 ID，桥接器会禁止自己派给自己。 |
| **command** | JSON 数组，例如 `["node", "C:/Tools/my-agent.mjs", "acp"]`。不要填 API Key、Token 或密码。 |
| **烟测模型** | 「试跑」时使用的模型，一行一个。 |
| **写任务模型** | 修改代码时使用的模型，一行一个。 |
| **只读模型** | 只读分析时使用的模型，一行一个。 |
| **支持只读 / 支持写** | 按 Agent 实际能力勾选。 |

`command` 必须是合法的 JSON 数组。Windows 路径建议用正斜杠：

```json
["node", "C:/Tools/my-agent.mjs", "acp"]
```

或者把反斜杠写成两个：

```json
["C:\\Tools\\my-agent.exe"]
```

### ACP Agent 还要填什么

![添加 Agent 对话框下半部分](assets/screenshots/console-registry-dialog-bottom.png)

- **model 配置项**：默认 `model`。大多数 ACP Agent 用这个。
- **effort 配置项**：只有 Agent 把「型号」和「档位」分开时才填。
- **mode 配置项 / mode 值**：只有 Agent 需要指定模式时才填，例如 `build`。

不知道就保持默认。保存后先点该 Agent 的 **试跑**，能通再派真任务。

### CLI Agent 还要填什么

- **argv 模板**：额外的命令行参数，一行一个或写成 JSON 数组。可用变量：
  - `{{model}}`
  - `{{prompt}}`
  - `{{cwd}}`
  - `{{mode}}`
  - `{{usageFile}}`
- **提示词传递**：
  - 选 **提示词通过 stdin** 时，`argv 模板` 里不要再写 `{{prompt}}`。
  - 选 **提示词通过 argv** 时，`argv 模板` 必须包含 `{{prompt}}`。
- **输出 profile**：固定为 `bridge-result-v1`。你的 CLI 最后要输出类似：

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

填完点 **保存定义**。新 Agent 会出现在「执行 Agent」列表里，也会出现在调用配置和助手状态中。

## 添加自定义主控

如果你用的主控不在 Codex / Claude Code / OpenCode 里，可以先在控制台登记它。

![添加主控对话框](assets/screenshots/console-controller-dialog.png)

| 字段 | 怎么填 |
|---|---|
| **ID** | 小写 ID，例如 `my-editor`。创建后不能改。 |
| **显示名称** | 例如 `我的编辑器`。 |
| **状态目录** | **必须是绝对路径**，例如 `C:\AgentQuotaRelayState\my-editor`。不要和执行任务的工作区共用。 |

点 **保存定义** 后，这个主控会出现在页面顶部的宿主下拉框里。

注意：控制台只是登记它，**不会自动把 MCP 配置写进那个主控**。你还需要在那个主控里添加本机 stdio MCP：

```text
命令：node
参数：C:\AgentQuotaRelay\plugins\agent-quota-relay\server\mcp-server.mjs
环境变量：
  AGENT_BRIDGE_HOST=my-editor
  AGENT_BRIDGE_HOME=C:\AgentQuotaRelayState\my-editor
```

配好后，在那个主控的新会话里调用 `bridge_agents` 和 `bridge_status` 验证。

## 从主控派活

安装和配置完成后，你不需要记命令，直接对主控说人话即可。例如：

- 「先看看哪些执行 Agent 装好了，有没有登录或额度问题。」
- 「用 CodeBuddy 修这个 bug，只改这个目录，跑 `npm test` 验收。」
- 「优先用我已有的免费额度做这个修复，跑项目测试验收。」
- 「上次派活的证据给我。」

主控一般会按这个顺序调用工具：

1. `bridge_agents`：查有哪些 Agent、连接方式、能力和模型。
2. `bridge_status`：查安装、登录、冷却和近期额度错误。
3. `bridge_run`：派任务。写任务必须带 `verify` 验收命令。
4. `bridge_wait`：等待任务，查看当前阶段、最近一次输出和阶段时限。
5. `bridge_report`：看尝试、改动文件、验收输出、错误和日志。
6. `bridge_cancel`：按 `run_id` 请求停止。也可在运行详情中点击「停止运行」，或执行 `agent-bridge cancel <run-id>`。

写任务的成功条件不是 Agent 说“我做完了”，而是：

1. Agent 进程退出码为 0，且没有结构化错误；
2. `verify` 里的每条命令由桥接器重新运行并退出 0；
3. 没有检测到疑似 push 的上游变化。

### 跨工作区只读文件

任务需要读 `cwd` 之外的文件时，在 `bridge_run` 传 `read_roots: ["D:\\chrome\\architecture.md"]`，或用 CLI 的 `--read-root <路径>`（可重复）。路径必须存在、绝对，最多 16 项；盘符根、用户主目录、UNC、相对路径和通配符会被拒绝。Qoder、CodeBuddy、Copilot 会注入 `--add-dir`；TRAE 的同名参数会授予写权限，因此遇到 `read_roots` 会跳过并记 `read_roots_unsupported`。ACP 由权限决策器放行只读路径，编辑与终端仍限工作区；只读根不授予任何写权限。CLI 只在只读任务里接受 `read_roots`，写任务使用它会跳过该 CLI（`read_roots_unsupported`），因为写模式下的 `--add-dir` 会变成可写工作区。

权限拒绝不再算成功：只读任务出现任何拒绝即失败（`error.kind=permission_denied`），写任务仅在拒绝命中工作区或声明的只读根时失败。Agent 回复中的 `NEEDS_ACCESS: <绝对路径>` 会进入诊断并以 `needs_access` 失败。报告顶部新增 Access 段，列出只读根、拒绝路径与缺失路径。旧的“假成功”运行现在会失败，这是 0.5.2 的刻意行为变更。

## 看懂运行结果

在控制台底部打开 **最近运行**，点一条记录看详情。重点看：

- **状态**：`succeeded`、`failed`、`interrupted`、`running`。
- **changedDuringRun**：这次运行期间变脏的文件，最接近“这次改了什么”。
- **verify**：每条验收命令的实际输出和退出码。
- **error**：失败类型和建议。
- **logs**：执行 Agent 的输出日志。

如果失败，不要直接让另一个 Agent 重做。先看 `bridge_report` 里的改动和错误，确认现场，再决定是否继续。

对改动范围明确的 Qoder CN 小型写任务，单次传入 `timeout_sec: 300`，并在 `verify` 中列出聚焦检查。Qoder 跑完这些检查即提交报告，Relay 独立复跑，完整 CI 由主控在审查改动后执行。预检识别到已验证的 Qoder CN `1.1.98` 时，运行详情还会显示最近的读取、修改或检查动作。

失败的尝试可能留有报告。控制台在运行详情中将它标为「待复核」，主控可在 `bridge_report` 中查看原有运行状态、报告和验收结果。

提交停止请求后，用 `bridge_wait` 或运行详情确认结果。确认停止后，先检查本轮改动，再决定如何接续。如果进程树退出尚未确认，更新后的主控会拒绝向同一个工作区派发写任务。先独立核实进程已经退出并检查工作区，再移除报告 `stop.recoveryFile` 指向的恢复标记。若 worker 异常退出，下一次写任务的 `workspace_recovery` 错误也会给出标记路径。

## 常见问题

### `node` 不是内部或外部命令

Node.js 没装好，或者装完没有重开 PowerShell。安装 Node 22+，关闭所有 PowerShell 窗口，再重新打开。

### 提示 Node.js 22 or later is required

你还在用 Node 20 或更低。Node 20 已经结束维护，请升级到 Node 22 或 24。

### PowerShell 提示禁止运行脚本

先执行：

```powershell
Unblock-File .\install.ps1, .\install-claude.ps1, .\install-opencode.ps1
```

仍然不行时，只对已核对来源的安装脚本使用：

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

### 控制台 401 或提示 launch-required

不要直接打开 `http://127.0.0.1:4319`。使用终端里打印的完整链接，它带有 `#token=...`。这个链接不要分享。

### 控制台看不到我的主控

- 确认安装脚本已经运行过。
- 重启主控的新会话。
- Claude Code 用 `/mcp` 检查 `agent-bridge`。
- OpenCode 检查 `opencode.json` 的 `mcp` 条目。
- 自定义主控先在控制台「添加主控」，再把 MCP 配置写进那个主控。

### Agent 显示“未安装”

桥接器找不到它的命令。先按该 Agent 官方文档安装 CLI，登录，然后重新打开控制台。

### Agent 显示“登录未知”

这通常表示桥接器没有拿到登录证据，不代表一定没登录。先在终端运行该 Agent 自己的登录命令，再点「试跑」确认。

### 写任务一直失败

先看 `bridge_report`：

- `verify` 是否真的能失败？不要用 `Get-Content` 这种几乎总是退出 0 的命令。
- 验收命令是否写成了脚本文件？复杂引号建议放进 `.mjs` 或 `.ps1`。
- Agent 是否真的改了文件？看 `changedDuringRun`。
- 是否被额度、登录或超时挡住？看 `error.kind`。

### 提示 `AGENT_BRIDGE_HOME must be separate`

状态目录和任务工作区重叠了。给桥接器换一个独立目录，例如 `C:\AgentQuotaRelayState\codex`，不要放在你要改代码的仓库里。

### 添加 Agent 时 command 报错

`command` 必须是 JSON 数组，不是普通字符串。用双引号，路径建议用 `/`：

```json
["node", "C:/Tools/my-agent.mjs", "acp"]
```

### 控制台端口被占用

换一个端口：

```powershell
node .\plugins\agent-quota-relay\bin\agent-bridge.mjs console --no-open --port 4318
```

然后打开终端里打印的带 `#token=` 的链接。

## 安全与隐私

- 桥接器是**派活和验收层，不是操作系统沙箱**。执行 Agent 的实际工具权限由它自己和运行环境决定。
- ACP 的 `workspace-v1` 只校验结构化权限请求和工作区路径；它不是 OS 沙箱。
- 注册表是本地可执行配置，只允许当前 Windows 用户修改；MCP 不提供注册表写操作。
- 不要在注册表、主控配置、任务文本或命令参数里放 API Key、Token、Cookie、密码或私钥。
- 桥接器自身没有遥测或账号上报；本机控制台只监听 `127.0.0.1`，使用随机令牌和 CSP。
- 任务文本、提示词和输出会按所选 Agent 的正常流程发给对应服务商，适用该服务商的隐私规则。
- 运行记录、日志、`ledger.jsonl` 和备份保存在本机状态目录，可能包含项目代码和敏感上下文；分享前请脱敏。
- 官方领取提醒只打开官方客户端，不读取 Cookie、Token 或设备指纹，不自动签到或领取。

## 升级、备份、卸载

### 升级

重新运行对应的安装脚本即可：

```powershell
.\install.ps1          # Codex
.\install-claude.ps1   # Claude Code
.\install-opencode.ps1 # OpenCode
```

脚本会刷新插件副本并保留状态目录。升级前建议先备份，升级后重新调用 `bridge_agents` 和 `bridge_status`。

### 备份

```powershell
.\backup-codex-state.ps1
```

会把 Codex 状态目录复制到 `backups\codex-state-<时间戳>\`，并写 `manifest.json`（逐文件 SHA256）。

### 卸载与清理

先备份需要保留的 `runs/`、`logs/`、`ledger.jsonl` 和 `state.json`。下面的删除不可恢复。

**Codex：**

```powershell
codex mcp remove agent-bridge
codex plugin remove agent-quota-relay@agent-quota-relay-local
codex plugin marketplace remove agent-quota-relay-local
Remove-Item -LiteralPath "$env:USERPROFILE\.codex\agent-bridge" -Recurse -Force
```

**Claude Code：**

```powershell
claude mcp remove agent-bridge
Remove-Item -LiteralPath "$env:USERPROFILE\.claude\agent-bridge" -Recurse -Force
```

**OpenCode：**

从 `~\.config\opencode\opencode.json` 的 `mcp` 对象中删除 `agent-bridge` 条目，再删除：

```powershell
Remove-Item -LiteralPath "$env:USERPROFILE\.config\opencode\agent-bridge" -Recurse -Force
```

共享的领取确认保存在 `%LOCALAPPDATA%\AgentBridge\rewards.json`，不再使用时可以单独删除。

## 进阶参考

### 支持的执行 Agent

| 适配器 | 执行 Agent | 说明 |
|---|---|---|
| `opencode` | OpenCode CLI / ACP | 复用本机模型和 `executor` 配置，参与写任务 |
| `qoder` | Qoder CN CLI | 使用本机已登录的 Qoder CN 账号 |
| `codebuddy` | CodeBuddy CLI | 使用本机账号，可按任务设置模型 |
| `copilot` | GitHub Copilot CLI | 复用本机登录和套餐 |
| `trae` | TRAE CLI | 使用本机已登录的 TRAE 账号 |
| 自定义 ID | ACP Agent / CLI Agent | 用户级注册表，声明模型、能力与权限边界 |

源码默认顺序是 `opencode, qoder, codebuddy, copilot, trae`；实际调用以控制台或配置中的顺序为准。

### OpenCode ACP（可选）

默认仍使用 `opencode run --agent executor` CLI 路径。只有显式把当前主控 `config.json` 中的 `adapters.opencode.transport` 设为 `"acp"` 才启用 ACP；设为 `"cli"`、删除该字段或填入其他值都会回退 CLI。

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

ACP 使用 v1 的换行分隔 JSON-RPC stdio，提示词只通过 `session/prompt` 发送，不进入命令行参数。每次派活创建独立会话，不注册 MCP，并按 OpenCode 实际暴露的 `configOptions` 设置 `model`、`effort` 和 `executor` 模式。

遇到 ACP 协议或权限问题，先把 transport 改回 `"cli"`，再重新打开主控会话；不要自动重试已启动但失败的 ACP 任务。

### 自定义 Agent 的 JSON 示例

#### ACP Agent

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

`effortOptionId` 和 `mode` 可选。通用 ACP Agent 只需暴露标准 `session/new`、`session/set_config_option`、`session/prompt`、`session/update` 和权限请求。

#### CLI Agent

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

可用模板变量为 `{{model}}`、`{{prompt}}`、`{{cwd}}`、`{{mode}}`、`{{usageFile}}`。`stdin: "prompt"` 时提示词通过 stdin 发送，`cli.args` 不能再包含 `{{prompt}}`；`stdin: null` 时 `cli.args` 必须包含 `{{prompt}}`。

### 本机管理命令

```powershell
node .\plugins\agent-quota-relay\bin\agent-bridge.mjs agents list
node .\plugins\agent-quota-relay\bin\agent-bridge.mjs agents add --file .\my-agent.json
node .\plugins\agent-quota-relay\bin\agent-bridge.mjs agents test my-acp-agent
node .\plugins\agent-quota-relay\bin\agent-bridge.mjs agents remove my-acp-agent

node .\plugins\agent-quota-relay\bin\agent-bridge.mjs controllers add --id my-editor --label "我的主控" --bridge-home "C:\AgentQuotaRelayState\my-editor"
node .\plugins\agent-quota-relay\bin\agent-bridge.mjs controllers list
node .\plugins\agent-quota-relay\bin\agent-bridge.mjs controllers remove my-editor

node .\plugins\agent-quota-relay\bin\agent-bridge.mjs registry status
node .\plugins\agent-quota-relay\bin\agent-bridge.mjs registry off
node .\plugins\agent-quota-relay\bin\agent-bridge.mjs registry on
```

`agents test` 只做静态探测，不发送模型请求；真实试跑仍使用 `smoke --adapter <id>` 或控制台试跑按钮。

### 配置

配置保存在当前主控状态目录下的 `config.json`，首次运行会自动生成。Codex 默认路径是 `%USERPROFILE%\.codex\agent-bridge\config.json`。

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

主控也可以通过 `bridge_config` 的 `get`、`set_order`、`set_models` 读取和修改。

### 状态目录

| 宿主 | 独立状态目录 | 独立插件副本 |
|---|---|---|
| Codex | `%USERPROFILE%\.codex\agent-bridge` | Codex 插件市场安装副本 |
| OpenCode | `%USERPROFILE%\.config\opencode\agent-bridge\state` | `%USERPROFILE%\.config\opencode\agent-bridge\plugin` |
| Claude Code | `%USERPROFILE%\.claude\agent-bridge\state` | `%USERPROFILE%\.claude\agent-bridge\plugin` |

每个宿主的状态目录分别保存 `state.json`、`ledger.jsonl`、`runs/` 和 `logs/`。官方领取提醒与手动确认按 Windows 登录用户保存在 `%LOCALAPPDATA%\AgentBridge\rewards.json`。

`run.json` 是一次派活的完整证据：`attempts[]`、`verify[]`、`evidence.before/after/summary`、`result`、`error`。

`evidence.summary` 三个字段含义不同：

| 字段 | 含义 |
|---|---|
| `changedFiles` | 运行结束时仍然脏的文件（含运行前就已存在的改动） |
| `changedDuringRun` | 运行前干净或不存在、运行后变脏的文件，最接近「这次改了什么」 |
| `contentChanged` | git 仓库中 `git diff HEAD` 的哈希是否变化 |

非 git 目录没有 diff 哈希，`contentChanged` 退化为「按大小/mtime 判断是否有变化」。

### 低额度分阶段模式

多个 CLI 额度紧张，且任务可以按交付物独立验收时，由用户或主控选择分阶段模式。

1. 开始前由主控列出各阶段的交付物、验收命令、首选和备选 CLI。能连续完成时可以沿用同一 CLI。
2. 每次派一个阶段。`bridge_run` 传入 `stage: { id, baseline, handoff? }`、`task`、仓库根目录 `cwd`、`verify` 和 `adapter`（锁定一个 CLI）或 `order`。`id` 是阶段名，`baseline` 是 `git rev-parse HEAD` 返回的完整提交 ID。派活前须处于该提交且 Git 工作树干净。
3. 桥接器重跑验收命令后，主控复核实际改动，再把通过验收的成果提交到本地。下一阶段以新提交为基准。
4. CLI 启动后报额度不足时，桥接器保留失败现场并报告本阶段基准。主控查阅证据后，从同一提交准备干净工作树，指定备选 CLI 重试。

### 交接契约（handoff）

跨 Agent 传递产物时传清单和路径，不传正文。参照 DeepSeek Harness（MIT）子代理的过滤原则：子会话的推理、工具日志、stderr、diff 不进入父会话，只回选定的答案和终止状态。

```powershell
# 发送方：为产物目录生成清单
node tools\handoff-manifest.mjs build --root <目录> --out <文件> --label "Task artifacts"

# 接收方：先校验再使用
node tools\handoff-manifest.mjs verify --file <文件>
```

- 超过 `--max-hash-bytes`（默认 50 MB）的文件只登记不哈希，并写入 `unhashed` 计数。
- `verify` 退出码 0 表示完全一致，1 表示有漂移，2 表示参数错误。

### 子进程环境清洗

委派出去的所有 CLI 都从 `src/util.mjs` 的 `runProcess()` 启动，后者默认调用 `cleanChildEnv()`：

- 剥离凭据形状的变量：`*_API_KEY`、`*_TOKEN`、`*_SECRET`、`*_PASSWORD`、`*_CREDENTIAL`、`*_PRIVATE_KEY`，以及 `AWS_*`/`GOOGLE_APPLICATION_*` 中带密钥后缀的项。
- 保留 `PATH`、`APPDATA`、`AGENT_BRIDGE_HOME` 等运行必需项。
- 显式传入的 `env` 永远保留并覆盖宿主值，但只能用于非凭据的运行参数。

### 已知限制

- 常规状态检查只报告安装、登录、冷却和近期额度错误，不展示账户余额。`status --live` 会发送一个小的模型请求来试用，可能消耗额度。
- Copilot 的月度额度错误没有重置时间。桥接器会读取本地 `~/.copilot/session-state/*/events.jsonl` 的最近 quota 错误；观测超过 24 小时的旧记录会降级为 unknown。
- `verify` 命令通过 `cmd.exe /d /s /c` 执行。含复杂引号的命令建议改写成脚本文件。
- 崩溃恢复是「把上次未完成的 run 标为 interrupted」，不会自动重跑。
- 超时后进程树会被强制结束，该次尝试一律判失败，即使 CLI 已经打印了结果。
- 部分 CLI（尤其 TRAE）会自行追加额外检查，任务写得越开放耗时越长。任务里明确「只跑这一条验收命令，通过就停」能显著缩短时间；默认单次超时 900 秒。
- **安装目录是副本**：改完插件源码必须重新安装，否则 Codex 仍加载旧副本。
- Windows 专属：路径、`.cmd` 处理、`taskkill` 都按 Windows 实现；需要 Node.js 22 或更高版本。

## 开发与验证

需要 Node.js 22+ 和 Windows。以下命令都在 `plugins/agent-quota-relay` 目录运行：

```powershell
npm test
npm run test:mcp
```

`npm test` 是完整测试套件，也是 CI 使用的入口；`npm run test:ci` 是更快的精选子集。提交改动前请至少跑完整套件和 MCP 握手，并确认没有把凭据、个人路径或真实任务日志写进仓库。

贡献说明见 [CONTRIBUTING.md](CONTRIBUTING.md)，安全问题见 [SECURITY.md](SECURITY.md)，社区行为见 [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)。

## 目录结构

```text
agent-quota-relay/
├─ .agents/plugins/marketplace.json     # 本地 marketplace
├─ .github/                             # CI、CodeQL、Dependabot、issue/PR 模板
├─ assets/screenshots/                  # README 示例截图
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
├─ README.en.md                         # 完整英文版
├─ CHANGELOG.md
├─ CONTRIBUTING.md
├─ CODE_OF_CONDUCT.md
├─ THIRD_PARTY_NOTICES.md
└─ SECURITY.md
```
