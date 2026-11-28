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
& codex mcp list | Select-String -Pattern 'agent-bridge' | Out-Host
Assert-LastExitCode 'codex mcp list'

Write-Host ''
Write-Host 'Done. In Codex, ask it to check which agent CLIs are usable right now.'
Write-Host "Plugin source: $root"
Write-Host "State directory: $env:USERPROFILE\.codex\agent-bridge"
