# Agent Quota Relay

Agent Quota Relay is a local Windows orchestration and verification layer for
coding agents. A controller AI calls the bridge over MCP, the bridge delegates a
scoped task to an installed agent over **ACP** or **CLI**, then independently
reruns the verification commands and records evidence, usage and failures.

This is an English summary. The full documentation is in [README.md](README.md). Current release: `0.5.0`.

## Requirements

- Windows 10 or Windows 11
- Node.js 22 or later
- An MCP-capable controller, such as Codex, Claude Code, OpenCode, Qoder CN,
  CodeBuddy or another stdio MCP host
- At least one installed and authenticated execution agent

## Install

Download or clone the repository, open PowerShell in the repository root, then
run the installer for your controller:

```powershell
.\install.ps1                 # Codex
.\install-claude.ps1          # Claude Code
.\install-opencode.ps1        # OpenCode
```

If PowerShell blocks internet-downloaded scripts:

```powershell
Unblock-File .\install.ps1, .\install-claude.ps1, .\install-opencode.ps1
```

For other stdio MCP hosts, start:

```text
node <repo>\plugins\agent-quota-relay\server\mcp-server.mjs
```

Set `AGENT_BRIDGE_HOST` to the host identifier and `AGENT_BRIDGE_HOME` to a
dedicated state directory. Do not put credentials in the registry, config,
task text or command arguments.

## MCP tools

- `bridge_agents` — read registered agents, transports, capabilities, permissions and models
- `bridge_status` — check installation, authentication, cooldown and recent quota failures
- `bridge_config` — read or update order and model preferences
- `bridge_run` / `bridge_wait` — delegate a scoped task and wait for completion
- `bridge_report` — read attempts, verification output, changed files, cost and logs

Write tasks require explicit verification commands. The bridge reruns them; a
delegated agent's own "done" message is not treated as success.

## Security model

- The bridge is an orchestration layer, not an operating-system sandbox.
- CLI agents manage their own tool permissions.
- ACP `workspace-v1` validates structured permission requests and workspace
  paths. It is permission policy, not an OS sandbox.
- The user-level registry is executable local configuration. MCP does not expose
  registry write operations.
- Credentials must stay in each agent's own credential store. Do not put API
  keys, tokens, cookies, passwords or private keys in the registry, host config,
  task text or command arguments.
- Run logs and evidence are stored locally and may contain sensitive project
  information. Redact them before sharing.

## Privacy

The bridge itself has no telemetry or analytics. The local console binds to
`127.0.0.1` and uses a random access token; do not share its launch URL. Task
text, prompts and outputs are sent to the selected ACP/CLI agent and its
provider under that provider's own terms. Local runs, logs, ledgers and backups
are not uploaded to the project maintainer.

## Limitations

- Windows only.
- The bridge does not display account balances, auto check in, or bypass
  provider limits.
- ACP workspace permissions are not an OS sandbox.
- Some agents may require additional authentication or permission setup.
- See [SECURITY.md](SECURITY.md) and [README.md](README.md) for the full model.

## Development

From `plugins/agent-quota-relay`:

```powershell
npm test
npm run test:mcp
```

`npm test` is the full suite used by CI. `npm run test:ci` is a faster curated
subset. See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

MIT. See [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
