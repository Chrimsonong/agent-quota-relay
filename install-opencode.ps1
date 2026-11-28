<#
.SYNOPSIS
  Install or refresh the opencode copy of Agent Bridge.

.DESCRIPTION
  Copies the plugin from .\plugins\codex-agent-bridge
  into %USERPROFILE%\.config\opencode\agent-bridge\plugin (a copy, not a link),
  and leaves the state directory
  (%USERPROFILE%\.config\opencode\agent-bridge\state) untouched.

  The MCP server entry lives in %USERPROFILE%\.config\opencode\opencode.json;
  this script does not edit that file, it only reminds you when the entry is
  missing.

.EXAMPLE
  .\install-opencode.ps1
  .\install-opencode.ps1 -Check
#>
[CmdletBinding()]
param(
  [switch]$Check
)

$ErrorActionPreference = 'Stop'
$source = Join-Path (Split-Path -Parent $MyInvocation.MyCommand.Path) 'plugins\codex-agent-bridge'
$dest = Join-Path $env:USERPROFILE '.config\opencode\agent-bridge'
$target = Join-Path $dest 'plugin'
$state = Join-Path $dest 'state'

if (-not (Get-Command node -ErrorAction SilentlyContinue)) { throw 'Required command not found: node' }
$nodeMajor = [int](& node -p "process.versions.node.split('.')[0]")
if ($nodeMajor -lt 20) { throw "Node.js >= 20 is required, found $(& node --version)" }
if (-not (Test-Path $source)) { throw "Plugin source not found: $source" }

if (-not $Check) {
  New-Item -ItemType Directory -Force -Path $dest, $state | Out-Null
  Write-Host "Copying $source -> $target ..."
  New-Item -ItemType Directory -Force -Path $target | Out-Null
  Copy-Item -Path (Join-Path $source '*') -Destination $target -Recurse -Force
}

# Files that must exist after install.
$required = @(
  'server\mcp-server.mjs',
  'bin\agent-bridge.mjs',
  'src\config.mjs',
  'src\runner.mjs'
)
foreach ($rel in $required) {
  $p = Join-Path $target $rel
  if (-not (Test-Path $p)) { throw "Missing after install: $p" }
}

# Parity check between source and installed copy.
$diffs = @()
Get-ChildItem $source -Recurse -File -Force | ForEach-Object {
  $rel = $_.FullName.Substring($source.Length + 1)
  $other = Join-Path $target $rel
  if (-not (Test-Path $other)) { $diffs += "missing: $rel"; return }
  $a = (Get-FileHash $_.FullName -Algorithm SHA256).Hash
  $b = (Get-FileHash $other -Algorithm SHA256).Hash
  if ($a -ne $b) { $diffs += "differs: $rel" }
}

if ($diffs.Count -gt 0) {
  Write-Host 'Parity check failed:' -ForegroundColor Red
  $diffs | ForEach-Object { Write-Host "  $_" }
  exit 1
}

$configPath = Join-Path $env:USERPROFILE '.config\opencode\opencode.json'
$serverPath = (Join-Path $target 'server\mcp-server.mjs').Replace('\', '\\')
$hasEntry = (Test-Path -LiteralPath $configPath) -and
  ((Get-Content -LiteralPath $configPath -Raw -Encoding UTF8) -match '"agent-bridge"\s*:')

Write-Host ''
Write-Host "Installed: $target"
Write-Host "State:     $state"
Write-Host "MCP entry: $(if ($hasEntry) { 'present in opencode.json' } else { 'MISSING in opencode.json' })"
if (-not $hasEntry) {
  Write-Host 'Add this under the top-level "mcp" object:' -ForegroundColor Yellow
  Write-Host @"
  "agent-bridge": {
    "type": "local",
    "command": ["node", "$serverPath"],
    "environment": {
      "AGENT_BRIDGE_HOST": "opencode",
      "AGENT_BRIDGE_HOME": "$($state.Replace('\', '\\'))",
      "COPILOT_CACHE_HOME": "$($env:USERPROFILE.Replace('\', '\\'))\\.copilot-cache"
    },
    "enabled": true
  }
"@
}
Write-Host ''
Write-Host 'Check: open a new OpenCode session and call bridge_status.'
