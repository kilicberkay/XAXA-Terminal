# Installs and registers a GitHub Actions self-hosted runner on the Windows 11 test VM.
# Run from an elevated PowerShell. Tokens are passed at runtime and never stored in the repo.
# Example:
#   .\packaging\windows\setup-runner.ps1 `
#     -RepoUrl https://github.com/kilicberkay/XAXA-Terminal `
#     -Token <registration-token> -Name xaxa-win11 -Labels xaxa-vm
param(
  [Parameter(Mandatory = $true)][string]$RepoUrl,
  [Parameter(Mandatory = $true)][string]$Token,
  [string]$Name = $env:COMPUTERNAME,
  [string]$RunnerDir = 'C:\actions-runner',
  [string]$Labels = 'xaxa-vm'
)
$ErrorActionPreference = 'Stop'
$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw 'Run this script from an elevated (Administrator) PowerShell.'
}
New-Item -ItemType Directory -Force -Path $RunnerDir | Out-Null
Set-Location $RunnerDir

Write-Host 'Resolving latest actions/runner release...'
$release = Invoke-RestMethod -Uri 'https://api.github.com/repos/actions/runner/releases/latest' -Headers @{ 'User-Agent' = 'xaxa-terminal-setup' }
$asset = $release.assets | Where-Object { $_.name -like 'actions-runner-win-x64-*.zip' } | Select-Object -First 1
if (-not $asset) { throw 'actions-runner win-x64 asset was not found.' }
$zip = Join-Path $RunnerDir $asset.name
$digest = [regex]::Match([string]$asset.digest, '^sha256:([0-9a-fA-F]{64})$')
if (-not $digest.Success) { throw "actions/runner asset $($asset.name) has no SHA-256 digest; refusing to extract." }
$expected = $digest.Groups[1].Value.ToLowerInvariant()
if (-not (Test-Path -LiteralPath $zip)) {
  Write-Host "Downloading $($asset.name)..."
  Invoke-WebRequest -Uri $asset.browser_download_url -OutFile $zip -UseBasicParsing
}
$actual = (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash.ToLowerInvariant()
if ($actual -ne $expected) {
  Remove-Item -LiteralPath $zip -Force
  throw "SHA-256 mismatch for $($asset.name): expected $expected, got $actual."
}
Expand-Archive -LiteralPath $zip -DestinationPath $RunnerDir -Force

$config = Join-Path $RunnerDir 'config.cmd'
if (-not (Test-Path -LiteralPath $config)) { throw 'config.cmd was not found after extraction.' }
$allLabels = "self-hosted,windows,x64,$Labels"
# --runasservice registers the runner as a Windows service so it survives reboots and VM snapshots.
& $config --unattended --replace --runasservice --url $RepoUrl --token $Token --name $Name --labels $allLabels --work '_work'
if ($LASTEXITCODE -ne 0) { throw "Runner configuration/service install failed ($LASTEXITCODE)." }
Write-Host "Runner '$Name' labels: $allLabels. Verify it is Idle under Settings -> Actions -> Runners."
