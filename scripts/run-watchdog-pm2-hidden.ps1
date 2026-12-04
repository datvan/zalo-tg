$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot
$runtime = Join-Path $env:LOCALAPPDATA 'zalo-tg\runtime'
$node = Join-Path $runtime 'node.exe'
$script = Join-Path $root 'scripts\watchdog-zalo-tg-pm2.mjs'
$logPath = Join-Path $root 'data\watchdog-launcher.log'
$mutex = $null
$locked = $false
try {
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $lockId = ([BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($runtime.ToLowerInvariant())))).Replace('-', '').Substring(0, 16) }
    finally { $sha.Dispose() }
    $mutex = [System.Threading.Mutex]::new($false, "Global\ZaloTgWatchdog-$lockId")
    try { $locked = $mutex.WaitOne(0) } catch [System.Threading.AbandonedMutexException] { $locked = $true }
    if (-not $locked) { exit 0 }
    foreach ($file in @($node, $script, (Join-Path $runtime 'node_modules\pm2\bin\pm2'))) {
        if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw "Required runtime file missing: $file" }
    }
    $env:PM2_HOME = Join-Path $env:LOCALAPPDATA 'zalo-tg\pm2'
    $env:PM2_DAEMON_RPC_PORT = '\\.\pipe\zalo-tg-rpc.sock'
    $env:PM2_DAEMON_PUB_PORT = '\\.\pipe\zalo-tg-pub.sock'
    $env:PM2_INTERACTOR_RPC_PORT = '\\.\pipe\zalo-tg-interactor.sock'
    $env:PM2_SILENT = 'true'
    $env:PATH = "$runtime;$env:PATH"
    $psi = [System.Diagnostics.ProcessStartInfo]::new()
    $psi.FileName = $node
    $psi.Arguments = "`"$script`""
    $psi.WorkingDirectory = $root
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.WindowStyle = [System.Diagnostics.ProcessWindowStyle]::Hidden
    $p = [System.Diagnostics.Process]::Start($psi)
    if (-not $p.WaitForExit(90000)) {
        $p.Kill()
        throw 'Watchdog exceeded 90 seconds'
    }
    if ($p.ExitCode -ne 0) { throw "Watchdog exited with code $($p.ExitCode); see data\watchdog-pm2.log" }
} catch {
    New-Item -ItemType Directory -Force -Path (Split-Path $logPath) | Out-Null
    Add-Content -LiteralPath $logPath -Value ("{0} ERROR {1}" -f (Get-Date -Format o), $_.Exception.Message)
    exit 1
} finally {
    if ($locked) { $mutex.ReleaseMutex() }
    if ($mutex) { $mutex.Dispose() }
}
exit 0
