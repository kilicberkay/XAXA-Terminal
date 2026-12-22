# Measures the XAXA Terminal process tree on Windows (app + WebView2 children).
# Windows has no /proc/smaps, so memory is reported as PrivateMemorySize64 and WorkingSet64
# from Get-Process for the app and its WebView2 child processes.
#
# Usage:
#   measure-resources.ps1 -AppPath .\xaxa-terminal.exe -HoldSeconds 30 -OutFile idle.json
#   measure-resources.ps1 -ProcessName xaxa-terminal -DurationSec 60 -OutFile live.json
#   measure-resources.ps1 -AppPath .\xaxa-terminal.exe -Command "node --test e2e-ui/windows.runner.mjs" -OutFile run.json
#
# On Windows, Tauri/WebView2 app dirs come from Known Folder API and are not isolated by
# environment variables: run this only on a throwaway test VM / runner.
param(
  [string]$AppPath = '',
  [string]$ProcessName = 'xaxa-terminal',
  [int]$HoldSeconds = 20,
  [int]$DurationSec = 0,
  [int]$TimeoutSec = 1800,
  [int]$IntervalMs = 500,
  [string]$Command = '',
  [string]$OutFile = ''
)
$ErrorActionPreference = 'Stop'
$interval = [Math]::Max(100, $IntervalMs)
$samples = New-Object System.Collections.ArrayList
$meta = @{ startedAt = (Get-Date).ToString('o'); intervalMs = $interval; mode = ''; host = $env:COMPUTERNAME }

function Get-TreeProcesses([string]$name, [int]$rootPid) {
  $all = Get-CimInstance Win32_Process
  $children = @{}
  foreach ($p in $all) {
    $ppid = [int]$p.ParentProcessId
    if (-not $children.ContainsKey($ppid)) { $children[$ppid] = @() }
    $children[$ppid] += [int]$p.ProcessId
  }
  $roots = @()
  if ($rootPid -gt 0) {
    if ($all | Where-Object { [int]$_.ProcessId -eq $rootPid }) { $roots += $rootPid }
  } else {
    foreach ($p in $all) {
      if ($p.Name -and $p.Name.ToLowerInvariant() -like "$($name.ToLowerInvariant())*") { $roots += [int]$p.ProcessId }
    }
  }
  $seen = @{}
  $queue = New-Object System.Collections.Queue
  foreach ($r in $roots) { $queue.Enqueue($r) }
  while ($queue.Count -gt 0) {
    $id = [int]$queue.Dequeue()
    if ($seen.ContainsKey($id)) { continue }
    $seen[$id] = $true
    if ($children.ContainsKey($id)) { foreach ($c in $children[$id]) { $queue.Enqueue($c) } }
  }
  return @($seen.Keys)
}

function New-Sample([int]$rootPid) {
  $pids = Get-TreeProcesses $ProcessName $rootPid
  $apps = @()
  $totalPrivate = 0.0
  $totalWorking = 0.0
  $totalThreads = 0
  $totalHandles = 0
  foreach ($id in $pids) {
    try {
      $p = Get-Process -Id $id -ErrorAction Stop
      $kind = 'child'
      if ($rootPid -gt 0 -and $id -eq $rootPid) { $kind = 'app' }
      elseif ($p.ProcessName -like '*webview*' -or $p.ProcessName -like '*msedge*') { $kind = 'webview' }
      $entry = [pscustomobject]@{
        pid = $id
        name = $p.ProcessName
        kind = $kind
        privateMB = [Math]::Round($p.PrivateMemorySize64 / 1MB, 2)
        workingSetMB = [Math]::Round($p.WorkingSet64 / 1MB, 2)
        threads = $p.Threads.Count
        handles = $p.HandleCount
        cpuSec = if ($p.TotalProcessorTime) { [Math]::Round($p.TotalProcessorTime.TotalSeconds, 2) } else { 0 }
      }
      $apps += $entry
      $totalPrivate += $entry.privateMB
      $totalWorking += $entry.workingSetMB
      $totalThreads += [int]$entry.threads
      $totalHandles += [int]$entry.handles
    } catch {}
  }
  return [pscustomobject]@{
    t = (Get-Date).ToString('o')
    processes = $apps
    total = [pscustomobject]@{
      count = $apps.Count
      privateMB = [Math]::Round($totalPrivate, 2)
      workingSetMB = [Math]::Round($totalWorking, 2)
      threads = $totalThreads
      handles = $totalHandles
    }
  }
}

function Add-Sample([int]$rootPid) {
  $s = New-Sample $rootPid
  [void]$samples.Add($s)
  return $s
}

