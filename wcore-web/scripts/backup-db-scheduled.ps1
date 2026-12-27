# WCORE DB Backup — scheduled task wrapper
# Sets DATABASE_URL and runs the Prisma backup script from apps/api

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$projectDir = Split-Path -Parent $scriptDir

# Load DATABASE_URL from the environment or scripts/.env.backup (gitignored)
$envFile = Join-Path $scriptDir ".env.backup"
if (-not $env:DATABASE_URL -and $env:BACKUP_DATABASE_URL) {
    $env:DATABASE_URL = $env:BACKUP_DATABASE_URL
}
if (Test-Path $envFile) {
    Get-Content $envFile | ForEach-Object {
        if (-not $env:DATABASE_URL -and $_ -match '^\s*BACKUP_DATABASE_URL\s*=\s*(.+?)\s*$') {
            $env:DATABASE_URL = $matches[1].Trim('"').Trim("'")
        } elseif (-not $env:DATABASE_URL -and $_ -match '^\s*DATABASE_URL\s*=\s*(.+?)\s*$') {
            $env:DATABASE_URL = $matches[1].Trim('"').Trim("'")
        }
    }
}

# The task runs without a window: keep the output, and say so when it fails.
$logFile = Join-Path $projectDir "backups\backup-last.log"
New-Item -ItemType Directory -Force (Split-Path -Parent $logFile) | Out-Null

# The alert text is fixed on purpose, error messages can carry the database host.
function Send-Alert {
    $ntfy = "D:\ProjetIA\tools\ntfy\send.mjs"
    if (Test-Path $ntfy) {
        & node $ntfy --project wcoreRoot --title "WCORE : sauvegarde en echec" --message "La sauvegarde de la base a echoue. Voir le journal local."
    }
}

if (-not $env:DATABASE_URL) {
    "DATABASE_URL not set" | Out-File $logFile
    Send-Alert
    Write-Error "DATABASE_URL not set. Create scripts/.env.backup with line: DATABASE_URL=postgresql://..."
    exit 2
}

# Run from apps/api where @prisma/client is installed.
Set-Location "$projectDir\apps\api"
# If node cannot be started, $LASTEXITCODE stays empty: that is a failure, not a success.
$global:LASTEXITCODE = $null
& node backup-db.cjs 2>&1 | ForEach-Object { "$_" } | Tee-Object -FilePath $logFile
$code = $LASTEXITCODE
if ($null -eq $code) {
    $code = 1
    "node could not be started" | Out-File $logFile -Append
}

if ($code -ne 0) {
    Send-Alert
    Write-Error "Backup failed with exit code $code"
    exit $code
}
