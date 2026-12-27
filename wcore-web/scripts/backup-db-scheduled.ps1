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

if (-not $env:DATABASE_URL) {
    Write-Error "DATABASE_URL not set. Create scripts/.env.backup with line: DATABASE_URL=postgresql://..."
    exit 2
}

# Run from apps/api where @prisma/client is installed.
Set-Location "$projectDir\apps\api"
# The task runs without a window: keep the output, and say so when it fails.
# The alert text is fixed on purpose, error messages can carry the database host.
New-Item -ItemType Directory -Force "$projectDir\backups" | Out-Null
& node backup-db.cjs 2>&1 | ForEach-Object { "$_" } | Tee-Object -FilePath "$projectDir\backups\backup-last.log"
$code = $LASTEXITCODE

if ($code -ne 0) {
    $ntfy = "D:\ProjetIA\tools\ntfy\send.mjs"
    if (Test-Path $ntfy) {
        & node $ntfy --project wcoreRoot --title "WCORE : sauvegarde en echec" --message "La sauvegarde de la base a echoue. Voir le journal local."
    }
    Write-Error "Backup failed with exit code $code"
    exit $code
}
