# Changelog

## 0.6.0

- Added the Windows x64 Rust/Tauri portable distribution, with native CLI, stdio MCP, tray dashboard and an independent configuration console window.
- Removed the tray dashboard's system title bar and outer border. The panel has an opaque surface, a draggable header and automatically hides when it loses focus.
- Added opt-in automatic fallback for eligible read-only tasks, with verified isolation, workspace evidence and recorded fallback events.
- Retained the Node.js/Electron 0.5.3 compatibility distribution and provided native migration and rollback instructions for existing hosts.

## 0.5.3

- Bound the Windows process-tree cleanup helper directly and await it for ACP shutdown even without a cancellation signal. Unconfirmed cleanup still preserves the workspace recovery guard.
- Preserve quoted paths in Windows verification commands.

## 0.5.2

- Fixed false successes when an execution agent was denied access to required files. Permission denials now carry tool, path and reason; any denial fails a read run, and a denial inside the workspace or a declared read root fails a write run. Runs that previously reported success despite missing evidence now fail with `permission_denied`.
- Added caller-declared `read_roots` to `bridge_run` and repeatable `--read-root` to the CLI. Roots are canonicalized, deduplicated, preflighted and capped at 16; files are recorded with size and SHA-256 in `run.json`.
- Added `needs_access` and `input_missing` error kinds. `NEEDS_ACCESS: <absolute path>` replies are captured in diagnostics, and reports open with an Access section listing roots, denials and missing paths.
- Qoder, CodeBuddy and Copilot inject `--add-dir` for authorized read roots. TRAE, and CLI adapters in write mode, are skipped with `read_roots_unsupported`; only ACP can keep extra roots read-only in a write run. ACP permission decisions allow reads inside read roots while edits and terminal work remain workspace-only.
- Added regression tests for path validation, denial decisions, `NEEDS_ACCESS`, four-adapter argv handling and ACP read roots. This is a behavior change: runs that used to succeed with denials must now be reviewed and re-delegated with explicit `read_roots`.
- Added a Windows tray client for agent status, smoke tests, recent runs and daily rewards. The panel supports dragging, position reset and refreshes the controller list when opened.
- Added run cancellation through MCP, the CLI, the web console and the tray client. Run details show the current phase, latest output time and phase deadline, and failed attempts can retain a report for review.
- Added recovery markers that block new writes to a workspace if the previous worker exits unexpectedly or its process tree has yet to be confirmed stopped.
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
