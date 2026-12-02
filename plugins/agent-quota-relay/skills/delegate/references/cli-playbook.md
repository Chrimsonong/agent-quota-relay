# CLI playbook

Exact invocation details for the adapters that Agent Bridge drives. Paths are
Windows-specific because these CLIs are installed per user; adjust `bin` in
`~/.codex/agent-bridge/config.json` if a CLI moves.

## Why everything goes through `spawn` without a shell

Earlier integrations built a PowerShell command string. Quotes inside the
prompt were eaten, `--allowedTools` swallowed the following prompt, and exit
codes lied. Agent Bridge always passes an argv array with `shell: false`, and
sends the prompt on stdin whenever the CLI supports it. Do not add shell
wrapping back.

Also: `.cmd` shims cannot be spawned safely. Resolve the real `.exe` or the
underlying `.js`. npm bin entries may have **no extension** but a `#!...node`
shebang — the bridge detects that and runs them with `node`.

## OpenCode (executor agent)

- Entry: `~\AppData\Roaming\npm\node_modules\@opencode\cli\bin\opencode.exe`
  (the npm `opencode` command is a `.cmd` shim; the bridge resolves the real exe).
- Default transport is CLI: `opencode.exe run --agent executor --auto --format json --archived --model <p/m#variant> "<prompt>"`.
- The bridge skips this adapter for read runs.
- `--archived` keeps delegated sessions out of the interactive session list;
  the `sessionID` in the JSONL still allows a later `--session` continuation.
- `--format json` emits JSONL: `step_start`, `text` (`part.text`), `tool_use`,
  `step_finish` (`part.cost`, `part.tokens`), and `error` on failure. The final
  report is the concatenation of `text` parts; `sessionID` is repeated per event.
- The prompt is positional and must come last; `run` does not read stdin.
- Typical latency: 2-3s for a one-line reply, seconds to minutes for real work.
- Side effect: the local `opencode-agent-memory` plugin creates
  `.opencode/memory/project.md` and `.opencode/memory/.gitignore` in the target
  workspace on the first run there. The inner `.gitignore` contains `*`, so git
  ignores the tree, but `changed_during_run` still lists both files. Treat them
  as harness artifacts when reviewing evidence.
- Model defaults to the agent's own config; the shipped default pins
  `opencodego/glm-5.3#high` to match the default `executor` entry. The active
  model comes from `adapters.opencode.models` in the run config; update that
  when the agent's model changes.

### OpenCode ACP pilot

- Opt in with `adapters.opencode.transport: "acp"`; any other value uses CLI.
- Entry: `opencode.exe acp`, speaking ACP v1 as newline-delimited JSON-RPC on
  stdio. The prompt is sent only in `session/prompt`, never in argv.
- The client initializes with protocol version 1 and no fs/terminal/auth
  capabilities, creates a fresh session with an absolute `cwd` and
  `mcpServers: []`, then sets `model`, optional `effort`, and `executor` mode
  from `session/new.configOptions`.
- OpenCode 2.4.3 exposes model options as `options[{value}]`, not just the older
  `values` shape. `provider/model#high` maps to model `provider/model` plus
  effort `high`; a native `provider/model/high` option is selected directly.
  Startup model lists can be partial, so the client confirms `currentValue`
  from `session/set_config_option` and retries only startup `model not found`
  errors before sending the prompt.
- Permission requests use structured `toolCall.locations` and `rawInput` only.
  Workspace-local read/edit and terminal requests with one concrete workspace
  `cwd`/`workdir` may select `allow_once`; edits require write mode. Outside,
  UNC, foreign-drive, expanded, wildcard, unknown-tool, wrong-session and
  ambiguous-directory requests fail closed. `allow_always` is never selected.
  This is permission-request policy, not an OS sandbox.
- Smoke runs set `allowPermissions: false`; the first permission request is
  rejected and the probe fails.
- Success requires `stopReason: "end_turn"`, exit code 0, no protocol error,
  and the existing independent verification/evidence checks. ACP attempts carry
  `meta.transport: "acp"`; rollback is `transport: "cli"` plus a new host session.

