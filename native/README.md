# Agent Quota Relay · Rust / Tauri

原生版本由两个 Cargo 工程组成。core 提供 CLI、stdio MCP 与工作进程。Tauri 桌面进程提供面板、托盘和配置控制台。控制台 HTML/CSS/JavaScript 在编译时从现有界面生成，窗口内通过 Tauri IPC 调用 Rust。运行 Relay 本身无需 Electron、Node.js 或 HTTP 服务。外部代理如使用 Node.js，仍由该代理维护自己的运行环境。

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
- `aqr-desktop.exe` 打开面板和托盘，`--console` 直接进入配置控制台。
- `open-console.cmd` 可从发行目录双击启动控制台。

## 已安装宿主迁移

确保原宿主停止派发和写入后，在发行目录运行 `install-native.ps1`，显式传入 HostId、StateDirectory、ConfigPath。脚本核对旧登记对应的宿主与状态目录，备份配置，使用原生二进制验证 MCP 握手，然后替换登记的命令和参数。状态目录、历史账本及原有配置环境保留。

迁移返回原配置的备份路径。回退时调用 `install-native.ps1 -Backup <backup> -RestoreConfig <config>`。回退前同样停止派发并备份当前配置，以免覆盖迁移后的有效设置。

详见 [迁移设计](DESIGN.md)。
