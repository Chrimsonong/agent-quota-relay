<#
.SYNOPSIS
  Register the local Agent Bridge marketplace with Codex and install the plugin.

.DESCRIPTION
  Re-running asks Codex to install the version declared by the local marketplace.
  -Reinstall is retained for compatibility and uses the same update path.

.EXAMPLE
  .\install.ps1
  .\install.ps1 -Reinstall
#>
[CmdletBinding()]
param(
  [switch]$Reinstall
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$pluginName = 'codex-agent-bridge'
$marketplaceName = 'codex-agent-bridge-local'

function Assert-Command([string]$Name) {
  if (-not (Get-Command $Name -ErrorAction SilentlyContinue)) {
    throw "Required command not found: $Name"
  }
}

function Assert-LastExitCode([string]$Step) {
  if ($LASTEXITCODE -ne 0) {
    throw "Failed step '$Step' (exit code $LASTEXITCODE). Installation aborted."
  }
}

Assert-Command node
Assert-Command codex

$nodeMajor = [int](& node -p "process.versions.node.split('.')[0]")
if ($nodeMajor -lt 20) {
  throw "Node.js >= 20 is required, found $(& node --version)"
}
$manifest = Join-Path $root 'plugins\codex-agent-bridge\.codex-plugin\plugin.json'
$expectedVersion = (Get-Content -LiteralPath $manifest -Raw -Encoding UTF8 | ConvertFrom-Json).version
if (-not $expectedVersion) { throw 'Plugin manifest has no version.' }

Write-Host "Registering marketplace from $root ..."
& codex plugin marketplace add $root | Out-Host
Assert-LastExitCode 'codex plugin marketplace add'

Write-Host "Installing plugin ..."
& codex plugin add "$pluginName@$marketplaceName" | Out-Host
Assert-LastExitCode 'codex plugin add'

Write-Host ''
Write-Host 'Verifying ...'
$installedPlugins = & codex plugin list --marketplace $marketplaceName
Assert-LastExitCode 'codex plugin list'
$pluginId = [regex]::Escape("$pluginName@$marketplaceName")
$version = [regex]::Escape($expectedVersion)
$installed = $installedPlugins | Select-String -Pattern "^\s*$pluginId\s+installed,\s+enabled\s+$version(?:\s|$)"
if (-not $installed) { throw "Codex did not report $pluginName $expectedVersion as installed and enabled." }
$installed | Out-Host

$state = Join-Path $env:USERPROFILE '.codex\agent-bridge'
$server = Join-Path $env:USERPROFILE ".codex\plugins\cache\$marketplaceName\$pluginName\$expectedVersion\server\mcp-server.mjs"
$copilotCache = Join-Path $env:USERPROFILE '.copilot-cache'
$codexConfig = Join-Path $env:USERPROFILE '.codex\config.toml'
if (-not (Test-Path -LiteralPath $server)) { throw "Installed Codex MCP server not found: $server" }

function Test-EnvValue([string]$Text, [string]$Name, [string]$Value) {
  $name = [regex]::Escape($Name)
  $value = [regex]::Escape($Value)
  return ($Text -match "(?m)^\s*$name\s*=\s*'$value'\s*$") -or
    ($Text -match "(?m)^\s*$name\s*=\s*`"$value`"\s*$")
}

$registration = & codex mcp get agent-bridge 2>&1
$getExit = $LASTEXITCODE
$details = ($registration -join "`n")
$configText = if (Test-Path -LiteralPath $codexConfig) { Get-Content -LiteralPath $codexConfig -Raw -Encoding UTF8 } else { '' }
$matchesExpected = $getExit -eq 0 -and
  $details.Contains($server) -and
  (Test-EnvValue $configText 'AGENT_BRIDGE_HOST' 'codex') -and
  (Test-EnvValue $configText 'AGENT_BRIDGE_HOME' $state) -and
  (Test-EnvValue $configText 'COPILOT_CACHE_HOME' $copilotCache)

$backup = $null
if (-not $matchesExpected) {
  if (Test-Path -LiteralPath $codexConfig) {
    $backup = "$codexConfig.agent-bridge-$(Get-Date -Format 'yyyyMMdd-HHmmss').bak"
    Copy-Item -LiteralPath $codexConfig -Destination $backup -Force
    Write-Host "Backed up Codex config: $backup"
  }
  try {
    if ($getExit -eq 0) {
      & codex mcp remove agent-bridge | Out-Host
      Assert-LastExitCode 'codex mcp remove'
    }
    & codex mcp add agent-bridge --env "AGENT_BRIDGE_HOST=codex" --env "AGENT_BRIDGE_HOME=$state" --env "COPILOT_CACHE_HOME=$copilotCache" -- node $server | Out-Host
    Assert-LastExitCode 'codex mcp add'
  } catch {
    if ($backup -and (Test-Path -LiteralPath $backup)) {
      Copy-Item -LiteralPath $backup -Destination $codexConfig -Force
      Write-Host "Restored Codex config from: $backup" -ForegroundColor Yellow
    }
    throw
  }
}

$verified = (& codex mcp get agent-bridge) -join "`n"
Assert-LastExitCode 'codex mcp get'
$verifiedConfig = if (Test-Path -LiteralPath $codexConfig) { Get-Content -LiteralPath $codexConfig -Raw -Encoding UTF8 } else { '' }
if (-not $verified.Contains($server) -or
    -not (Test-EnvValue $verifiedConfig 'AGENT_BRIDGE_HOST' 'codex') -or
    -not (Test-EnvValue $verifiedConfig 'AGENT_BRIDGE_HOME' $state) -or
    -not (Test-EnvValue $verifiedConfig 'COPILOT_CACHE_HOME' $copilotCache)) {
  if ($backup -and (Test-Path -LiteralPath $backup)) {
    Copy-Item -LiteralPath $backup -Destination $codexConfig -Force
    Write-Host "Restored Codex config from: $backup" -ForegroundColor Yellow
  }
  throw 'Codex MCP registration verification failed.'
}
& codex mcp list | Select-String -Pattern 'agent-bridge' | Out-Host
Assert-LastExitCode 'codex mcp list'

Write-Host ''
Write-Host 'Done. In Codex, ask it to check which agent CLIs are usable right now.'
Write-Host "Plugin source: $root"
Write-Host "State directory: $env:USERPROFILE\.codex\agent-bridge"