function Write-Result($extra) {
  $initial = $null
  $last = $null
  $peakPrivate = 0.0
  $peakWorking = 0.0
  foreach ($s in $samples) {
    if ($null -eq $initial -and $s.total.count -gt 0) { $initial = $s }
    if ($s.total.count -gt 0) {
      $last = $s
      if ($s.total.privateMB -gt $peakPrivate) { $peakPrivate = $s.total.privateMB }
      if ($s.total.workingSetMB -gt $peakWorking) { $peakWorking = $s.total.workingSetMB }
    }
  }
  $summary = [pscustomobject]@{
    samples = $samples.Count
    initialPrivateMB = if ($initial) { $initial.total.privateMB } else { $null }
    lastPrivateMB = if ($last) { $last.total.privateMB } else { $null }
    peakPrivateMB = $peakPrivate
    initialWorkingSetMB = if ($initial) { $initial.total.workingSetMB } else { $null }
    lastWorkingSetMB = if ($last) { $last.total.workingSetMB } else { $null }
    peakWorkingSetMB = $peakWorking
    growthPrivateMB = if ($initial -and $last) { [Math]::Round($last.total.privateMB - $initial.total.privateMB, 2) } else { $null }
    growthWorkingSetMB = if ($initial -and $last) { [Math]::Round($last.total.workingSetMB - $initial.total.workingSetMB, 2) } else { $null }
  }
  $result = [pscustomobject]@{ meta = $meta; summary = $summary; extra = $extra; series = $samples }
  $json = $result | ConvertTo-Json -Depth 8
  if ($OutFile) {
    $dir = Split-Path -Parent $OutFile
    if ($dir) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
    [System.IO.File]::WriteAllText($OutFile, $json, (New-Object System.Text.UTF8Encoding($false)))
  }
  Write-Output $json
}

$rootPid = 0
$started = Get-Date
$failed = $false

if ($Command) {
  $meta.mode = 'command'
  $shell = if (Get-Command pwsh -ErrorAction SilentlyContinue) { 'pwsh' } else { 'powershell' }
  # Encode the command so paths/arguments with spaces or quotes reach the child PowerShell intact.
  $encoded = [Convert]::ToBase64String([System.Text.Encoding]::Unicode.GetBytes($Command))
  $proc = Start-Process -FilePath $shell -ArgumentList @('-NoProfile', '-EncodedCommand', $encoded) -PassThru -NoNewWindow
  $null = $proc.Handle # Windows PowerShell leaves ExitCode empty without it
  $timeoutSeconds = if ($DurationSec -gt 0) { $DurationSec } else { $TimeoutSec }
  $end = $started.AddSeconds($timeoutSeconds)
  while (-not $proc.HasExited -and (Get-Date) -lt $end) {
    [void](Add-Sample 0)
    Start-Sleep -Milliseconds $interval
    $proc.Refresh()
  }
  if (-not $proc.HasExited) {
    Write-Warning "Command timed out after $timeoutSeconds s; stopping its process tree."
    try { & taskkill /PID $proc.Id /T /F *> $null } catch {}
    try { $proc.Kill() } catch {}
    $failed = $true
  } else {
    $proc.Refresh()
    if ($proc.ExitCode -ne 0) { $failed = $true }
  }
  Write-Result @{ exitCode = $proc.ExitCode; failed = $failed }
  if ($failed) { exit 1 }
  exit 0
}

if ($AppPath) {
  $meta.mode = 'launch'
  $resolved = (Resolve-Path -LiteralPath $AppPath).Path
  $proc = Start-Process -FilePath $resolved -PassThru
  $rootPid = $proc.Id
  Start-Sleep -Seconds 2
  $seconds = if ($DurationSec -gt 0) { $DurationSec } else { $HoldSeconds }
  $end = (Get-Date).AddSeconds($seconds)
  while ((Get-Date) -lt $end) {
    $s = Add-Sample $rootPid
    if ($s.total.count -eq 0) {
      try { $proc.Refresh() } catch {}
      if ($proc.HasExited) {
        $failed = $true
        break
      }
    }
    Start-Sleep -Milliseconds $interval
  }
  $stillAlive = $false
  try { $proc.Refresh(); $stillAlive = -not $proc.HasExited } catch {}
  if ($stillAlive) {
    [void]$proc.CloseMainWindow()
    if (-not $proc.WaitForExit(5000)) { try { $proc.Kill() } catch {} }
  }
  Write-Result @{ aliveAtEnd = $stillAlive; failed = $failed }
  if ($failed) { exit 1 }
  exit 0
}

$meta.mode = 'attach'
$seconds = if ($DurationSec -gt 0) { $DurationSec } else { $HoldSeconds }
$end = (Get-Date).AddSeconds($seconds)
$missing = 0
while ((Get-Date) -lt $end) {
  $s = Add-Sample 0
  if ($s.total.count -eq 0) { $missing++ } else { $missing = 0 }
  if ($missing -ge [Math]::Max(5, [int](10000 / $interval))) { break }
  Start-Sleep -Milliseconds $interval
}
Write-Result @{ note = "attached to process name $ProcessName" }
