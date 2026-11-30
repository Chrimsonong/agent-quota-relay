# Contributing

Thanks for considering a contribution.

## Before you start

- This project targets **Windows** and **Node.js 22 or later**.
- Read `README.md` and `SECURITY.md` first. The bridge is an orchestration layer, not a sandbox.
- Do not include API keys, tokens, cookies, private keys, personal paths, or real task logs in code, tests, issues, or pull requests.
- For a security issue, follow `SECURITY.md` instead of opening a public issue.

## Development checks

From `plugins/agent-quota-relay`:

```powershell
npm test
npm run test:mcp
```

`npm run test:ci` is a faster curated subset used by local iteration. The full
`npm test` suite is what CI runs.

## Pull requests

- Keep changes scoped and preserve the existing Windows behavior and MCP/ACP compatibility.
- Add or update tests when behavior changes.
- Update README, SECURITY.md, or CHANGELOG.md when the user-visible behavior or security model changes.
- Explain the problem, the change, and the verification you ran.
- By submitting a pull request, you agree that your contribution is licensed under the MIT License used by this repository.

## Public interfaces

The internal engine, CLI command and MCP name remain `agent-bridge` for
compatibility. Do not rename them without a deliberate migration plan.
