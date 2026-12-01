$ErrorActionPreference = "Stop"

$RootDir = Split-Path -Parent $PSScriptRoot
$BridgeDir = Join-Path $RootDir "bridge"
$EnvFile = Join-Path $BridgeDir ".env"
$DistEntry = Join-Path $BridgeDir "dist\index.js"

$NodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $NodeCmd) {
  Write-Error "Node.js (>= 22.12.0) was not found in PATH."
  exit 1
}

$NodeMajor = [int]((& node -p "process.versions.node.split('.')[0]").Trim())
if ($NodeMajor -lt 22) {
  Write-Error "Node.js >= 22.12.0 is required. Current: $(& node -v)"
  exit 1
}

if (-not (Test-Path $EnvFile)) {
  Write-Error "Missing bridge\.env. Run 'npm run gen-secrets' and save the template to $EnvFile first."
  exit 1
}

if (-not (Test-Path $DistEntry)) {
  Write-Host "[bridge] Building bridge/dist..."
  & npm run build --prefix $RootDir
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

Write-Host "[bridge] Starting Desktop Commander Cloudflare Bridge..."
Set-Location $BridgeDir
& $NodeCmd.Source $DistEntry
exit $LASTEXITCODE
