$ErrorActionPreference = "Continue"

$projectRoot = Split-Path -Parent $PSScriptRoot
$agentEntry = Join-Path $projectRoot "agent\index.mjs"
$vbsPath = Join-Path $PSScriptRoot "start-daemon-silent.vbs"
$nodeExe = "C:\Program Files\nodejs\node.exe"

Write-Output "[1/3] Stopping the verified local agent..."
& $nodeExe $agentEntry stop
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

Write-Output "[2/4] Launching detached daemon via interactive scheduled task..."
$taskName = "AIOnlineRestartOnce"
& schtasks.exe /Create /TN $taskName /TR "wscript.exe `"$vbsPath`"" /SC ONCE /ST 00:00 /IT /F | Out-Null
& schtasks.exe /Run /TN $taskName | Out-Null
Start-Sleep -Seconds 6
& schtasks.exe /Delete /TN $taskName /F | Out-Null

Write-Output "[3/4] Checking daemon status:"
& $nodeExe $agentEntry status
