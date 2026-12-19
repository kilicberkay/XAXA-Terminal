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
        Where-Object { $_.Name -match '^\d+(\.\d+){3}$' } |
        Sort-Object -Property { [version]$_.Name } -Descending |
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
$md5 = ''
try {
  $head = Invoke-WebRequest -Uri $url -Method Head -UseBasicParsing
  $md5 = [string](@($head.Headers['Content-MD5'])[0])
} catch {}
for ($attempt = 1; $attempt -le 3; $attempt++) {
  try {
    Invoke-WebRequest -Uri $url -OutFile $zip -UseBasicParsing
    break
  } catch {
    if ($attempt -eq 3) { throw }
    Start-Sleep -Seconds $attempt
  }
}
if ($md5) {
  $stream = [System.IO.File]::OpenRead($zip)
  try {
    $alg = [System.Security.Cryptography.MD5]::Create()
    try { $actual = [Convert]::ToBase64String($alg.ComputeHash($stream)) } finally { $alg.Dispose() }
  } finally { $stream.Dispose() }
  if ($actual -cne $md5) {
    Remove-Item -LiteralPath $zip -Force
    throw "edgedriver_win64.zip checksum mismatch (expected $md5, got $actual)."
  }
}
Add-Type -AssemblyName System.IO.Compression.FileSystem
$stage = Join-Path ([System.IO.Path]::GetTempPath()) ("xaxa-edgedriver-" + [Guid]::NewGuid().ToString('N'))
try {
  New-Item -ItemType Directory -Path $stage | Out-Null
  $stageFull = [System.IO.Path]::GetFullPath($stage)
  $stagePrefix = $stageFull + [System.IO.Path]::DirectorySeparatorChar
  $archive = [System.IO.Compression.ZipFile]::OpenRead($zip)
  try {
    foreach ($entry in $archive.Entries) {
      $rel = $entry.FullName -replace '\\', '/'
      # Reject absolute paths, drive/ADS paths and parent traversal before writing anything.
      if ([string]::IsNullOrWhiteSpace($rel) -or $rel.StartsWith('/') -or $rel.IndexOf(':') -ge 0 -or $rel.IndexOf([char]0) -ge 0 -or (@($rel -split '/') -contains '..')) {
        throw "Unsafe archive entry: $($entry.FullName)"
      }
      $fileRel = if ([string]::IsNullOrEmpty($entry.Name)) { $rel.TrimEnd('/') } else { $rel }
      $dest = [System.IO.Path]::GetFullPath((Join-Path $stage ($fileRel -replace '/', '\')))
      if (-not $dest.StartsWith($stagePrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "Archive entry escapes the target directory: $($entry.FullName)"
      }
      if ([string]::IsNullOrEmpty($entry.Name)) {
        [System.IO.Directory]::CreateDirectory($dest) | Out-Null
      } else {
        [System.IO.Directory]::CreateDirectory([System.IO.Path]::GetDirectoryName($dest)) | Out-Null
        [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $dest, $true)
      }
    }
  } finally {
    $archive.Dispose()
  }
  $drivers = @(Get-ChildItem -LiteralPath $stage -Filter 'msedgedriver.exe' -Recurse -File)
  if ($drivers.Count -ne 1) { throw "Expected exactly one msedgedriver.exe in the downloaded archive, found $($drivers.Count)." }
  $driver = $drivers[0].FullName
  $extraBinaries = @(Get-ChildItem -LiteralPath $stage -Recurse -File | Where-Object {
    $_.FullName -ne $driver -and $_.Extension -match '^\.(exe|dll|sys|com|scr|ocx|cpl|drv)$'
  })
  if ($extraBinaries.Count -gt 0) {
    throw "Unexpected executable files in the downloaded archive: $(($extraBinaries | ForEach-Object { $_.Name }) -join ', ')"
  }
  $sig = Get-AuthenticodeSignature -LiteralPath $driver
  if ([string]$sig.Status -ne 'Valid' -or -not $sig.SignerCertificate -or $sig.SignerCertificate.Subject -notmatch '(^|, )O=Microsoft Corporation(,|$)') {
    throw "msedgedriver.exe is not validly signed by Microsoft (status: $($sig.Status))."
  }
  # Leave only the verified driver in a clean directory; never expose other archive files.
  $driverDir = Join-Path $OutDir 'driver'
  if (Test-Path -LiteralPath $driverDir) { Remove-Item -LiteralPath $driverDir -Recurse -Force }
  New-Item -ItemType Directory -Path $driverDir | Out-Null
  $finalDriver = Join-Path $driverDir 'msedgedriver.exe'
  Copy-Item -LiteralPath $driver -Destination $finalDriver
  Remove-Item -LiteralPath $zip -Force -ErrorAction SilentlyContinue
} finally {
  Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue
}
$env:XAXA_E2E_NATIVE_DRIVER = $finalDriver
if ($env:GITHUB_ENV) {
  [System.IO.File]::AppendAllText($env:GITHUB_ENV, "XAXA_E2E_NATIVE_DRIVER=$finalDriver`n", (New-Object System.Text.UTF8Encoding($false)))
}
Write-Host "msedgedriver: $finalDriver"
