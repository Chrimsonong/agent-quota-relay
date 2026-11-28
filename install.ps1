<#
.SYNOPSIS
  Register the local Agent Bridge marketplace with Codex and install the plugin.

.DESCRIPTION
  Idempotent: re-running refreshes the installed copy from
  .. Use -Reinstall to remove and add the plugin
  again after changing plugin code (the plugin cache is a copy, not a link).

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

Write-Host "Registering marketplace from $root ..."
& codex plugin marketplace add $root | Out-Host
Assert-LastExitCode 'codex plugin marketplace add'

if ($Reinstall) {
  Write-Host "Removing existing plugin install ..."
  & codex plugin remove "$pluginName@$marketplaceName" 2>$null | Out-Host
  Assert-LastExitCode 'codex plugin remove'
}

Write-Host "Installing plugin ..."
& codex plugin add "$pluginName@$marketplaceName" | Out-Host
Assert-LastExitCode 'codex plugin add'

Write-Host ''
Write-Host 'Verifying ...'
& codex plugin list | Select-String -Pattern $pluginName | Out-Host
Assert-LastExitCode 'codex plugin list'
& codex mcp list | Select-String -Pattern 'agent-bridge' | Out-Host
Assert-LastExitCode 'codex mcp list'

Write-Host ''
Write-Host 'Done. In Codex, ask it to check which agent CLIs are usable right now.'
Write-Host "Plugin source: $root"
Write-Host "State directory: $env:USERPROFILE\.codex\agent-bridge"
