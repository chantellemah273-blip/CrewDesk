[CmdletBinding()]
param([switch]$Dev, [switch]$NoBrowser)

$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$server = $null
Push-Location -LiteralPath $projectRoot
try {
    $node = (Get-Command node.exe -ErrorAction Stop).Source
    $npm = (Get-Command npm.cmd -ErrorAction Stop).Source
    $publicPort = 3320
    $configured = & $node -p "if (require('node:fs').existsSync('.env')) process.loadEnvFile('.env'); process.env.PORT || '3320'"
    if ($LASTEXITCODE -ne 0 -or -not [int]::TryParse([string]$configured, [ref]$publicPort) -or
        $publicPort -lt 1 -or $publicPort -gt 65535) {
        throw 'CrewDesk requires Node.js 22.12+ and a PORT from 1 to 65535.'
    }
    $localUrl = "http://127.0.0.1:$publicPort/"
    $probe = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, $publicPort)
    try {
        $probe.ExclusiveAddressUse = $true
        $probe.Start()
    } catch {
        throw "Port $publicPort is in use. Stop the previous server or change PORT in .env."
    } finally {
        $probe.Stop()
    }

    if (-not (Test-Path -LiteralPath 'node_modules/.bin/tsx.cmd') -or -not (Test-Path -LiteralPath 'node_modules/.bin/vite.cmd')) {
        & $npm ci
        if ($LASTEXITCODE -ne 0) { throw 'npm ci failed.' }
    }
    if (-not $Dev) {
        $client = Get-Item -LiteralPath 'dist/client/index.html' -ErrorAction SilentlyContinue
        $needsBuild = -not $client -or -not (Test-Path -LiteralPath 'dist/server/index.js')
        if (-not $needsBuild) {
            $source = Get-ChildItem -LiteralPath 'client', 'server', 'shared', 'package.json', 'package-lock.json', 'tsconfig.server.json', 'tsconfig.client.json', 'vite.config.ts' -Recurse -File
            $needsBuild = [bool]($source | Where-Object LastWriteTimeUtc -gt $client.LastWriteTimeUtc | Select-Object -First 1)
        }
        if ($needsBuild) {
            & $npm run build
            if ($LASTEXITCODE -ne 0) { throw 'CrewDesk build failed.' }
        }
    }

    # Local start never opens a LAN listener or starts a tunnel. Remote access has its own launcher.
    $env:HOST = '127.0.0.1'
    $env:PORT = [string]$publicPort
    $command = 'npm start'
    if ($Dev) {
        $apiProbe = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
        try {
            $apiProbe.Start()
            $env:PORT = [string]$apiProbe.LocalEndpoint.Port
        } finally {
            $apiProbe.Stop()
        }
        $env:CREWDESK_VITE_PORT = [string]$publicPort
        $env:CREWDESK_VITE_HOST = '127.0.0.1'
        $command = 'npm run dev'
    }

    $server = Start-Process -FilePath $env:ComSpec -ArgumentList '/d', '/c', $command -WorkingDirectory $projectRoot -NoNewWindow -PassThru
    $deadline = (Get-Date).AddSeconds(60)
    $ready = $false
    $login = $false
    while (-not $server.HasExited -and (Get-Date) -lt $deadline) {
        try {
            $health = Invoke-RestMethod -Uri ($localUrl + 'api/health') -TimeoutSec 2 -UseBasicParsing
            $ready = $health.app -eq 'CrewDesk'
        } catch {
            # An explicitly token-protected instance displays its sign-in page at the root.
            $login = $_.Exception.Response -and [int]$_.Exception.Response.StatusCode -eq 401
            $ready = $login
        }
        if ($ready) { break }
        Start-Sleep -Milliseconds 300
    }
    if (-not $ready -or $server.HasExited) { throw 'CrewDesk could not start. Check the server output above.' }
    Write-Host "CrewDesk  $localUrl"
    if ($Dev -and $login) { $localUrl += 'api/login' }
    if (-not $NoBrowser) { Start-Process -FilePath $localUrl }
    Write-Host 'Keep this window open. Press Ctrl+C to stop.'
    while (-not $server.HasExited) { Start-Sleep -Milliseconds 500 }
    if ($server.ExitCode -ne 0) { throw "CrewDesk exited with code $($server.ExitCode)." }
} catch {
    Write-Host $_.Exception.Message -ForegroundColor Red
    exit 1
} finally {
    if ($server -and -not $server.HasExited) {
        if ($PSVersionTable.PSVersion.Major -ge 7) { $server.Kill($true) }
        else { & taskkill.exe /PID $server.Id /T /F 2>$null | Out-Null }
    }
    Pop-Location
}