## Registered ACP agents

- User definitions live in `%USERPROFILE%\.agent-bridge\registry.json`.
- `transport: "acp"` launches the configured command, initializes ACP v1, creates
  a private session with an absolute `cwd` and `mcpServers: []`, selects the model
  and sends one `session/prompt`.
- `acp.modelOptionId` defaults to `model`; `effortOptionId` and `mode` are
  optional. OpenCode's model/effort/executor mapping is only its built-in profile.
- Permission requests use structured `toolCall.locations` and `rawInput` only.
  Workspace-local read/edit and terminal requests with one concrete workspace
  `cwd`/`workdir` may select `allow_once`; edits require write mode. Outside,
  UNC, foreign-drive, expanded, wildcard, unknown-tool, wrong-session and
  ambiguous-directory requests fail closed. `allow_always` is never selected.
  This is permission-request policy, not an OS sandbox.
- Smoke runs disable all permission requests; the first request fails the probe.
- Success requires `stopReason: "end_turn"`, exit code 0, no protocol error and
  the existing independent verification/evidence checks.

## Registered CLI agents

- `transport: "cli"` uses the configured argv with `shell: false`.
- `stdin: "prompt"` sends the task on stdin; otherwise `{{prompt}}` may be used
  in `cli.args`. Other templates are `{{model}}`, `{{cwd}}`, `{{mode}}`,
  `{{usageFile}}` and `{{dir}}`.
- Custom CLI agents can declare `cli.addDirArgs`, e.g.
  `["--add-dir", "{{dir}}"]`. `{{dir}}` expands once per authorized read root;
  without this declaration the adapter is skipped when `read_roots` is used.
- New CLIs must emit `bridge-result-v1`:
  `{"type":"result","ok":true,"text":"...","sessionId":null,"usage":{},"cost":{},"error":null,"meta":{}}`.
- Existing CLIs keep their built-in parsers. CLI permissions are agent-managed;
  the bridge does not sandbox arbitrary terminal commands.

## Read-only roots (`read_roots` / `--read-root`)

The caller must list extra readable paths explicitly; the bridge never infers them
from the task text. Paths must be absolute, may be a file or directory, are
canonicalized, deduplicated and capped at 16. Drive roots, the user home root,
UNC paths, relative paths and wildcards are rejected. Missing or unreadable roots
fail with `error.kind=input_missing` before any adapter starts.

| Adapter | Flag form | Placement | Capability |
|---|---|---|---|
| Qoder | `--add-dir <dir>` repeated | before `-p` | read-only session |
| CodeBuddy | `--add-dir <dir...>` variadic | before `-p` | read-only session |
| Copilot | `--add-dir <dir>` repeated | before `-p` | read-only session |
| TRAE | `--add-dir <DIR>` documented as writable | — | skipped with `read_roots_unsupported` |
| OpenCode ACP | no flag; `workspace-v1` permission decider | — | read allowed, edits and terminal still workspace-only |

A file root is passed to CLI adapters as its parent directory; the ACP decider
limits the grant to the file itself. CLI adapters accept `read_roots` only for
read runs: a write run would turn `--add-dir` into a writable workspace, so it is
skipped with `read_roots_unsupported`. Only ACP can keep extra roots read-only in
write mode. Read roots never grant write access, and read-mode runs never use
permission-bypass switches. Permission denials are now
structured: any denial in a read run fails the run; in a write run only denials
inside `cwd` or a declared read root fail it. `NEEDS_ACCESS: <absolute path>` in
the agent's reply is recorded and fails the run with `error.kind=needs_access`.

## Qoder CN

- Entry: `~\.qoder-cn\bin\qoderclicn\qoderclicn.exe` (not on PATH).
- Write / review:
  `qoderclicn.exe -p --permission-mode <auto|default> -o json -w <cwd> -m <model>`
  with the prompt on stdin.
