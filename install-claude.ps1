<#
.SYNOPSIS
  Install or refresh Agent Bridge for Claude Code in user scope.
#>
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$source = Join-Path $PSScriptRoot 'plugins\codex-agent-bridge'
$bridgeRoot = Join-Path $env:USERPROFILE '.claude\agent-bridge'
$target = Join-Path $bridgeRoot 'plugin'
$state = Join-Path $bridgeRoot 'state'
$node = (Get-Command node -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$claude = (Get-Command claude -ErrorAction Stop).Source
$server = Join-Path $target 'server\mcp-server.mjs'

$registration = & $claude mcp get agent-bridge 2>&1
$getExit = $LASTEXITCODE
if ($getExit -eq 0) {
  $expected = @("Command: $node", $server, 'AGENT_BRIDGE_HOST=claude', "AGENT_BRIDGE_HOME=$state")
  $details = $registration -join "`n"
  foreach ($value in $expected) {
    if (!$details.Contains($value)) {
      throw 'An existing agent-bridge registration differs from this installer. Review it before updating.'
    }
  }
} elseif ($getExit -ne 1 -or ($registration -join "`n") -notmatch 'No MCP server named') {
  throw "Could not inspect Claude Code MCP registration (exit $getExit)."
}

New-Item -ItemType Directory -Force -Path $target, $state | Out-Null
Get-ChildItem -LiteralPath $source -Force | Copy-Item -Destination $target -Recurse -Force
$files = Get-ChildItem -LiteralPath $source -Recurse -File -Force
foreach ($file in $files) {
  $other = Join-Path $target $file.FullName.Substring($source.Length + 1)
  if ((Get-FileHash -LiteralPath $file.FullName).Hash -ne (Get-FileHash -LiteralPath $other).Hash) {
    throw "Installed file does not match source: $other"
  }
}

if ($getExit -eq 1) {
  $config = @{
    type = 'stdio'
    command = $node
    args = @($server)
    env = @{
      AGENT_BRIDGE_HOST = 'claude'
      AGENT_BRIDGE_HOME = $state
    }
  } | ConvertTo-Json -Compress
  $config | & $claude mcp add-json --scope user agent-bridge -
  if ($LASTEXITCODE -ne 0) { throw "Claude Code MCP registration failed (exit $LASTEXITCODE)." }
}

& $claude mcp get agent-bridge
if ($LASTEXITCODE -ne 0) { throw "Claude Code MCP registration check failed (exit $LASTEXITCODE)." }
