[CmdletBinding()]
param(
    [string]$Cargo = 'cargo',
    [ValidateSet('release','debug')][string]$Profile='release',
    [string]$Output,
    [switch]$Offline
)
$ErrorActionPreference='Stop'
$root=$PSScriptRoot
$buildArgs=@('build','--locked')
if($Profile -eq 'release'){$buildArgs+='--release'}
if($Offline){$buildArgs+='--offline'}
function Build-NativeCrate([string]$Path){
    Push-Location -LiteralPath $Path
    try{
        & $Cargo @buildArgs | Out-Host
        if($LASTEXITCODE -ne 0){throw "Cargo build failed at $Path"}
        $metadata=& $Cargo metadata --no-deps --format-version 1 --locked | ConvertFrom-Json
        if($LASTEXITCODE -ne 0){throw 'Cargo metadata failed'}
        Join-Path $metadata.target_directory $Profile
    }finally{Pop-Location}
}
$coreTarget=Build-NativeCrate (Join-Path $root 'core')
$desktopTarget=Build-NativeCrate $root
if(!$Output){$Output=Join-Path $root "target/portable-$([DateTime]::Now.ToString('yyyyMMdd-HHmmss'))"}
& (Join-Path $root 'package.ps1') -CoreExe (Join-Path $coreTarget 'agent-bridge.exe') -DesktopExe (Join-Path $desktopTarget 'aqr-desktop.exe') -Destination $Output
