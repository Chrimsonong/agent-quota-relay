[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$CoreExe,
    [Parameter(Mandatory)][string]$DesktopExe,
    [Parameter(Mandatory)][string]$Destination
)
$ErrorActionPreference = 'Stop'
$core = (Resolve-Path -LiteralPath $CoreExe).Path
$desktop = (Resolve-Path -LiteralPath $DesktopExe).Path
$output = [IO.Path]::GetFullPath($Destination)
if (Test-Path -LiteralPath $output) { throw "Destination already exists: $output" }
$source = Join-Path $PSScriptRoot '..\plugins\agent-quota-relay'
$version = (& $core --version).Trim()
if ($LASTEXITCODE -ne 0 -or $version -notmatch '^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$') { throw 'Could not establish native core version' }
New-Item -ItemType Directory $output | Out-Null
Copy-Item -LiteralPath $core -Destination (Join-Path $output 'agent-bridge.exe')
Copy-Item -LiteralPath $desktop -Destination (Join-Path $output 'aqr-desktop.exe')
$loader = Join-Path (Split-Path -Parent $desktop) 'WebView2Loader.dll'
if (Test-Path -LiteralPath $loader) { Copy-Item -LiteralPath $loader -Destination $output }
Copy-Item -LiteralPath (Join-Path $source 'skills') -Destination $output -Recurse
New-Item -ItemType Directory (Join-Path $output '.codex-plugin') | Out-Null
foreach ($manifest in @('plugin.json', '.codex-plugin\plugin.json')) {
    $metadata = Get-Content -LiteralPath (Join-Path $source $manifest) -Raw | ConvertFrom-Json
    $metadata.version = $version
    $metadata | ConvertTo-Json -Depth 30 | Set-Content -LiteralPath (Join-Path $output $manifest) -Encoding utf8
}
$mcp = @{mcpServers = @{'agent-bridge' = @{
    command = './agent-bridge.exe'
    args = @('mcp')
    cwd = '.'
    env = @{AGENT_BRIDGE_HOST = 'codex'}
    startup_timeout_sec = 60
    tool_timeout_sec = 300
}}}
$mcp | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath (Join-Path $output '.mcp.json') -Encoding utf8
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'install-native.ps1') -Destination $output
@'
@echo off
start "" "%~dp0aqr-desktop.exe" --console
'@ | Set-Content -LiteralPath (Join-Path $output 'open-console.cmd') -Encoding ascii
foreach ($name in @('LICENSE','THIRD_PARTY_NOTICES.md')) {
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot "..\$name") -Destination $output
}
$files = Get-ChildItem -LiteralPath $output -File -Recurse -Force
$files | ForEach-Object {
    "$((Get-FileHash -LiteralPath $_.FullName).Hash.ToLowerInvariant())  $($_.FullName.Substring($output.Length + 1).Replace('\','/'))"
} | Set-Content -LiteralPath (Join-Path $output 'SHA256SUMS.txt') -Encoding utf8
Write-Output $output
