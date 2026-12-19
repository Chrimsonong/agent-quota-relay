[CmdletBinding(DefaultParameterSetName='Install')]
param(
    [Parameter(Mandatory,ParameterSetName='Install')][ValidateSet('codex','claude','opencode')][string]$HostId,
    [Parameter(Mandatory,ParameterSetName='Install')][string]$StateDirectory,
    [Parameter(Mandatory,ParameterSetName='Install')][string]$ConfigPath,
    [Parameter(Mandatory,ParameterSetName='Rollback')][string]$Backup,
    [Parameter(Mandatory,ParameterSetName='Rollback')][string]$RestoreConfig
)
$ErrorActionPreference = 'Stop'
if ($PSCmdlet.ParameterSetName -eq 'Rollback') {
    $source = (Resolve-Path -LiteralPath $Backup).Path
    $target = (Resolve-Path -LiteralPath $RestoreConfig).Path
    if (!(Test-Path -LiteralPath "$source.sha256")) { throw 'Backup checksum is required' }
    if ((Get-FileHash -LiteralPath $source).Hash -ne (Get-Content -LiteralPath "$source.sha256" -Raw).Trim()) { throw 'Backup checksum mismatch' }
    $temp = "$target.rollback-$([guid]::NewGuid().ToString('N')).tmp"
    $before = "$target.before-rollback-$([guid]::NewGuid().ToString('N')).bak"
    Copy-Item -LiteralPath $source -Destination $temp
    [IO.File]::Replace($temp,$target,$before)
    return
}
$binary = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot 'agent-bridge.exe')).Path
$state = [IO.Path]::GetFullPath($StateDirectory)
$config = (Resolve-Path -LiteralPath $ConfigPath).Path
if (Test-Path -LiteralPath (Join-Path $state 'run.lock')) { throw 'Host has an active or unrecovered run. Resolve it before switching.' }
$registrationBackup = "$config.agent-bridge-$(Get-Date -Format yyyyMMddHHmmss)-$([guid]::NewGuid().ToString('N')).bak"
Copy-Item -LiteralPath $config -Destination $registrationBackup
(Get-FileHash -LiteralPath $registrationBackup).Hash | Set-Content -LiteralPath "$registrationBackup.sha256"
$old = Get-Content -LiteralPath $config -Raw
$registrationEnv = @{}
try {
    if ($HostId -eq 'codex') {
        $lines = $old -split '(?<=\n)'
        $section = ''
        $commandCount = 0
        $argsCount = 0
        $registeredHost = $null
        $registeredState = $null
        $updated = foreach ($line in $lines) {
            if ($line -match '^\s*\[([^\]]+)\]') {
                $section = $matches[1].Trim()
            }
            if ($section -eq 'mcp_servers.agent-bridge.env' -and $line -match '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*("(?:[^"\\]|\\.)*"|''[^'']*'')\s*(?:#.*)?$') {
                $key=$matches[1]
                $literal=$matches[2]
                $value=if($literal.StartsWith("'")){$literal.Substring(1,$literal.Length-2)}else{$literal | ConvertFrom-Json}
                $registrationEnv[$key]=$value
                if($key -eq 'AGENT_BRIDGE_HOST'){$registeredHost=$value}
                if($key -eq 'AGENT_BRIDGE_HOME'){$registeredState=$value}
            }
            if ($section -eq 'mcp_servers.agent-bridge' -and $line -match '^\s*command\s*=') {
                $commandCount++
                "command = $($binary | ConvertTo-Json -Compress)`n"
            } elseif ($section -eq 'mcp_servers.agent-bridge' -and $line -match '^\s*args\s*=') {
                if ($line -notmatch '^\s*args\s*=\s*\[.*\]\s*(?:#.*)?$') { throw 'Multiline args must be migrated manually' }
                $argsCount++
                "args = [`"mcp`"]`n"
            } else { $line }
        }
        if ($commandCount -ne 1 -or $argsCount -ne 1) { throw 'Existing Codex agent-bridge command and args are required' }
        $next = $updated -join ''
        # Keep the registered environment, timeouts, and other settings verbatim.
        if ($registeredHost -ne 'codex' -or $registeredState -ne $state) { throw 'Existing Codex state/host must match' }
    } else {
        $data = $old | ConvertFrom-Json -AsHashtable -Depth 100
        if ($HostId -eq 'opencode') {
            $entry = $data.mcp.'agent-bridge'
            if (!$entry -or $entry.environment.AGENT_BRIDGE_HOME -ne $state -or $entry.environment.AGENT_BRIDGE_HOST -ne $HostId) { throw 'Existing OpenCode state/host must match' }
            $entry.command = @($binary,'mcp')
            $registrationEnv=$entry.environment
        } else {
            $entry = $data.mcpServers.'agent-bridge'
            if (!$entry -or $entry.env.AGENT_BRIDGE_HOME -ne $state -or $entry.env.AGENT_BRIDGE_HOST -notin @('claude','opencode')) { throw 'Existing Claude state/host must match' }
            $entry.command = $binary
            $entry.args = @('mcp')
            $registrationEnv=$entry.env
        }
        $next = $data | ConvertTo-Json -Depth 100
    }
    $start = [Diagnostics.ProcessStartInfo]::new($binary)
    $start.ArgumentList.Add('mcp')
    $start.UseShellExecute=$false
    $start.CreateNoWindow=$true
    $start.RedirectStandardInput=$true
    $start.RedirectStandardOutput=$true
    $start.RedirectStandardError=$true
    foreach($key in $registrationEnv.Keys){$start.Environment[$key]=[string]$registrationEnv[$key]}
    $child=[Diagnostics.Process]::Start($start)
    try {
        $stdout=$child.StandardOutput.ReadToEndAsync()
        $stderr=$child.StandardError.ReadToEndAsync()
        $child.StandardInput.WriteLine('{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}')
        $child.StandardInput.WriteLine('{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}')
        $child.StandardInput.WriteLine('{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"bridge_config","arguments":{"action":"get"}}}')
        $child.StandardInput.Close()
        if(!$child.WaitForExit(20000)){$child.Kill($true);throw 'Native handshake timed out'}
        if($child.ExitCode -ne 0){throw 'Native handshake process failed'}
        $answers=$stdout.GetAwaiter().GetResult().Split("`n",[StringSplitOptions]::RemoveEmptyEntries) | ForEach-Object {$_ | ConvertFrom-Json}
        $init=$answers | Where-Object id -eq 1
        $tools=$answers | Where-Object id -eq 2
        $view=$answers | Where-Object id -eq 3
        if($init.result.serverInfo.name -ne 'agent-bridge' -or $init.result.serverInfo.version -notlike '0.6.*' -or $tools.result.tools.Count -ne 7 -or $view.result.isError){throw 'Native handshake or tools check failed'}
        $actual=$view.result.content[0].text | ConvertFrom-Json
        if($actual.host -ne $registrationEnv.AGENT_BRIDGE_HOST -or [IO.Path]::GetFullPath($actual.bridgeHome) -ne $state){throw 'Native host or state mismatch'}
    }finally{$child.Dispose()}
    $temp = "$config.native-$([guid]::NewGuid().ToString('N')).tmp"
    [IO.File]::WriteAllText($temp,$next,[Text.UTF8Encoding]::new($false))
    if ((Get-FileHash -LiteralPath $config).Hash -ne (Get-FileHash -LiteralPath $registrationBackup).Hash) { throw 'Host configuration changed during migration' }
    [IO.File]::Replace($temp,$config,"$registrationBackup.replaced")
    Write-Output $registrationBackup
} catch {
    throw
}
