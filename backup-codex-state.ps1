<#
.SYNOPSIS
  Back up the Codex-side Agent Bridge state (config, ledger, runs, logs) with a hash manifest.

.DESCRIPTION
  Copies the bridge home to backups\codex-state-<timestamp>\ and writes manifest.json
  with path, size, mtime and SHA256 for every copied file. Read-only with respect to
  the source. Safe to run while a run is in progress; the manifest records that fact.

.EXAMPLE
  .\backup-codex-state.ps1
  .\backup-codex-state.ps1 -StateDir C:\Users\me\.codex\agent-bridge -OutRoot D:\backups
#>
[CmdletBinding()]
param(
  [string]$StateDir = (Join-Path $env:USERPROFILE '.codex\agent-bridge'),
  [string]$OutRoot = (Join-Path $PSScriptRoot 'backups')
)

$ErrorActionPreference = 'Stop'
if (-not (Test-Path $StateDir)) { throw "State directory not found: $StateDir" }

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$dest = Join-Path $OutRoot "codex-state-$stamp"
New-Item -ItemType Directory -Force -Path $dest | Out-Null

$topLevel = @('config.json', 'state.json', 'ledger.jsonl', 'run.lock')
foreach ($name in $topLevel) {
  $file = Join-Path $StateDir $name
  if (Test-Path $file) { Copy-Item $file -Destination $dest -Force }
}
foreach ($name in @('runs', 'logs')) {
  $dir = Join-Path $StateDir $name
  if (Test-Path $dir) { Copy-Item $dir -Destination $dest -Recurse -Force }
}

$running = @()
if (Test-Path (Join-Path $StateDir 'runs')) {
  foreach ($dir in Get-ChildItem (Join-Path $StateDir 'runs') -Directory) {
    $runFile = Join-Path $dir.FullName 'run.json'
    if (-not (Test-Path $runFile)) { continue }
    try {
      $run = Get-Content $runFile -Raw -Encoding UTF8 | ConvertFrom-Json
      if ($run.status -in @('running', 'queued')) { $running += $run.id }
    } catch { }
  }
}

$files = @()
Get-ChildItem $dest -Recurse -File | Sort-Object FullName | ForEach-Object {
  $relative = $_.FullName.Substring($dest.Length + 1).Replace('\', '/')
  $hash = $null
  if ($_.Length -le 50MB) { $hash = (Get-FileHash $_.FullName -Algorithm SHA256).Hash }
  $files += [pscustomobject][ordered]@{
    path = $relative
    bytes = $_.Length
    mtime = $_.LastWriteTime.ToString('o')
    sha256 = $hash
  }
}

$manifest = [ordered]@{
  schema = 'agent-bridge-state-backup/v1'
  createdAt = (Get-Date).ToString('o')
  source = $StateDir
  snapshotRunningRuns = $running
  note = 'Copied from a live state directory. A run listed in snapshotRunningRuns was still in progress and may be incomplete.'
  totalBytes = ($files | Measure-Object -Property bytes -Sum).Sum
  fileCount = $files.Count
  files = $files
}

$manifestPath = Join-Path $dest 'manifest.json'
$json = $manifest | ConvertTo-Json -Depth 6
[IO.File]::WriteAllText($manifestPath, $json, (New-Object Text.UTF8Encoding($false)))

Write-Host "Backup:   $dest"
Write-Host "Files:    $($manifest.fileCount)  ($([math]::Round($manifest.totalBytes / 1MB, 2)) MB)"
Write-Host "Running:  $(if ($running.Count -eq 0) { 'none at snapshot time' } else { $running -join ', ' })"
Write-Host "Manifest: $manifestPath"
