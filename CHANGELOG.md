# Changelog

## Unreleased

- Added a manual `workflow_dispatch` trigger to the CodeQL workflow.

## 0.5.1

- Added a full English README with the same beginner-oriented console walkthrough and screenshots.
- Aligned the release source archive with `main`, so the released source ships the full English README.
- Added the missing configuration screenshot and completed the Tabler attribution.

## 0.5.0

- Raised the Node.js minimum to 22; CI now runs the full suite on Node 22/24.
- Pinned GitHub Actions, added Dependabot, CodeQL, issue/PR templates, and release-tag protection.
- Added public-readiness security, privacy, uninstall, contribution and third-party documentation.
- Reorganized the README as a beginner-oriented console guide with example screenshots.
- Removed the self-hosted runner workflow from the public main branch.

## 0.4.0

- Added a user-level registry for custom ACP Agents, CLI Agents and MCP controllers.
- Added a generic ACP v1 client while keeping the OpenCode pilot and CLI fallback.
- Added dynamic Agent IDs, `bridge_agents`, and registry management in the local console and MCP configuration tools.
- Added `workspace-v1` permission handling, CLI `bridge-result-v1` parsing, credential scanning, run ID validation, and registry hardening.
- Added Windows CI and secret scanning.

## 0.1.1

- Initial Agent Bridge baseline with the early built-in adapters (Codex, OpenCode, Qoder CN, CodeBuddy, GitHub Copilot CLI and TRAE CLI). Current releases ship five execution agents and no longer include Codex.
- Added independent verification, evidence capture, run ledgers, and local console state views.
