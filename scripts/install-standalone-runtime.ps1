$ErrorActionPreference = 'Stop'
$runtime = Join-Path $env:LOCALAPPDATA 'zalo-tg\runtime'
$sourceNode = Join-Path $env:ProgramFiles 'nodejs\node.exe'
$npm = Join-Path $env:ProgramFiles 'nodejs\node_modules\npm\bin\npm-cli.js'
if (-not (Test-Path -LiteralPath $sourceNode)) { throw "Node installer required: $sourceNode" }
if ((Get-AuthenticodeSignature -LiteralPath $sourceNode).Status -ne 'Valid') { throw 'Node signature invalid' }
New-Item -ItemType Directory -Force -Path $runtime | Out-Null
Copy-Item -LiteralPath $sourceNode -Destination (Join-Path $runtime 'node.exe')
& $sourceNode $npm install --prefix $runtime --save-exact pm2@7.0.3 --no-audit --no-fund
if ($LASTEXITCODE -ne 0) { throw 'PM2 installation failed' }

# PM2 7.0.3 overwrites pipe env overrides on Windows. Restore overrides only
# in this private installation; default PM2 and other services stay untouched.
foreach ($relative in @('node_modules\pm2\paths.js', 'node_modules\pm2\modules\pm2-io-agent\constants.js')) {
    $file = Join-Path $runtime $relative
    $text = [IO.File]::ReadAllText($file)
    foreach ($key in @('DAEMON_RPC_PORT', 'DAEMON_PUB_PORT', 'INTERACTOR_RPC_PORT')) {
        $pattern = '(?m)(^\s*(?:pm2_file_stucture|cst)\.' + $key + '\s*=\s*)(?!\s*process\.env)([^\r\n]+)'
        $text = [regex]::Replace($text, $pattern, ('${1}process.env.PM2_' + $key + ' || ${2}'))
    }
    [IO.File]::WriteAllText($file, $text)
}
& (Join-Path $runtime 'node.exe') --version
