[CmdletBinding()]
param([Parameter(Mandatory)][string]$CoreExe,[Parameter(Mandatory)][string]$DesktopExe)
$ErrorActionPreference='Stop'
$root=Join-Path $PSScriptRoot "../target/migration-$([guid]::NewGuid().ToString('N'))"
$root=[IO.Path]::GetFullPath($root)
New-Item -ItemType Directory $root | Out-Null
$package=Join-Path $root 'package'
& (Join-Path $PSScriptRoot '../package.ps1') -CoreExe $CoreExe -DesktopExe $DesktopExe -Destination $package | Out-Null
$install=Join-Path $package 'install-native.ps1'
foreach($hostId in @('codex','opencode','claude')){
    $state=Join-Path $root "$hostId-state"
    New-Item -ItemType Directory $state | Out-Null
    '{"version":2,"custom":"保留","routing":{"read":["trae"]}}' | Set-Content -LiteralPath (Join-Path $state 'config.json')
    '{"version":1,"lastRunId":"run-001"}' | Set-Content -LiteralPath (Join-Path $state 'state.json')
    $config=Join-Path $root "$hostId.config"
    $environment=@{AGENT_BRIDGE_HOST=$hostId;AGENT_BRIDGE_HOME=$state;COPILOT_CACHE_HOME=(Join-Path $root 'cache')}
    if($hostId -eq 'codex'){
        $quoted=$state | ConvertTo-Json -Compress
        @"
[mcp_servers.agent-bridge]
command = "node"
args = ["server.mjs"]
startup_timeout_sec = 60
[mcp_servers.agent-bridge.env]
AGENT_BRIDGE_HOST = "codex"
AGENT_BRIDGE_HOME = $quoted
[mcp_servers.other]
command = "unrelated"
"@ | Set-Content -LiteralPath $config
    }elseif($hostId -eq 'opencode'){
        @{mcp=@{'agent-bridge'=@{type='local';command=@('node','server.mjs');environment=$environment;enabled=$true};other=@{enabled=$false}};custom='保留'}|ConvertTo-Json -Depth 10|Set-Content -LiteralPath $config
    }else{
        @{mcpServers=@{'agent-bridge'=@{type='stdio';command='node';args=@('server.mjs');env=$environment};other=@{command='unrelated'}};custom='保留'}|ConvertTo-Json -Depth 10|Set-Content -LiteralPath $config
    }
    $before=(Get-FileHash -LiteralPath $config).Hash
    $stateBefore=Get-ChildItem -LiteralPath $state -File | Get-FileHash
    $backup=& $install -HostId $hostId -StateDirectory $state -ConfigPath $config
    if((Get-FileHash -LiteralPath $backup).Hash -ne $before){throw 'Backup differed'}
    $after=Get-Content -LiteralPath $config -Raw
    if($after -notmatch 'agent-bridge\.exe' -or $after -notmatch 'mcp' -or $after -notmatch 'other'){throw 'Migration did not preserve unrelated registration'}
    foreach($digest in $stateBefore){if((Get-FileHash -LiteralPath $digest.Path).Hash -ne $digest.Hash){throw 'State changed'}}
    & $install -Backup $backup -RestoreConfig $config
    if((Get-FileHash -LiteralPath $config).Hash -ne $before){throw 'Rollback differed'}
    Write-Output "PASS $hostId backup, migration, state parity, rollback"
}
Write-Output "Package and test receipts: $root"
