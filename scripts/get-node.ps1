# Fetch a portable Node.js build into .node next to the project.
# No admin rights, no installer, nothing outside this folder.
$ErrorActionPreference = 'Stop'
try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 } catch { }

$root = Split-Path -Parent $PSScriptRoot
$base = 'https://nodejs.org/dist/latest-v22.x/'

$listing = (Invoke-WebRequest -Uri $base -UseBasicParsing).Content
$name = ([regex]'node-v[\d.]+-win-x64\.zip').Match($listing).Value
if (-not $name) {
  Write-Host 'nodejs.org did not list a win-x64 build'
  exit 1
}

$zip = Join-Path $root 'node.zip'
$tmp = Join-Path $root '.node-tmp'
Write-Host ("Downloading " + $name)
Invoke-WebRequest -Uri ($base + $name) -OutFile $zip -UseBasicParsing

if (Test-Path $tmp) { Remove-Item $tmp -Recurse -Force }
Expand-Archive -Path $zip -DestinationPath $tmp -Force

$inner = Get-ChildItem $tmp -Directory | Where-Object { $_.Name -like 'node-*-win-x64' } | Select-Object -First 1
if (-not $inner) {
  Write-Host 'unexpected archive layout'
  exit 1
}

$target = Join-Path $root '.node'
if (Test-Path $target) { Remove-Item $target -Recurse -Force }
Move-Item $inner.FullName $target
Remove-Item $zip -Force
Remove-Item $tmp -Recurse -Force

if (-not (Test-Path (Join-Path $target 'node.exe'))) {
  Write-Host 'node.exe missing after unpacking'
  exit 1
}
Write-Host 'Node is ready'
