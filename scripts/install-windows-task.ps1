param(
  [switch]$Uninstall,
  [string]$TaskName = "DC-Cloudflare-Bridge"
)

$ErrorActionPreference = "Stop"

if ($Uninstall) {
  $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if ($existing) {
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Host "Removed scheduled task '$TaskName'."
  } else {
    Write-Host "Scheduled task '$TaskName' does not exist."
  }
  exit 0
}

$RootDir = Split-Path -Parent $PSScriptRoot
$BridgeDir = Join-Path $RootDir "bridge"
$EnvFile = Join-Path $BridgeDir ".env"
$DistEntry = Join-Path $BridgeDir "dist\index.js"

if (-not (Test-Path $EnvFile)) {
  Write-Error "Missing bridge\.env. Create $EnvFile before installing the scheduled task."
  exit 1
}

if (-not (Test-Path $DistEntry)) {
  Write-Host "[setup] Building bridge/dist..."
  & npm run build --prefix $RootDir
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

$NodePath = (Get-Command node -ErrorAction Stop).Source
$Action = New-ScheduledTaskAction `
  -Execute $NodePath `
  -Argument "`"$DistEntry`"" `
  -WorkingDirectory $BridgeDir

$Trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$Settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -StartWhenAvailable `
  -RestartCount 999 `
  -RestartInterval (New-TimeSpan -Minutes 1) `
  -ExecutionTimeLimit ([TimeSpan]::Zero)

Register-ScheduledTask `
  -TaskName $TaskName `
  -Action $Action `
  -Trigger $Trigger `
  -Settings $Settings `
  -Description "Desktop Commander Cloudflare Bridge" `
  -Force | Out-Null

Start-ScheduledTask -TaskName $TaskName
Write-Host "Installed and started scheduled task '$TaskName' ($NodePath $DistEntry)."
