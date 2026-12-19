# Agent Quota Relay · Rust / Tauri

原生版本由两个 Cargo 工程组成。core 提供 CLI、stdio MCP 与工作进程。Tauri 桌面进程提供面板、托盘和配置控制台。控制台 HTML/CSS/JavaScript 在编译时从现有界面生成，窗口内通过 Tauri IPC 调用 Rust。运行 Relay 本身无需 Electron、Node.js 或 HTTP 服务。外部代理如使用 Node.js，仍由该代理维护自己的运行环境。

Windows x64 用户可在 [v0.6.0 Release](https://github.com/Chrimsonong/agent-quota-relay/releases/tag/v0.6.0) 下载 `AgentQuotaRelay-0.6.0-windows-x64.zip`。解压后核对包内 `SHA256SUMS.txt`，通过 `aqr-desktop.exe` 打开托盘仪表盘，或用 `open-console.cmd` 打开独立控制台。桌面端需要 WebView2 Runtime。

## 构建和测试

Windows x64 环境需要 Rust、Cargo、与目标 ABI 匹配的链接器，以及 WebView2 Runtime。具备这些环境后，从仓库根目录运行 PowerShell 7：

```powershell
pwsh -File native/build-native.ps1 -Profile release
cargo test --manifest-path native/core/Cargo.toml --locked
```

构建脚本读取 Cargo metadata 确定两个实际产物目录，并在 native/target 下创建独立的便携发行目录。如果使用自定义工具链，可以传入绝对 Cargo 路径以及 RUSTC、RUSTFLAGS、CARGO_HOME 和 CARGO_TARGET_DIR 等环境变量。已有缓存可通过 `-Offline` 构建。

原生进程验收通过 Node 编写的测试驱动执行，Node 仅用于测试。

```powershell
node native/tests/mcp.mjs <agent-bridge.exe>
node native/tests/cli.mjs <agent-bridge.exe>
node native/tests/safety.mjs <agent-bridge.exe>
node native/tests/auto-fallback.mjs <agent-bridge.exe>
node native/tests/console.mjs <agent-bridge.exe>
node native/tests/worker.mjs <agent-bridge.exe>
node native/tests/recovery.mjs <agent-bridge.exe>
pwsh -File native/tests/migration.ps1 -CoreExe <agent-bridge.exe> -DesktopExe <aqr-desktop.exe>
```

启用 `ui-smoke` 功能的调试构建用于 WebView2 DOM 与 IPC 自检，不能作为正常发行程序。

## 运行

- `agent-bridge.exe status --json` 读取安装状态、已缓存的登录及额度观察。
- `agent-bridge.exe status --refresh --adapter <id> --json` 执行指定代理的静态检查。
- `agent-bridge.exe mcp` 提供 stdio MCP 的七个原有工具。
- `agent-bridge.exe console [--no-open] [--port <port>]` 启动回环 IPv4 的本机浏览器控制台；每次启动生成新的会话令牌，默认打开浏览器并自动选择空闲端口。
- `aqr-desktop.exe` 打开面板和托盘。托盘主面板以无边框浮窗呈现，点击其他窗口后自动收起，也可以通过品牌栏拖动。`--console` 直接进入 Tauri 配置控制台；主面板与控制台的运行详情均由 Tauri 客户端展示自动接力次数（旧版网页/Electron 文件不改）。
- `open-console.cmd` 可从发行目录双击启动控制台。

## 只读任务自动接力

只读任务可显式开启受控自动接力（默认关闭，写任务与分阶段任务不受影响）：

- 配置：`policy.autoFallback`（默认 `false`）、`policy.maxAutoFallbacks`（0–3，默认 1）。
- MCP：`bridge_run` 支持 `auto_fallback`、`max_auto_fallbacks`；CLI：`--auto-fallback`、`--no-auto-fallback`、`--max-auto-fallbacks`。`--no-auto-fallback` 优先于请求文件中的 `autoFallback`。
- 适配器能力：`capabilities.readIsolation` 可为 `none`、`prompt`、`permission`、`sandbox`；只有 `permission` 或 `sandbox` 允许自动接力。内置默认值为 OpenCode `none`、Qoder/CodeBuddy/Copilot `prompt`、TRAE `sandbox`；ACP `workspace-v1` 自定义代理默认 `permission`，CLI 自定义代理默认 `none`。
- 转给下一个候选适配器前必须同时满足：只读且显式开启、错误类别为 `timeout`/`task`/`quota`/`transient`、适配器声明强制只读隔离、进程树退出已确认、输出未截断、工作区证据完整且无变化、无权限拒绝、`NEEDS_ACCESS` 显式路径请求或额外路径请求、自动接力预算未用完、还有后续候选。同一适配器的其他模型不会重试。失败结果附带的权限拒绝元数据同样会阻止接力。
- 只有真正选中并启动下一个可运行适配器时，才记录交接事件、递增已用次数并使用实际适配器 ID；被停用/预检失败而跳过的适配器或达到尝试上限时不会产生虚假交接。
- 每次交接记录在 `run.json` 的 `autoFallback.events`、MCP 报告的 `auto_fallback` 以及 Tauri 客户端运行详情中。Tauri 控制台再次编辑代理定义时会保留原有 `readIsolation`，后端更新也会在省略该字段时沿用旧值。

## 已安装宿主迁移

确保原宿主停止派发和写入后，在发行目录运行 `install-native.ps1`，显式传入 HostId、StateDirectory、ConfigPath。脚本核对旧登记对应的宿主与状态目录，备份配置，使用原生二进制验证 MCP 握手，然后替换登记的命令和参数。状态目录、历史账本及原有配置环境保留。

迁移返回原配置的备份路径。回退时调用 `install-native.ps1 -Backup <backup> -RestoreConfig <config>`。回退前同样停止派发并备份当前配置，以免覆盖迁移后的有效设置。

详见 [迁移设计](DESIGN.md)。
