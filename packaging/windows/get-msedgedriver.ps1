# Resolves the Microsoft Edge WebDriver matching the installed WebView2 runtime and downloads it.
# Used by the Windows self-hosted UI e2e workflow. Requires no repository secrets.
# Usage: get-msedgedriver.ps1 [-OutDir <dir>] [-Version <a.b.c.d>]
param(
  [string]$OutDir = (Join-Path $env:RUNNER_TEMP 'msedgedriver'),
  [string]$Version = ''
)
$ErrorActionPreference = 'Stop'
if ($env:XAXA_E2E_NATIVE_DRIVER -and (Test-Path -LiteralPath $env:XAXA_E2E_NATIVE_DRIVER)) {
  Write-Host "Using existing XAXA_E2E_NATIVE_DRIVER=$env:XAXA_E2E_NATIVE_DRIVER"
  exit 0
}
if (-not $Version) {
  $keys = @(
    'HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}',
    'HKLM:\SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}',
    'HKCU:\Software\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'
  )
  foreach ($key in $keys) {
    try {
      $item = Get-ItemProperty -Path $key -ErrorAction Stop
      if ($item.pv) { $Version = [string]$item.pv; break }
    } catch {}
  }
}
if (-not $Version) {
  $roots = @(
    (Join-Path ${env:ProgramFiles(x86)} 'Microsoft\EdgeWebView\Application'),
    (Join-Path $env:ProgramFiles 'Microsoft\EdgeWebView\Application'),
    (Join-Path $env:LOCALAPPDATA 'Microsoft\EdgeWebView\Application')
  )
  foreach ($root in $roots) {
    if (Test-Path -LiteralPath $root) {
      $candidate = Get-ChildItem -LiteralPath $root -Directory -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -match '^\d+\.' } |
        Sort-Object Name -Descending |
        Select-Object -First 1
      if ($candidate) { $Version = $candidate.Name; break }
    }
  }
}
if (-not $Version -or $Version -notmatch '^\d+\.\d+\.\d+\.\d+$') {
  throw 'WebView2 runtime version was not found; install the WebView2 Evergreen Runtime or pass -Version.'
}
Write-Host "WebView2 runtime version: $Version"
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$zip = Join-Path $OutDir 'edgedriver_win64.zip'
$url = "https://msedgedriver.microsoft.com/$Version/edgedriver_win64.zip"
for ($attempt = 1; $attempt -le 3; $attempt++) {
  try {
    Invoke-WebRequest -Uri $url -OutFile $zip -UseBasicParsing
    break
  } catch {
    if ($attempt -eq 3) { throw }
    Start-Sleep -Seconds $attempt
  }
}
Expand-Archive -LiteralPath $zip -DestinationPath $OutDir -Force
$driver = Get-ChildItem -LiteralPath $OutDir -Filter 'msedgedriver.exe' -Recurse |
  Select-Object -First 1 -ExpandProperty FullName
if (-not $driver) { throw 'msedgedriver.exe was not found in the downloaded archive.' }
$env:XAXA_E2E_NATIVE_DRIVER = $driver
if ($env:GITHUB_ENV) {
  [System.IO.File]::AppendAllText($env:GITHUB_ENV, "XAXA_E2E_NATIVE_DRIVER=$driver`n", (New-Object System.Text.UTF8Encoding($false)))
}
Write-Host "msedgedriver: $driver"
