# WCORE - registers the daily database backup task, as it runs on the main checkout.
# Runs backup-db-invisible.vbs at 19:50 (the PC is usually on) and 3 minutes after logon.
# Must be run as Administrator for Register-ScheduledTask

$ErrorActionPreference = "Stop"

$taskName = "WCORE_DB_Backup"
$scriptPath = Join-Path $PSScriptRoot "backup-db-invisible.vbs"

if (-not (Test-Path -LiteralPath $scriptPath)) {
    Write-Error "Backup script not found: $scriptPath"
    exit 1
}

# The wrapper loads the gitignored scripts/.env.backup at task runtime. The
# database URL is never persisted in the scheduled task action or task XML.
$action = New-ScheduledTaskAction -Execute "wscript.exe" -Argument "`"$scriptPath`""
$daily = New-ScheduledTaskTrigger -Daily -At 19:50
$logon = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$logon.Delay = "PT3M"
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew

Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $daily, $logon -Principal $principal -Settings $settings -Description "Daily WCORE production database backup (7-day rotation)" -Force

Write-Host "Task $taskName registered: 19:50 daily and after logon ($scriptPath)."
