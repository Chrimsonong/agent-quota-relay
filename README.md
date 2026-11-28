# Agent Bridge for Codex

把「写码 / 补测试 / 只读复核」这类边界清晰的工作派给本机已有的 agent CLI，
由 Codex 保留拆任务、定验收、审 diff 和最终决定的权力。

支持的 CLI：

| 适配器 | 入口 | 定位 |
|---|---|---|
| `opencode` | OpenCode CLI（`executor` agent） | 首选，复用本机 opencode 配置与额度 |
| `qoder` | Qoder CN CLI | 第二顺位，个人试用额度 |
| `codebuddy` | CodeBuddy CLI（WorkBuddy 内核） | 免费备用，默认 `glm-5.3-flash` |
| `copilot` | GitHub Copilot CLI | 复用本机登录与套餐，额度耗尽时跳过 |
| `trae` | TRAE CLI | 最后兜底，个人额度 |

表中顺序描述插件源码的默认配置；实际派活遵循当前用户指令及适用协作规则，配置也可能覆盖默认值。

## 它解决什么问题

直接让另一个 CLI 干活，常见失败是：

- 提示词被 PowerShell 引号吃掉，或被变长参数当成工具名；
- CLI 还停在只读模式，却回报「已完成」；
- 额度已耗尽，白等 60 秒才拿到 402；
- 写完没人复跑验收，只看 CLI 自述；
- 失败后换一个 CLI，却把失败上下文丢了，重复踩同一个坑。

Agent Bridge 把这些做成固定流程：

1. **探测**：可执行文件、版本、登录态、额度信号、冷却期；
2. **派活**：按配置顺序挑选通过预检的适配器，通过 argv/stdin 启动；已启动的 CLI 或后续验收失败时保留现场并停止自动回退；
3. **自验**：桥接器自己重跑 `verify` 命令，全过才算成功；
4. **取证**：记录 git/文件快照、changed files、成本、会话 ID、日志；
5. **反违规**：检测 upstream 变化（疑似 push）并立即判失败。

## 安装

```powershell
# 1) 注册本地 marketplace（`codex plugin` 从 Codex CLI 0.172+ 开始提供）
codex plugin marketplace add .

# 2) 查看 marketplace 名称
codex plugin marketplace list

# 3) 安装插件
codex plugin add codex-agent-bridge@codex-agent-bridge-local

# 4) 验证
codex plugin list
codex mcp list
```

安装后 Codex 会通过 `.mcp.json` 启动 `server/mcp-server.mjs`，并提供
`delegate` skill。

> 本插件不依赖 npm 包，全部是 Node ESM 标准库实现，装完即可用。

## 快速使用

对 Codex 说：

- 「先看哪些 CLI 能用」→ 调 `bridge_status`
- 「把这个修复派给最便宜的可用 CLI」→ 调 `bridge_run`
- 「上次派活的证据给我」→ 调 `bridge_report`

手工调试（不经过 Codex）：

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

## 配置

配置文件：`%USERPROFILE%\.codex\agent-bridge\config.json`
（首次运行自动生成；可用 `AGENT_BRIDGE_HOME` 覆盖整个状态目录）。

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

- 不 push、不建 release、不改 git 历史；`verify` 里的危险命令会被拒绝。
- 任务提示词固定注入「只在工作目录内改动、不碰凭据、不做无关重构」。
- 任务书、CLI 输出和验收结果会写入本地状态目录。任务内容也会按所选 CLI 的正常流程提交给其服务。请按所用服务的数据规则选择任务，避免在任务书里放入凭据，并将日志与备份保留在本机。
- 发现 push 立即把该次运行判失败并停止后续尝试。
- 桥接器不删除仓库文件；文件快照只读。

## 已知限制

- 额度通常没有无头查询接口：`quota: unknown` 表示「CLI 没暴露剩余额度」，
  不代表可用。要确认就 `status --live`（会花一点额度）。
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
  .\install.ps1 -Reinstall
  ```
- Windows 专属：路径、`.cmd` 处理、`taskkill` 都按 Windows 实现。

## opencode 接入

同一份插件也能给 opencode 用，两者状态互相隔离：

```powershell
# 复制到 opencode 配置目录，并做 SHA256 逐文件比对
.\install-opencode.ps1
# 只校验，不复制
.\install-opencode.ps1 -Check
```

安装位置 `~\.config\opencode\agent-bridge\`：

```
agent-bridge.cmd        # 设好 AGENT_BRIDGE_HOME / COPILOT_CACHE_HOME 的 CLI 包装器
plugin\                 # 插件副本（改动源码后须重跑 install-opencode.ps1）
state\                  # opencode 专属状态：config/state/ledger/runs
```

在 `~\.config\opencode\opencode.json` 的顶层 `mcp` 中加入以下条目，并把 `YourName` 路径换成本机实际路径。OpenCode 作为宿主时，在该宿主的桥接配置中禁用 `opencode` 适配器，避免循环委派。

```json
"agent-bridge": {
  "type": "local",
  "command": ["node", "C:\\Users\\YourName\\.config\\opencode\\agent-bridge\\plugin\\server\\mcp-server.mjs"],
  "environment": {
    "AGENT_BRIDGE_HOME": "C:\\Users\\YourName\\.config\\opencode\\agent-bridge\\state",
    "COPILOT_CACHE_HOME": "C:\\Users\\YourName\\.copilot-cache"
  },
  "enabled": true
}
```

反向也成立：Codex 侧把 `opencode` 适配器排在第一位，通过
`opencode run --agent executor` 直接复用本机 opencode 的模型、权限与子 agent 策略。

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
├─ install-opencode.ps1                 # opencode 副本安装 + 一致性校验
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
