$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$result = Join-Path $root 'data\startup-registration-result.json'
try {
    $user = (Get-Acl -LiteralPath $root).Owner
    $action = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\wscript.exe" -Argument ('//B //Nologo "' + $root + '\scripts\run-watchdog-pm2-hidden.vbs"') -WorkingDirectory $root
    $boot = New-ScheduledTaskTrigger -AtStartup
    $boot.Delay = 'PT30S'
    $logon = New-ScheduledTaskTrigger -AtLogOn -User $user
    $logon.Delay = 'PT15S'
    $repeat = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 2)
    $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 2) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
    $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType S4U -RunLevel Limited
    Register-ScheduledTask -TaskName 'zalo-tg-pm2-watchdog' -Action $action -Trigger @($boot, $logon, $repeat) -Settings $settings -Principal $principal -Description 'Standalone Zalo-TG: private Node/PM2; boot, logon and 2-minute recovery.' -Force | Out-Null
    Disable-ScheduledTask -TaskName 'zalo-tg-supervisor' | Out-Null
    Start-ScheduledTask -TaskName 'zalo-tg-pm2-watchdog'
    @{ ok = $true; user = $user; updatedAt = (Get-Date -Format o) } | ConvertTo-Json | Set-Content -LiteralPath $result
} catch {
    @{ ok = $false; error = $_.Exception.Message; updatedAt = (Get-Date -Format o) } | ConvertTo-Json | Set-Content -LiteralPath $result
    exit 1
}
