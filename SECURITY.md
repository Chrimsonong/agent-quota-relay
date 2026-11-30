# Security Policy

## Supported versions

Security fixes are provided for the current `0.4.x` release line. Older versions may receive a best-effort assessment only.

## Reporting a vulnerability

> **Repository status:** this repository is currently private. GitHub private vulnerability reporting is available only for public repositories, so the report form described below is not available while the repository remains private. Until it is public, use an existing private channel with the maintainer and do not post vulnerability details publicly.

When the repository is public, report suspected vulnerabilities privately through GitHub Security Advisories:

1. Open the repository's **Security** tab.
2. Choose **Report a vulnerability**.
3. Include enough detail to reproduce and assess the issue.

Do not open a public issue containing exploit details, credentials, tokens, private repository contents, or personal data. If private vulnerability reporting is unavailable, contact the maintainer through an existing private channel and do not disclose the vulnerability publicly.

Please include, where available:

- affected version or commit;
- Windows version and Node.js version;
- affected component: MCP server, runner, registry, ACP client, CLI adapter, local console, rewards/reminders, or installer;
- the agent/adapter and transport involved;
- minimal reproduction steps;
- expected and observed behavior;
- security impact, including whether files outside the workspace, credentials, or host state may be exposed;
- redacted logs or screenshots.

## Security model

Agent Quota Relay is a local orchestration and verification layer, not a sandbox.

- The controlling agent decides what to delegate; the bridge records evidence and reruns verification, but does not guarantee the correctness of delegated work.
- CLI agents manage their own tool permissions. The bridge cannot turn an arbitrary CLI into an OS sandbox.
- ACP `workspace-v1` validates structured permission requests and workspace paths. It is permission-request policy, not an operating-system sandbox.
- The user-level registry is executable configuration. Adding or changing an Agent or controller command is a local-user action; MCP does not expose registry write operations.
- Credentials must remain in each Agent's own credential store. Do not put API keys, tokens, cookies, passwords, or private keys in the registry, host config, task text, or command arguments.
- Run logs, prompts, verification output and run evidence are stored in the host state directory and may contain sensitive project information. Protect and redact them before sharing.
- Third-party Agents, CLIs, model providers and their authentication flows are outside this project's trust boundary.

## Out of scope

- Vulnerabilities in third-party Agent CLIs, providers, MCP clients, or operating-system components.
- Prompt injection or unsafe behavior caused solely by a user-installed Agent after it has been granted permissions.
- Misconfiguration that deliberately disables documented safeguards.
- Attacks requiring an already-compromised Windows account, administrator access, or modification of the local repository/registry by the same user.
- Account quota, billing, bans, or provider policy decisions.

## Disclosure and response

Reports are handled on a best-effort basis. Please allow time for investigation and a coordinated fix before public disclosure. Confirmed issues may be credited in the release notes unless the reporter prefers to remain anonymous.
