# Packs a release build into an unsigned MSIX for the Microsoft Store, which signs it.
# First: npm run tauri build -- --no-bundle
# Name, Publisher and PublisherDisplay are the product identity in Partner Center. They are public: every package carries them.
param(
  [string]$Name = 'XAXASoftware.XAXATerminal',
  [string]$Publisher = 'CN=C70B7746-CC48-4EE5-91AD-7A39F79673AC',
  [string]$PublisherDisplay = 'XAXA Software',
  [string]$BinDir = 'src-tauri/target/release',
  [string]$OutDir = 'src-tauri/target/release/bundle/msix'
)
$ErrorActionPreference = 'Stop'
$root = Resolve-Path (Join-Path $PSScriptRoot '../..')
Set-Location $root

$version = (Get-Content package.json -Raw | ConvertFrom-Json).version
if ($version -notmatch '^(\d+)\.(\d+)\.(\d+)$') { throw "Not a release version: $version" }
# The Store rejects a major version of 0 and keeps the fourth number for itself, so 0.9.41 becomes 1.9.41.0.
# The offset stays after 1.0.0 (2.0.0.0), or the package version would go down.
$msixVersion = "$([int]$Matches[1] + 1).$($Matches[2]).$($Matches[3]).0"

$stage = Join-Path $OutDir 'stage'
if (Test-Path $stage) { Remove-Item $stage -Recurse -Force }
New-Item -ItemType Directory -Force -Path "$stage/Assets" | Out-Null
Copy-Item "$BinDir/xaxa-terminal.exe", "$BinDir/xaxa-mcp.exe" $stage
Copy-Item 'src-tauri/windows/conpty/conpty.dll', 'src-tauri/windows/conpty/OpenConsole.exe' $stage
Copy-Item 'src-tauri/windows/conpty/LICENSE' "$stage/conpty-LICENSE.txt"
Copy-Item 'LICENSE' "$stage/LICENSE.txt"
foreach ($f in 'StoreLogo', 'Square44x44Logo', 'Square71x71Logo', 'Square150x150Logo') {
  Copy-Item "src-tauri/icons/$f.png" "$stage/Assets"
}

$manifest = [System.IO.File]::ReadAllText((Resolve-Path 'packaging/msix/AppxManifest.xml'))
$values = @{ NAME = $Name; PUBLISHER = $Publisher; PUBLISHER_DISPLAY = $PublisherDisplay; VERSION = $msixVersion }
foreach ($k in $values.Keys) {
  $manifest = $manifest.Replace("@$k@", [System.Security.SecurityElement]::Escape($values[$k]))
}
if ($manifest -match '@[A-Z_]+@') { throw "Unfilled placeholder left: $($Matches[0])" }
[System.IO.File]::WriteAllText("$((Resolve-Path $stage).Path)/AppxManifest.xml", $manifest)

$makeappx = Get-ChildItem "${env:ProgramFiles(x86)}/Windows Kits/10/bin/10.*/x64/makeappx.exe" |
  Sort-Object { [version]$_.Directory.Parent.Name } | Select-Object -Last 1
if (-not $makeappx) { throw 'makeappx.exe not found: install the Windows SDK.' }
$msix = Join-Path $OutDir "XAXA.Terminal_${version}_x64.msix"
& $makeappx.FullName pack /o /d $stage /p $msix | Out-Host
if ($LASTEXITCODE -ne 0) { throw "makeappx failed ($LASTEXITCODE)." }
Write-Output $msix
