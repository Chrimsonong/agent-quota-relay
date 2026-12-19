# Agent Quota Relay

Agent Quota Relay is a **local multi-agent delegation and verification tool** for Windows. The AI you normally chat with (the **controller**) calls the bridge over MCP and hands a scoped, verifiable task to another installed coding agent. The bridge selects an available agent, reruns the verification commands itself, and keeps evidence and failure context.

It is not a model service, does not display account balances, and does not auto check in or bypass provider limits. For balance checks, use a mature tool such as Pane. The repository is named `agent-quota-relay`; the internal engine, CLI command and MCP name remain `agent-bridge` for compatibility with existing installs. This project is not affiliated with or endorsed by OpenCode, Qoder CN, CodeBuddy, GitHub Copilot, TRAE, WorkBuddy or their vendors.

> **About Antigravity:** its [terms of service](https://antigravity.google/terms) forbid using entitlements or credentials (such as OAuth tokens) provided by Antigravity outside the official runtime, modifying or bypassing that runtime, repurposing the harness as a raw model proxy for an external agent loop, or sharing, pooling or reselling individual entitlements. Violations may suspend your Antigravity access, with an appeal path, and Google states this does not affect the rest of your Google account. Calling it through supported interfaces is explicitly permitted: via ACP, as a subagent from another harness, or through the headless CLI. This project only supports those supported paths; do not move or reuse its credentials outside the official runtime.

[中文 README](README.md)

> This README is written for **complete beginners on Windows** who have never used MCP or ACP. You only need to unzip a folder and run commands in PowerShell. If a term is unfamiliar, start with "Terms in plain English".

## Current release (0.6.0)

Download the [latest stable release](https://github.com/Chrimsonong/agent-quota-relay/releases/latest) or see the [changelog](CHANGELOG.md).

Version 0.6.0 provides a Windows x64 native portable distribution (Rust + Tauri), including `agent-bridge.exe` and `aqr-desktop.exe`. The tray dashboard is frameless and hides when another window gains focus. The native desktop requires the WebView2 Runtime, and the native Relay runs without Node.js or Electron. External execution agents retain their own runtime requirements. The Node.js installation guide below applies to the supported 0.5.3 compatibility edition. See the [native usage and migration guide](native/README.md).

Windows CI verifies Node.js 22/24, the full test suite, the MCP handshake and a tracked-file secret scan. You can also run the full integration locally with `npm test` and `npm run test:mcp`.

- Five built-in execution agents: OpenCode, Qoder CN, CodeBuddy, GitHub Copilot CLI and TRAE CLI.
- OpenCode supports the original CLI path and an optional ACP v1 channel. Custom agents use ACP or CLI.
- A user-level registry adds custom ACP agents, CLI agents and MCP controllers. Definitions are shared; runtime state is isolated per controller.
- The local web console manages agents, controllers, order, models, smoke tests, run evidence, official reward links and daily reminders.
- Write tasks must pass independent verification. If a launched agent fails, automatic fallback stops and the failure context is preserved.
- Windows-only, with no added runtime dependencies.

## Contents

- [Terms in plain English](#terms-in-plain-english)
- [What you need](#what-you-need)
- [Install in 5 minutes](#install-in-5-minutes)
- [Open the console](#open-the-console)
- [Desktop client (optional)](#desktop-client-optional)
- [First console setup](#first-console-setup)
- [Add a custom agent](#add-a-custom-agent)
- [Add a custom controller](#add-a-custom-controller)
- [Delegate from the controller](#delegate-from-the-controller)
- [Read the result](#read-the-result)
- [FAQ](#faq)
- [Security and privacy](#security-and-privacy)
- [Upgrade, backup and uninstall](#upgrade-backup-and-uninstall)
- [Advanced reference](#advanced-reference)
- [Development and verification](#development-and-verification)
- [Directory layout](#directory-layout)
- [Third-party components](THIRD_PARTY_NOTICES.md)

## Terms in plain English

| Term | Plain meaning |
|---|---|
| **Controller** | The AI you normally chat with, such as Codex, Claude Code or OpenCode. It understands the request, splits the work and reviews the result. |
| **Execution agent** | The coding assistant that actually edits code: OpenCode, Qoder CN, CodeBuddy, GitHub Copilot CLI, TRAE CLI, or a custom agent. |
| **MCP** | A standard interface that lets a controller call external tools. The bridge is a local MCP server. |
| **ACP** | A more general agent connection protocol. Agents that support ACP can talk to the bridge directly. |
| **CLI** | Command-line mode. The bridge starts the agent's command-line program and passes the task to it. |
| **State directory** | Where the bridge stores config, run records, logs and evidence. Each controller gets its own directory. Do not share it with the workspace being edited. |
| **Registry** | A local file of custom agent and controller definitions, normally `%USERPROFILE%\.agent-bridge\registry.json`. |

The flow looks like this:

```text
you → controller AI → MCP → Agent Quota Relay → execution agent (ACP or CLI) → edits code
                                             ↓
                                    reruns verification
                                             ↓
                                    saves evidence and result
```

## What you need

1. **Windows 10 or Windows 11.** This project is Windows-only.
2. **WebView2 Runtime for the native desktop, or Node.js 22 or later for the compatibility edition.** The installation guide below covers the compatibility edition.
3. **An MCP-capable controller:** Codex, Claude Code, OpenCode, or another tool that supports local stdio MCP.
4. **At least one installed and signed-in execution agent:** OpenCode, Qoder CN, CodeBuddy, GitHub Copilot CLI, TRAE CLI, or a custom ACP/CLI agent.

Do not put API keys, tokens or cookies into this project. Each execution agent uses its own login state. The bridge only delegates work and verifies the result.

## Install in 5 minutes

### Step 1: Install Node.js 22+

1. Open [nodejs.org](https://nodejs.org/).
2. Download the **LTS** release (22 or 24 both work).
3. Run the installer and accept the defaults.
4. Close old PowerShell windows, open a new one, and run:

```powershell
node -v
```

You should see `v22.x.x` or `v24.x.x`. If you see `v20` or lower, install Node 22+ again.

### Step 2: Download the project

1. Open the [latest stable release](https://github.com/Chrimsonong/agent-quota-relay/releases/latest).
2. Under **Assets**, download **Source code (zip)**.
3. Unzip it to a simple path such as:

```text
C:\AgentQuotaRelay
```

A path with spaces or Chinese characters can work, but a short English path avoids surprises.

### Step 3: Open PowerShell in the project folder

In the unzipped folder, hold `Shift`, right-click, and choose **Open PowerShell window here**. Or open PowerShell and run:

```powershell
cd C:\AgentQuotaRelay
```

Confirm the current directory:

```powershell
Get-Location
```

It should show `C:\AgentQuotaRelay`.

### Step 4: Unblock the scripts (once)

A ZIP downloaded from the internet may be marked as untrusted, and PowerShell may refuse to run its scripts. Run:

```powershell
Unblock-File .\install.ps1, .\install-claude.ps1, .\install-opencode.ps1
```

If PowerShell still blocks scripts, use the bypass only for this one install:

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

`-ExecutionPolicy Bypass` bypasses the machine policy. Use it only on files whose source you have checked.

### Step 5: Install for your controller

Choose **one** controller. Do not install all three.

#### Codex

```powershell
.\install.ps1
```

The script registers the local plugin marketplace, installs the plugin and checks the version.

#### Claude Code

```powershell
.\install-claude.ps1
```

The script copies the Claude-specific plugin and registers a user-scope MCP server. Re-running it refreshes the copy and keeps `%USERPROFILE%\.claude\agent-bridge\state`.

#### OpenCode

```powershell
.\install-opencode.ps1
```

The script copies the plugin and verifies it. On first install it prints an MCP entry to merge into the top-level `mcp` object of `~\.config\opencode\opencode.json`. Merge it into your existing config and open a new session.

#### Other stdio MCP controllers

Use `node` as the command and this path as the argument:

```text
C:\AgentQuotaRelay\plugins\agent-quota-relay\server\mcp-server.mjs
```

Environment variables:

```text
AGENT_BRIDGE_HOST=<controller id>
AGENT_BRIDGE_HOME=<absolute state directory for this controller>
```

Each controller gets its own state directory, for example `C:\AgentQuotaRelayState\my-editor`.

### Step 6: Verify the install

1. Open a **new chat** in the controller. Old chats may not see the new MCP tools.
2. Ask the controller to call `bridge_agents`.
3. Then call `bridge_status` with `live=false`.
4. In Claude Code, run `/mcp` and check that `agent-bridge` is connected.
5. In OpenCode, confirm the `mcp` entry was merged and restart the session.

If the controller can read the agent list and status, the install is working. Next, open the console.

## Open the console

The console is a local web page for managing agents, controllers, order, models and run records. It listens only on `127.0.0.1`; it is not exposed to your LAN or the internet.

### Start it

In the project folder, double-click:

```text
open-console.cmd
```

A black terminal window opens and your default browser opens automatically. **Do not close the terminal**; closing it stops the console. Press `Ctrl+C` in the terminal when you are done.

If the browser does not open, copy the URL printed in the terminal:

```text
http://127.0.0.1:4319/#token=some-random-characters
```

The part after `#token=` is a one-time access token. **Do not share this URL in chats, screenshots or public logs.**

### If the page does not open

| Symptom | What to do |
|---|---|
| `Node.js 22 or later is required` | Install Node 22+ and reopen the terminal. |
| `401` or “use the link provided by the launcher” | Do not open `http://127.0.0.1:4319` directly. Use the full link with `#token=` printed in the terminal. |
| Port already in use | Start with a fixed port: `node .\plugins\agent-quota-relay\bin\agent-bridge.mjs console --no-open --port 4318`, then open the printed link. |
| Blank page or endless spinner | Check the terminal for errors. Press `Ctrl+C` and double-click `open-console.cmd` again. |

### Overview

![Console overview, using demo data](assets/screenshots/console-overview.png)

From top to bottom:

1. **Host**: which controller is being managed. Codex shows as `Codex`; custom controllers appear in the dropdown.
2. **State directory**: where this controller's config, run records and logs live.
3. **Agent and controller registry**: add, edit or remove custom execution agents and controllers.
4. **Call configuration**: write-task and read-only task priority and models.
5. **Recommendations / low-quota stages**: hints based on recent runs; nothing changes automatically.
6. **Assistant status**: whether each agent is installed, whether login is unknown, and a **Smoke test** button.
7. **Official reward links and daily reminder**: opens official clients only; no automatic check-in.
8. **Recent runs**: delegation records and verification summaries.

> The screenshots use a temporary demo state directory, not your real data.

## Desktop client (optional)

### Native portable edition (0.6.0)

Download `AgentQuotaRelay-0.6.0-windows-x64.zip` from the [GitHub release](https://github.com/Chrimsonong/agent-quota-relay/releases/latest). Extract it to a permanent directory, check the included `SHA256SUMS.txt` and run `aqr-desktop.exe`. Existing MCP controllers can migrate to `agent-bridge.exe` using the [native migration guide](native/README.md#已安装宿主迁移), retaining their state directories and history.

- Click the tray icon to toggle the dashboard. Focusing another window automatically hides it.
- The dashboard has no Windows title bar or outer system border. Drag its header to move it.
- Right-click the tray icon to open the panel or console, refresh hosts, reset the panel position, start at login or quit.
- The console opens in a separate application window. Double-click `open-console.cmd` to open it directly.

### Electron compatibility edition (0.5.3)

Besides the web console, the repository ships a tray client: click the tray icon to open a compact panel, click outside it to hide it again, and keep no browser window around.

It shares the same local service and configuration as the web console, and both can run at the same time.

#### Run it

The requirements match the plugin: Node.js 22 or newer.

```powershell
cd desktop
npm ci
npm start
```

The panel opens on first start, and the tray icon appears in the notification area.

#### Build an installer

```powershell
cd desktop
npm run dist
```

The installer is written to `desktop\release\AgentQuotaRelay-Setup-0.5.3.exe`. It installs per user and needs no administrator rights.

#### Use it

- Click the tray icon to show or hide the panel.
- Drag the header to move the panel; the position is remembered on next open and falls back to the tray when it is no longer on screen.
- Click outside the panel to hide it.
- Press `Esc` to close run details first, then the panel.
- Right-click the tray icon for: open panel, open web console, reset panel position, start at login, quit.
- Closing the panel does not quit the app; only **Quit** in the tray menu does.

Use the panel to view agent status, run smoke tests, inspect or stop runs, and handle daily rewards. Change order or models in the web console.

#### Notes

- The desktop client starts its own local service instance; the web console keeps working the old way, and neither affects the other.
- The access token stays in the main process and never reaches the page.
- The installer is unsigned, so SmartScreen may warn on first run.

## First console setup

For the first run, do only these four steps. Do not change everything at once.

### Step 1: Confirm the host

Look at the **Host** dropdown in the top-right:

- Installed through Codex: choose `Codex`.
- Installed through Claude Code: choose `Claude Code`.
- Installed through OpenCode: choose `OpenCode`.
- A custom controller: choose its name.

If your controller is not listed, see “Add a custom controller”.

### Step 2: Check assistant status

Scroll to **Assistant status**. Each execution agent shows:

- **Installed**: the bridge can find its command.
- **Not installed**: install the agent CLI first.
- **Login unknown**: the bridge has no login evidence. This does not necessarily mean you are signed out. Sign in with the agent's official flow and reopen the console.
- **Smoke test**: sends one real model request and may consume quota. Do this for one agent first.

The console does not install agents and does not store their passwords.

### Step 3: Set the order

In **Call configuration** there are two tabs:

- **Write tasks**: tasks where the agent may edit code.
- **Read-only tasks**: tasks where the agent may only read, analyze and advise.

Each tab shows a list of agents. **The order is the try order**: the top agent is tried first; if it is unavailable or fails before launch, the next one can be used.

![Console call configuration page, using demo data](assets/screenshots/console-config.png)

Use the `↑` / `↓` buttons on the right. For example, to try CodeBuddy first for write tasks:

```text
1. CodeBuddy CLI
2. Qoder CN CLI
3. TRAE CLI
4. ...
```

Click **Save changes** in the top-right and wait for the saved state.

### Step 4: Set models (optional)

Each agent has a model text box:

```text
opencodego/glm-5.3#high
```

Rules:

- **One model per line.**
- Leave it empty to let the agent decide its default model.
- Changes affect the **next** delegation, not a run already in progress.
- The model must be available to your account. Saving does not validate availability; the run will fail if it is wrong.

Click **Save changes** again.

### Optional: low-quota stages

Off by default. Turn it on only when at least two execution agents are low on quota and the task can be split into independently verifiable stages. It lets the controller plan stages; it does not check balances for you.

## Add a custom agent

If your agent is not one of the five built-ins, or you want to connect your own ACP/CLI agent, click **Add agent**.

![Add agent dialog, upper half](assets/screenshots/console-registry-dialog.png)

### Field guide

| Field | What to enter |
|---|---|
| **ID** | Lowercase letters, digits, dots, underscores or hyphens, for example `my-agent`. It cannot be changed later. Do not use reserved words such as `constructor`. |
| **Display name** | A human-readable name, for example `My ACP Agent`. |
| **Transport** | Prefer **ACP v1**; choose **CLI** if the agent does not support ACP. |
| **Permission policy** | ACP uses `workspace-v1`; CLI uses `agent-managed`. |
| **Host ID (optional)** | If this agent is also a controller, enter that controller's ID so the bridge never delegates to itself. |
| **command** | A JSON array, for example `["node", "C:/Tools/my-agent.mjs", "acp"]`. Never put API keys, tokens or passwords here. |
| **Smoke model** | Model used by the smoke test, one per line. |
| **Write model** | Model used for code changes, one per line. |
| **Read-only model** | Model used for read-only analysis, one per line. |
| **Supports read / supports write** | Check what the agent can actually do. |

`command` must be valid JSON. Use forward slashes on Windows:

```json
["node", "C:/Tools/my-agent.mjs", "acp"]
```

Or escape backslashes:

```json
["C:\\Tools\\my-agent.exe"]
```

### ACP settings

![Add agent dialog, lower half](assets/screenshots/console-registry-dialog-bottom.png)

- **model option**: normally `model`.
- **effort option**: only if the agent separates model and effort.
- **mode option / mode value**: only if the agent needs an explicit mode, such as `build`.

If you do not know, keep the defaults. After saving, run the agent's **Smoke test** before delegating real work.

### CLI settings

- **argv template**: extra command-line arguments. Available placeholders:
  - `{{model}}`
  - `{{prompt}}`
  - `{{cwd}}`
  - `{{mode}}`
  - `{{usageFile}}`
- **Prompt delivery**:
  - **Prompt through stdin**: do not include `{{prompt}}` in the argv template.
  - **Prompt through argv**: the argv template must include `{{prompt}}`.
- **Output profile**: fixed to `bridge-result-v1`. Your CLI should print:

```json
{
  "type": "result",
  "ok": true,
  "text": "final report",
  "sessionId": "optional",
  "usage": {},
  "cost": {},
  "error": null,
  "meta": {}
}
```

Click **Save definition**. The new agent appears in the execution agent list, call configuration and assistant status.

## Add a custom controller

If your controller is not Codex, Claude Code or OpenCode, register it in the console first.

![Add controller dialog](assets/screenshots/console-controller-dialog.png)

| Field | What to enter |
|---|---|
| **ID** | Lowercase ID such as `my-editor`. It cannot be changed later. |
| **Display name** | For example `My Editor`. |
| **State directory** | **Must be an absolute path**, for example `C:\AgentQuotaRelayState\my-editor`. Do not share it with the workspace you edit. |

Click **Save definition**. The controller appears in the host dropdown.

Important: the console only registers it. **It does not write the MCP config into that controller.** Add a local stdio MCP server in the controller:

```text
Command: node
Argument: C:\AgentQuotaRelay\plugins\agent-quota-relay\server\mcp-server.mjs
Environment:
  AGENT_BRIDGE_HOST=my-editor
  AGENT_BRIDGE_HOME=C:\AgentQuotaRelayState\my-editor
```

Then open a new controller session and call `bridge_agents` and `bridge_status`.

## Delegate from the controller

You do not need to memorize commands. Talk to the controller normally:

- “Check which execution agents are installed and whether they are signed in.”
- “Use CodeBuddy to fix this bug, only change this directory, and verify with `npm test`.”
- “Prefer my existing free quota for this fix and run the project tests.”
- “Show me the evidence from the last delegation.”

The controller normally follows this sequence:

1. `bridge_agents`: list agents, transports, capabilities and models.
2. `bridge_status`: check install, login, cooldown and recent quota errors.
3. `bridge_run`: delegate. Write tasks must include `verify`.
4. `bridge_wait`: wait for the task and see its phase, latest output time and phase deadline.
5. `bridge_report`: read attempts, changed files, verification output, errors and logs.
6. `bridge_cancel`: request a stop by run ID. The run detail view and `agent-bridge cancel <run-id>` offer the same control.

A write task succeeds only when:

1. the agent process exits 0 with no structured error;
2. the bridge reruns every `verify` command and each exits 0;
3. no suspicious upstream push is detected.

The agent saying “done” is not enough.

### Reading files outside the workspace

When a task must read files outside `cwd`, pass
`read_roots: ["D:\\chrome\\architecture.md"]` to `bridge_run`, or repeat
`--read-root <path>` on the CLI. Paths must exist and be absolute, with at most
16 entries; drive roots, the user home root, UNC paths, relative paths and
wildcards are rejected. Qoder, CodeBuddy and Copilot receive `--add-dir`. TRAE
documents that flag as writable, so it is skipped with
`read_roots_unsupported` whenever read roots are requested. ACP grants reads via
its permission decider; edits and terminal work stay workspace-only, and read
roots never grant write access. CLI adapters accept `read_roots` only for read
runs: in write mode `--add-dir` would become writable, so those adapters are
skipped with `read_roots_unsupported`.

Permission denials no longer count as success: any denial fails a read run
(`error.kind=permission_denied`), while a write run fails only when the denial
hits the workspace or a declared read root. `NEEDS_ACCESS: <absolute path>` in
the agent reply is recorded and fails the run with `needs_access`. Reports now
start with an Access section listing read roots, denied paths and missing paths.
Runs that previously reported false success now fail; this is an intentional
behavior change in 0.5.2.

## Read the result

Open **Recent runs** at the bottom of the console and click a record. Check:

- **Status**: `succeeded`, `failed`, `interrupted`, `running`.
- **changedDuringRun**: files that became dirty during this run; closest to “what changed this time”.
- **verify**: actual output and exit code for each verification command.
- **error**: failure type and hint.
- **logs**: execution agent output.

If it failed, do not immediately ask another agent to redo everything. Read `bridge_report` and inspect the existing changes first.

For a small Qoder CN write task with a clear scope, pass `timeout_sec: 300` for that run and list focused commands in `verify`. Qoder reports after these checks, Relay reruns them independently, and the controller runs broader CI after reviewing the changes. When preflight identifies the validated Qoder CN version `1.1.98`, run details also show the latest read, edit or check activity.

The detail view labels reports from failed attempts as pending review. `bridge_report` shows the original run status, report and verification results.

After requesting a stop, confirm the outcome in `bridge_wait` or the run detail view. Inspect any changes before continuing. When process-tree exit remains unconfirmed, updated hosts refuse writes in the same workspace. Verify that the processes have exited and review the workspace before removing the marker reported as `stop.recoveryFile`. If the worker exits unexpectedly, the next write's `workspace_recovery` error also gives the marker path.

## FAQ

### `node` is not recognized

Node.js is missing or PowerShell was not restarted. Install Node 22+, close all PowerShell windows and open a new one.

### `Node.js 22 or later is required`

You are still on Node 20 or lower. Node 20 is end-of-life. Upgrade to Node 22 or 24.

### PowerShell refuses to run scripts

Run:

```powershell
Unblock-File .\install.ps1, .\install-claude.ps1, .\install-opencode.ps1
```

If that is not enough, use the bypass only for the checked installer:

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

### Console shows 401 or launch-required

Do not open `http://127.0.0.1:4319` directly. Use the full URL with `#token=` printed in the terminal. Do not share that URL.

### My controller is not in the host list

- Confirm the installer ran.
- Restart the controller's new session.
- Claude Code: run `/mcp` and check `agent-bridge`.
- OpenCode: check the `mcp` entry in `opencode.json`.
- Custom controller: add it in the console, then write the MCP config into that controller.

### An agent shows “Not installed”

The bridge cannot find its command. Install the agent CLI, sign in, and reopen the console.

### An agent shows “Login unknown”

The bridge has no login evidence. It does not necessarily mean you are signed out. Sign in with the agent's own command and run the smoke test.

### Write tasks keep failing

Check `bridge_report`:

- Does `verify` actually fail when it should? Do not use `Get-Content`; it almost always exits 0.
- Is the verification command in a script file? Complex quoting is easier in `.mjs` or `.ps1`.
- Did the agent really change a file? Check `changedDuringRun`.
- Was it blocked by quota, login or timeout? Check `error.kind`.

### `AGENT_BRIDGE_HOME must be separate`

The state directory overlaps the task workspace. Give the bridge its own directory, such as `C:\AgentQuotaRelayState\codex`, outside the repository being edited.

### `command` is rejected when adding an agent

`command` must be a JSON array, not a plain string. Use double quotes and forward slashes:

```json
["node", "C:/Tools/my-agent.mjs", "acp"]
```

### The console port is in use

Use another port:

```powershell
node .\plugins\agent-quota-relay\bin\agent-bridge.mjs console --no-open --port 4318
```

Then open the printed link with `#token=`.

## Security and privacy

- The bridge is a **delegation and verification layer, not an OS sandbox**. Execution agents control their own tool permissions.
- ACP `workspace-v1` validates structured permission requests and workspace paths. It is not an OS sandbox.
- The registry is executable local configuration and can only be changed by the current Windows user. MCP does not expose registry write operations.
- Do not put API keys, tokens, cookies, passwords or private keys in the registry, controller config, task text or command arguments.
- The bridge itself has no telemetry or account reporting. The local console listens on `127.0.0.1` and uses a random access token and CSP.
- Task text, prompts and output go to the selected agent and its provider under that provider's privacy terms.
- Run records, logs, `ledger.jsonl` and backups are stored locally and may contain source code or sensitive context. Redact them before sharing.
- Official reward reminders only open official clients; they do not read cookies, tokens or device fingerprints, and do not auto check in.

## Upgrade, backup and uninstall

### Upgrade

Re-run the same installer:

```powershell
.\install.ps1          # Codex
.\install-claude.ps1   # Claude Code
.\install-opencode.ps1 # OpenCode
```

The script refreshes the plugin copy and keeps the state directory. Back up first, then call `bridge_agents` and `bridge_status` after upgrading.

### Backup

```powershell
.\backup-codex-state.ps1
```

This copies the Codex state directory to `backups\codex-state-<timestamp>\` and writes `manifest.json` with per-file SHA256 hashes.

### Uninstall and clean up

Back up any `runs/`, `logs/`, `ledger.jsonl` and `state.json` you want to keep. The deletions below are permanent.

**Codex:**

```powershell
codex mcp remove agent-bridge
codex plugin remove agent-quota-relay@agent-quota-relay-local
codex plugin marketplace remove agent-quota-relay-local
Remove-Item -LiteralPath "$env:USERPROFILE\.codex\agent-bridge" -Recurse -Force
```

**Claude Code:**

```powershell
claude mcp remove agent-bridge
Remove-Item -LiteralPath "$env:USERPROFILE\.claude\agent-bridge" -Recurse -Force
```

**OpenCode:**

Remove the `agent-bridge` entry from the `mcp` object in `~\.config\opencode\opencode.json`, then delete:

```powershell
Remove-Item -LiteralPath "$env:USERPROFILE\.config\opencode\agent-bridge" -Recurse -Force
```

Shared reward confirmations live in `%LOCALAPPDATA%\AgentBridge\rewards.json` and can be deleted separately.

## Advanced reference

### Supported execution agents

| Adapter | Execution agent | Notes |
|---|---|---|
| `opencode` | OpenCode CLI / ACP | Reuses local models and the `executor` profile for write tasks |
| `qoder` | Qoder CN CLI | Uses the local Qoder CN login |
| `codebuddy` | CodeBuddy CLI | Uses the local account; per-task models supported |
| `copilot` | GitHub Copilot CLI | Reuses the local login and plan |
| `trae` | TRAE CLI | Uses the local TRAE login |
| Custom ID | ACP agent / CLI agent | User-level registry with declared models, capabilities and permission boundary |

The source default order is `opencode, qoder, codebuddy, copilot, trae`. The console or config order wins.

### OpenCode ACP (optional)

The default is still the `opencode run --agent executor` CLI path. ACP is enabled only when the current controller's `config.json` sets `adapters.opencode.transport` to `"acp"`. `"cli"`, a missing field or any other value falls back to CLI.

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

ACP uses v1 newline-delimited JSON-RPC over stdio. Prompts go through `session/prompt`, never command-line arguments. Each delegation creates a separate session, does not register MCP, and configures `model`, `effort` and `executor` from the `configOptions` OpenCode actually exposes.

If ACP protocol or permission problems appear, switch the transport back to `"cli"`, reopen the controller session, and do not automatically retry an ACP task that already started and failed.

### Custom agent JSON

#### ACP agent

```jsonc
{
  "id": "my-acp-agent",
  "label": "My ACP Agent",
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

`effortOptionId` and `mode` are optional. A generic ACP agent only needs standard `session/new`, `session/set_config_option`, `session/prompt`, `session/update` and permission requests.

#### CLI agent

CLI output is not standardized. New CLIs must emit `bridge-result-v1`; the five built-in CLIs keep their own parsers:

```jsonc
{
  "id": "my-cli-agent",
  "label": "My CLI Agent",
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

Placeholders: `{{model}}`, `{{prompt}}`, `{{cwd}}`, `{{mode}}`, `{{usageFile}}`. With `stdin: "prompt"`, the prompt goes through stdin and `cli.args` must not contain `{{prompt}}`. With `stdin: null`, `cli.args` must contain `{{prompt}}`.

### Local management commands

```powershell
node .\plugins\agent-quota-relay\bin\agent-bridge.mjs agents list
node .\plugins\agent-quota-relay\bin\agent-bridge.mjs agents add --file .\my-agent.json
node .\plugins\agent-quota-relay\bin\agent-bridge.mjs agents test my-acp-agent
node .\plugins\agent-quota-relay\bin\agent-bridge.mjs agents remove my-acp-agent

node .\plugins\agent-quota-relay\bin\agent-bridge.mjs controllers add --id my-editor --label "My Controller" --bridge-home "C:\AgentQuotaRelayState\my-editor"
node .\plugins\agent-quota-relay\bin\agent-bridge.mjs controllers list
node .\plugins\agent-quota-relay\bin\agent-bridge.mjs controllers remove my-editor

node .\plugins\agent-quota-relay\bin\agent-bridge.mjs registry status
node .\plugins\agent-quota-relay\bin\agent-bridge.mjs registry off
node .\plugins\agent-quota-relay\bin\agent-bridge.mjs registry on
```

`agents test` is a static probe and sends no model request. Real smoke tests use `smoke --adapter <id>` or the console button.

### Configuration

Config lives in `config.json` in the current controller's state directory and is created on first run. The Codex default is `%USERPROFILE%\.codex\agent-bridge\config.json`.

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

Controllers can also use `bridge_config` actions `get`, `set_order` and `set_models`.

### State directories

| Host | State directory | Plugin copy |
|---|---|---|
| Codex | `%USERPROFILE%\.codex\agent-bridge` | Codex plugin cache |
| OpenCode | `%USERPROFILE%\.config\opencode\agent-bridge\state` | `%USERPROFILE%\.config\opencode\agent-bridge\plugin` |
| Claude Code | `%USERPROFILE%\.claude\agent-bridge\state` | `%USERPROFILE%\.claude\agent-bridge\plugin` |

Each state directory stores `state.json`, `ledger.jsonl`, `runs/` and `logs/`. Reward reminders and manual confirmations are stored per Windows user in `%LOCALAPPDATA%\AgentBridge\rewards.json`.

`run.json` is the full evidence for one delegation: `attempts[]`, `verify[]`, `evidence.before/after/summary`, `result`, `error`.

`evidence.summary` fields:

| Field | Meaning |
|---|---|
| `changedFiles` | Files still dirty at the end, including changes that existed before the run |
| `changedDuringRun` | Files that were clean or absent before and became dirty during the run |
| `contentChanged` | Whether the `git diff HEAD` hash changed |

Non-git directories have no diff hash; `contentChanged` falls back to size/mtime.

### Low-quota staged mode

When multiple CLIs are low on quota and the task can be split into independently verifiable stages:

1. The controller lists each stage's deliverable, verification command, preferred CLI and fallback CLI.
2. Delegate one stage at a time. `bridge_run` receives `stage: { id, baseline, handoff? }`, `task`, repository root `cwd`, `verify`, and either `adapter` (lock one CLI) or `order` (allow skipping unavailable CLIs). `id` is the stage name; `baseline` is the full commit ID from `git rev-parse HEAD`. The tree must be at that commit and clean before delegation.
3. The bridge reruns verification; the controller reviews the actual changes and commits the accepted result. The next stage uses the new commit as baseline.
4. If a CLI reports quota exhaustion after launch, the bridge preserves the failure context and reports the stage baseline. The controller inspects it, prepares a clean tree from the same commit, and retries with the fallback CLI.

### Handoff contract

Pass artifacts by manifest and path, not by embedding the whole body. This follows the filtering principle used by DeepSeek Harness (MIT): child reasoning, tool logs, stderr and diffs do not enter the parent session; only the selected answer and terminal state do.

```powershell
# Sender: build a manifest for an artifact directory
node tools\handoff-manifest.mjs build --root <directory> --out <file> --label "Task artifacts"

# Receiver: verify before use
node tools\handoff-manifest.mjs verify --file <file>
```

- Files above `--max-hash-bytes` (default 50 MB) are listed but not hashed and counted in `unhashed`.
- `verify` exits 0 for a match, 1 for drift, 2 for invalid arguments.

### Child environment scrubbing

Every delegated CLI starts through `runProcess()` in `src/util.mjs`, which calls `cleanChildEnv()`:

- Removes credential-shaped variables: `*_API_KEY`, `*_TOKEN`, `*_SECRET`, `*_PASSWORD`, `*_CREDENTIAL`, `*_PRIVATE_KEY`, and key-suffixed `AWS_*` / `GOOGLE_APPLICATION_*` items.
- Keeps `PATH`, `APPDATA`, `AGENT_BRIDGE_HOME` and other runtime essentials.
- Explicitly passed `env` always wins, but should only contain non-credential runtime settings.

### Known limitations

- Normal status checks report install, login, cooldown and recent quota errors, not balances. `status --live` sends a small model request and may consume quota.
- Copilot monthly quota errors have no reset time. The bridge reads recent quota errors from `~/.copilot/session-state/*/events.jsonl`; records older than 24 hours degrade to unknown.
- `verify` commands run through `cmd.exe /d /s /c`. Complex quoting is better moved into a script file.
- Crash recovery marks the unfinished run as `interrupted`; it does not rerun automatically.
- A timed-out attempt is a failure even if the CLI already printed a result. The process tree is killed.
- Some CLIs (especially TRAE) add extra checks. A narrow task such as “run only this verification command and stop” finishes much faster; the default timeout is 900 seconds.
- **Installed copies are snapshots**: after editing plugin source, reinstall or Codex keeps loading the old copy.
- Windows-only: paths, `.cmd` handling and `taskkill` are Windows-specific. Node.js 22+ is required.

## Development and verification

Requires Node.js 22+ and Windows. Run from `plugins/agent-quota-relay`:

```powershell
npm test
npm run test:mcp
```

`npm test` is the full suite used by CI; `npm run test:ci` is a faster curated subset. Before submitting a change, run the full suite and the MCP handshake, and make sure no credentials, personal paths or real task logs are included.

See [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md) and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).

## Directory layout

```text
agent-quota-relay/
├─ .agents/plugins/marketplace.json     # Local marketplace
├─ .github/                             # CI, CodeQL, Dependabot, issue/PR templates
├─ assets/screenshots/                  # README screenshots
├─ install.ps1                          # Codex install/reinstall
├─ install-claude.ps1                   # Claude Code install and MCP registration
├─ install-opencode.ps1                 # OpenCode copy install and consistency check
├─ open-console.cmd                     # Windows local console launcher
├─ backup-codex-state.ps1               # Codex state backup and hash manifest
├─ tools/handoff-manifest.mjs           # Handoff manifest build/verify
├─ plugins/agent-quota-relay/
│  ├─ .codex-plugin/plugin.json         # Plugin manifest
│  ├─ .mcp.json                         # MCP stdio declaration
│  ├─ bin/agent-bridge.mjs              # Manual CLI
│  ├─ server/mcp-server.mjs             # MCP server
│  ├─ server/local-console.mjs          # Local console server
│  ├─ server/console/                   # Console page and UI
│  ├─ skills/delegate/                  # Codex skill and CLI playbook
│  └─ src/                              # Adapters, probing, runner, state, rewards
├─ README.md
├─ README.en.md
├─ CHANGELOG.md
├─ CONTRIBUTING.md
├─ CODE_OF_CONDUCT.md
├─ THIRD_PARTY_NOTICES.md
└─ SECURITY.md
```