- Relay uses `-o stream-json` for delegated runs when preflight identifies the
  validated version `1.1.98`. Other versions and standalone probes keep final JSON.
  Streamed actions drive progress labels. Terminal status, exit code, permission
  evidence and independent verification still determine the run outcome.
- For a small scoped write task, pass `timeout_sec: 300` on the individual run.
  Ask Qoder to run the focused `verify` commands, then hand the broader suite
  to the controller after the focused checks and diff review.
- Read-only: `--permission-mode default`. Writing: `--permission-mode auto`.
- Result JSON: `type=result`, `is_error`, `result`, `total_credits`,
  `session_id`. Credits are the cost signal.
- Quirk: unknown subcommands such as `usage`/`quota` are treated as prompts and
  executed. Only `status` is safe for probing.
- Typical latency: 20s for a tiny request.

## CodeBuddy (WorkBuddy kernel)

- Entry: `%APPDATA%\npm\node_modules\@tencent-ai\codebuddy-code\bin\codebuddy`
  (extensionless Node script) — run with `node <entry>`.
- Write / review: `node <entry> -p --output-format json [--model <model>]`.
  `-y` enables file edits; omit it for read-only.
- Result: JSON event stream / array ending in `type=result` with `is_error`,
  `result`, `total_cost_usd`, `session_id`; a `credit` field appears in the
  payload.
- Quirk: `--allowedTools` and friends are variadic. If they appear after the
  prompt they consume it. Keep them before `-p`, or omit them.
- Free models may hit rate limits. Inspect the failed run before choosing a
  model for a new run.
- Typical latency: 14s.

## GitHub Copilot CLI

- Entry: `%APPDATA%\npm\node_modules\@github\copilot\npm-loader.js` — run with
  `node`.
- Prompt must be an argv value: `... -p "<prompt>"`. stdin does not carry it.
- `--output-format json`, optional `--usage-output-file <file>`, `--model`.
- Variadic permission flags (`--allow-tool`, `--deny-tool`) must come **before**
  `-p`, each with its own value.
- Set `COPILOT_CACHE_HOME=~\.copilot-cache` when running inside a
  sandbox, otherwise unpacking fails with `EPERM ... rename`.
- If `~/.copilot/providers.json` exists, GitHub-hosted models are disabled and
  BYOK takes over. Remove it to use the plan's models.
- Quota: there is no headless "remaining quota" command. `billing` and `limits`
  are interactive-mode commands, not subcommands. The bridge reads the newest
  `~/.copilot/session-state/*/events.jsonl` for a recent
  `session.error{errorType:"quota"}` and skips the adapter while it is newer
  than the last real assistant reply.
- Observed failure: `402 quota_exceeded` ("exceeded your monthly quota") with no
  reset timestamp, after ~68s. Do not retry repeatedly.

## TRAE CLI

- Entry: `%LOCALAPPDATA%\Programs\TraeCLI\bin\traex.exe`. The `traecli` command
  in PowerShell is a `.cmd` wrapper and fails under `spawn`.
- Write / review:
  `traex.exe exec -C <cwd> --skip-git-repo-check --permission-mode <auto|default> -m <model> --json -`
  with the prompt on stdin.
- Read-only: add `-s read-only`. Without a TTY, writing requires
  `--permission-mode auto`; `-s workspace-write` degrades to read-only.
- `--skip-git-repo-check` is required outside a git repository.
- Output: JSONL with `thread.started`, `item.completed` (agent_message),
  `turn.completed` (usage) and `turn.failed`.
- Typical latency: 8-9s.

## Cost signals

| Adapter | Field | Unit |
|---|---|---|
| opencode | `step_finish.part.cost` | USD |
| qoder | `total_credits` | credits |
| codebuddy | `credit` / `total_cost_usd` | credits / USD |
| copilot | `totalNanoAiu / 1e9`, premium requests | AI credits |
| trae | token counts only | tokens |

The ledger at `~/.codex/agent-bridge/ledger.jsonl` records observed cost per
call. Use it to answer "how much did this month's delegations cost" instead of
guessing.
