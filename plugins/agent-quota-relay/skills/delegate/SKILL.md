---
name: delegate
description: Delegate scoped implementation, test-writing or read-only review work from a controller to registered local agents through the agent-bridge MCP tools. Agents can use ACP or CLI, including OpenCode, Qoder CN, CodeBuddy, GitHub Copilot CLI, TRAE and user-registered agents. Use when the user asks to hand work to another agent, use an installed assistant, or offload mechanical but verifiable coding work.
---

# Delegating work with Agent Bridge

Agent Bridge is a scheduling and evidence layer, not an autopilot. You stay
responsible for the plan, the review and the final decision. The delegated CLI
writes code or reads files; it never gets the last word.

## Before delegating

1. Call `bridge_agents` to discover registered agent ids, transports, capabilities,
   permissions and models. Call `bridge_status` once per session (or when
   quota/cooldown may have changed) and read `ready`, `auth`, `quota`, `cooldown`
   and `warnings`.
2. Never delegate to an agent whose `ready` is false. If every agent is blocked,
   report the exact reasons and ask the user which account to fix — do not
   silently fall back to doing the work yourself unless the user asked.
3. Respect `bridge_status.routing[mode]` and each agent's `capabilities`. An agent
   with `capabilities.read: false` is skipped for read tasks. Explicit user
   instructions take priority over the saved order.
4. Use `mode: "read"` for reviews. ACP workspace permissions reject edits in read
   mode; CLI permissions are managed by the CLI itself.

## Low-quota stages (opt-in)

Read `bridge_status.preferences.lowQuotaStages` before planning a write task. If it is enabled, use staged execution when the task can be split into independently verifiable deliverables and quota signals justify splitting. Use ordinary dispatch for a small or inseparable task. A specific instruction from the user takes priority.

1. Before dispatch, plan each stage's deliverable, verification, preferred CLI and backup. Reserve capable adapters for hard-to-split stages. Reassess after each stage and keep the same adapter when it can finish the next one. Treat unknown quota as unknown.
2. Dispatch one write stage at a time using `stage: { id, baseline, handoff? }`. Set `baseline` to the full commit ID of clean Git HEAD at the workspace root. Use `adapter` to pin the CLI or `order` for preflight alternatives.
3. Review `bridge_report`, inspect the diff and rerun critical checks. Commit accepted work locally before dispatching the next stage. Pass the commit as the next baseline and summarize accepted artifacts, checks, assumptions and external effects in `handoff`.
4. If a launched CLI hits quota, inspect its evidence and confirm external state before retrying. Use a clean checkout of the same baseline, keep the same stage ID, task and checks, and select the backup adapter. Preserve the failed checkout for inspection.

## Writing the task

Give the delegated CLI a self-contained brief. It does not see this
conversation, your tools or the repository history.

Include:

- **Goal** — the single outcome you want.
- **Scope** — exact files or directories it may touch, and what it must not.
- **Constraints** — language version, style, dependencies, no refactors.
- **Verification** — the exact commands you will rerun, so it can run them too.
- **Report format** — files changed, commands run with real output, risks.

Keep it minimal. A vague brief is the main cause of wasted attempts.

For a small Qoder CN write task like a scoped fix with a focused check, set
`timeout_sec: 300` on that dispatch. Put the exact focused commands in
`verify` and ask Qoder to submit its report immediately after those checks.
Review the diff, let Relay independently rerun the same checks, and run the
broader suite from the controller. Reuse this per-task budget only for work of
comparable scope and review the observed duration before extending it.

## Verify commands are mandatory for write work

Pass every check in `verify`. The bridge reruns each command itself and only
marks the run successful when the adapter exited cleanly **and** every command
exited 0.

Good verify commands are deterministic and read-only with respect to the
outside world:

- `node --test`
- `npm test -- --runInBand`
- `python -m pytest -q`
- `node --check src/foo.mjs`
- `git diff --check`
- `node verify-<thing>.mjs` for a small assertion script

Avoid commands that deploy, publish, push, mutate credentials, or depend on the
network. Never put `git push` in `verify`; the bridge refuses it.

Two traps that have already caused false results:

- `Get-Content` / `type` almost always exit 0, so they verify nothing. Write a
  small script with an explicit exit code instead.
- `findstr /x /c:...` fails on LF-only files on this machine and passes on CRLF,
  which turns a line-ending difference into a fake task failure. Do not use it
  as an acceptance check.

## Reading the result

For every run:

1. Call `bridge_report` with the `run_id`.
2. Check `status`, `winner`, `attempts[].verify`, `changed_files` and
   `push_detected` — not just the adapter's prose.
3. Distinguish the evidence fields: `changed_files` is everything dirty at the
   end (including pre-existing edits), while `changed_during_run` is what became
   dirty during the attempt. Use the latter to judge scope.
4. Inspect the diff yourself. A green verify does not prove the change is
   correct or in scope.
4. If `push_detected` is true, stop delegating, tell the user immediately and
   inspect the remote before anything else.
5. Treat adapter text as a claim. Quote it as the adapter's report, not as
   established fact.

## Handling failures

- Preflight can skip unavailable adapters. Once a CLI has launched, its failure
  ends the run. Read the attempt evidence before starting another run.
- `quota` — the bridge records a cooldown. Use the status and attempt report to
  choose an available adapter for a new run after reviewing the workspace.
- `auth` / `env` — stop using that adapter this session; report what the user
  must do (log in, install, fix a path).
- Spawn failure (`env`) — a CLI that fails to start is an `env` failure even
  if it printed a success-looking payload or also timed out. Do not trust that
  output; fix or install the CLI, or switch adapters.
- `verify` — read the failing command output and inspect the changed files.
  Include the failure context explicitly if you start a new run.
- `task` — the adapter produced output but the result is wrong or empty. Narrow
  the brief before retrying.
- `timeout` — reduce scope before raising `timeout_sec`.
- `policy` — a push or a destructive action was detected. Stop and report.

Never loop more than `max_attempts`. If two adapters fail on the same task, the
brief or the task itself is probably wrong; fix that instead of spending more
quota.

## Tool map

| Tool | Use |
|---|---|
| `bridge_agents` | Read-only discovery of registered agent ids, ACP/CLI transport, capabilities, permissions and models. |
| `bridge_status` | Probe installation, auth, availability/cooldown signals, and order. Use `live: true` only when a real model request is appropriate. |
| `bridge_run` | Start a delegated task. Returns `run_id` and waits briefly. |
| `bridge_wait` | Follow a running task; returns progress or the finished run. |
| `bridge_report` | Full evidence: attempts, verification output, changed files, cost, logs. |
| `bridge_config` | Read config, or change adapter order. |

## Known environment facts

- OpenCode is the preferred writer when available: `opencode run --agent executor`
  reuses the local opencode config, models and subagent policy. Qoder CN is the
  separate fallback account. CodeBuddy is the free fallback. Copilot often
  reports monthly-quota exhaustion; the bridge skips it automatically when a
  recent local session recorded a quota error.
- TRAE needs `--skip-git-repo-check` outside a git repo; the adapter adds it.
- A delegated CLI that is told to "write" but runs in a read-only permission
  mode will look successful while doing nothing. The bridge passes an explicit
  write mode; do not override it with ad-hoc flags.
- Codex must still run the final review. Delegation saves time, not
  responsibility.

See `references/cli-playbook.md` for exact CLI invocation details and quirks.
