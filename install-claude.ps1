<#
.SYNOPSIS
  Install or refresh Agent Bridge for Claude Code in user scope.

.DESCRIPTION
  Uses a Claude Code-specific plugin copy and state directory:
  %USERPROFILE%\.claude\agent-bridge\plugin
  %USERPROFILE%\.claude\agent-bridge\state

  A legacy registration that points at another host (for example the OpenCode
  copy/state) is backed up and replaced. An existing Claude state directory is
  preserved; only config.json is copied from the legacy state when the Claude
  config does not exist yet.
#>
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$source = Join-Path $PSScriptRoot 'plugins\agent-quota-relay'
$bridgeRoot = Join-Path $env:USERPROFILE '.claude\agent-bridge'
$target = Join-Path $bridgeRoot 'plugin'
$state = Join-Path $bridgeRoot 'state'
$stateConfig = Join-Path $state 'config.json'
$claudeConfig = Join-Path $env:USERPROFILE '.claude.json'
$node = (Get-Command node -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$nodeMajor = [int](& node -p "process.versions.node.split('.')[0]")
if ($nodeMajor -lt 22) { throw "Node.js >= 22 is required, found $(& node --version)" }
$claude = (Get-Command claude -ErrorAction Stop).Source
$server = Join-Path $target 'server\mcp-server.mjs'
$copilotCache = Join-Path $env:USERPROFILE '.copilot-cache'

function Assert-LastExitCode([string]$Step) {
  if ($LASTEXITCODE -ne 0) {
    throw "Failed step '$Step' (exit code $LASTEXITCODE). Installation aborted."
  }
}

$registration = & $claude mcp get agent-bridge 2>&1
$getExit = $LASTEXITCODE
$details = ($registration -join "`n")
$expected = @("Command: $node", $server, 'AGENT_BRIDGE_HOST=claude', "AGENT_BRIDGE_HOME=$state", "COPILOT_CACHE_HOME=$copilotCache")
$matchesExpected = $getExit -eq 0
$backup = $null
if ($matchesExpected) {
  foreach ($value in $expected) {
    if (!$details.Contains($value)) { $matchesExpected = $false; break }
  }
}

if ($getExit -ne 0 -and ($getExit -ne 1 -or $details -notmatch 'No MCP server named')) {
  throw "Could not inspect Claude Code MCP registration (exit $getExit)."
}

$legacyState = $null
if ($getExit -eq 0 -and -not $matchesExpected) {
  $match = [regex]::Match($details, 'AGENT_BRIDGE_HOME=(.+?)(?:\r?\n|$)')
  if ($match.Success) { $legacyState = $match.Groups[1].Value.Trim() }
  if (Test-Path -LiteralPath $claudeConfig) {
    $backup = "$claudeConfig.agent-bridge-$(Get-Date -Format 'yyyyMMdd-HHmmss').bak"
    Copy-Item -LiteralPath $claudeConfig -Destination $backup -Force
    Write-Host "Backed up Claude config: $backup"
  }
}

New-Item -ItemType Directory -Force -Path $target, $state | Out-Null
if ($legacyState -and -not (Test-Path -LiteralPath $stateConfig)) {
  $legacyConfig = Join-Path $legacyState 'config.json'
  if (Test-Path -LiteralPath $legacyConfig) {
    Copy-Item -LiteralPath $legacyConfig -Destination $stateConfig -Force
    Write-Host "Migrated Claude config from: $legacyConfig"
  }
}

Write-Host "Copying $source -> $target ..."
if (Test-Path -LiteralPath $target) { Remove-Item -LiteralPath $target -Recurse -Force }
New-Item -ItemType Directory -Force -Path $target | Out-Null
Get-ChildItem -LiteralPath $source -Force | Copy-Item -Destination $target -Recurse -Force
$files = Get-ChildItem -LiteralPath $source -Recurse -File -Force
foreach ($file in $files) {
  $other = Join-Path $target $file.FullName.Substring($source.Length + 1)
  if ((Get-FileHash -LiteralPath $file.FullName).Hash -ne (Get-FileHash -LiteralPath $other).Hash) {
    throw "Installed file does not match source: $other"
  }
}

if (-not $matchesExpected) {
  if ($getExit -eq 0) {
    & $claude mcp remove agent-bridge -s user | Out-Host
    Assert-LastExitCode 'claude mcp remove'
  }
  try {
    & $claude mcp add agent-bridge $node $server --scope user --transport stdio -e "AGENT_BRIDGE_HOST=claude" -e "AGENT_BRIDGE_HOME=$state" -e "COPILOT_CACHE_HOME=$copilotCache"
    Assert-LastExitCode 'claude mcp add'
  } catch {
    if ($backup -and (Test-Path -LiteralPath $backup)) {
      Copy-Item -LiteralPath $backup -Destination $claudeConfig -Force
      Write-Host "Restored Claude config from: $backup" -ForegroundColor Yellow
    }
    throw
  }
}

$verified = (& $claude mcp get agent-bridge) -join "`n"
Assert-LastExitCode 'claude mcp get'
foreach ($value in $expected) {
  if (!$verified.Contains($value)) { throw "Claude Code MCP registration verification failed: missing $value" }
}

Write-Host ''
Write-Host "Installed: $target"
Write-Host "State:     $state"
Write-Host 'Registration uses the Claude-specific plugin and state directory.'
& $claude mcp get agent-bridge
