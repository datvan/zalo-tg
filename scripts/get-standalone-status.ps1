$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$health = Get-Content -LiteralPath (Join-Path $root 'data\health.json') -Raw | ConvertFrom-Json
$info = Get-ScheduledTaskInfo -TaskName 'zalo-tg-pm2-watchdog'
$task = Get-ScheduledTask -TaskName 'zalo-tg-pm2-watchdog'
$age = [math]::Round(((Get-Date).ToUniversalTime() - [datetime]::Parse($health.updatedAt).ToUniversalTime()).TotalSeconds)
$alive = [bool](Get-Process -Id $health.pid -ErrorAction SilentlyContinue)
[pscustomobject]@{
    checkedAt = (Get-Date -Format o)
    healthy = ($alive -and $age -lt 180 -and $health.status -eq 'ok' -and ($info.LastTaskResult -eq 0 -or ($task.State -eq 'Running' -and $info.LastTaskResult -eq 267009)))
    pid = $health.pid
    processAlive = $alive
    healthStatus = $health.status
    healthAgeSeconds = $age
    queueRunning = $health.queueRunning
    queueLength = $health.queueLength
    taskState = $task.State.ToString()
    logonType = $task.Principal.LogonType.ToString()
    lastTaskResult = $info.LastTaskResult
    lastTaskRun = $info.LastRunTime.ToString('o')
    nextTaskRun = $info.NextRunTime.ToString('o')
    runtime = (Join-Path $env:LOCALAPPDATA 'zalo-tg\runtime')
} | ConvertTo-Json
