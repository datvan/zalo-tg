# Compatibility entry point; one launcher owns startup and recovery.
& (Join-Path $PSScriptRoot 'run-watchdog-pm2-hidden.ps1')
exit $LASTEXITCODE
