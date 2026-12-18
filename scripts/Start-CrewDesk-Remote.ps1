[CmdletBinding()]
param([switch]$Status, [switch]$Stop, [switch]$Rebuild, [string]$FrpcPath)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$state = Join-Path $root 'state'
$ca = Join-Path $state 'frps-ca.pem'
$tomlFile = Join-Path $state 'frpc.toml'
$utf8 = [Text.UTF8Encoding]::new($false)
$variables = @('HOST', 'PORT', 'CREWDESK_TOKEN', 'CREWDESK_FRP_TOKEN', 'CREWDESK_REMOTE_STATE')
$previous = @{}
foreach ($key in $variables) { $previous[$key] = [Environment]::GetEnvironmentVariable($key, 'Process') }

function Get-Owned([string]$Name) {
    try {
        $record = Get-Content -LiteralPath (Join-Path $state "$Name.pid.json") -Raw | ConvertFrom-Json
        $process = Get-Process -Id ([int]$record.pid)
        if ($process.Path -ieq $record.exe -and [string]$process.StartTime.ToUniversalTime().Ticks -eq $record.started) {
            return $process
        }
    } catch { return $null }
}

function Stop-LauncherProcess([Diagnostics.Process]$Process, [string]$Name) {
    if ($process -and -not $process.HasExited) {
        Stop-Process -InputObject $process
        if (-not $process.WaitForExit(5000)) { throw "Could not stop $Name." }
    }
}

function Stop-Owned([string]$Name) {
    Stop-LauncherProcess (Get-Owned $Name) $Name
}

function Get-FrpcWorkingDirectory([Diagnostics.Process]$Process) {
    # Win32_Process does not expose the working directory of older relative-config launches.
    if (-not ('CrewDeskProcessDirectory' -as [type])) {
        Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class CrewDeskProcessDirectory {
    [DllImport("ntdll.dll")]
    private static extern int NtQueryInformationProcess(IntPtr process, int infoClass, [Out] byte[] info, int size, out int returned);

    [DllImport("kernel32.dll")]
    private static extern bool ReadProcessMemory(IntPtr process, IntPtr address, [Out] byte[] buffer, IntPtr size, out IntPtr read);

    private static IntPtr Pointer(byte[] buffer, int offset, int width) {
        if (width == 8) return new IntPtr(BitConverter.ToInt64(buffer, offset));
        uint value = BitConverter.ToUInt32(buffer, offset);
        return IntPtr.Size == 8 ? new IntPtr((long)value) : new IntPtr(unchecked((int)value));
    }

    private static bool Read(IntPtr process, IntPtr address, byte[] buffer) {
        IntPtr size = new IntPtr(buffer.Length);
        IntPtr read;
        return address != IntPtr.Zero && ReadProcessMemory(process, address, buffer, size, out read) && read == size;
    }

    public static string Get(IntPtr process) {
        int width = IntPtr.Size;
        int returned;
        byte[] basic = new byte[6 * width];
        if (NtQueryInformationProcess(process, 0, basic, basic.Length, out returned) != 0) return null;
        IntPtr peb = Pointer(basic, width, width);
        if (width == 8) {
            byte[] wow64 = new byte[width];
            if (NtQueryInformationProcess(process, 26, wow64, wow64.Length, out returned) != 0) return null;
            IntPtr peb32 = Pointer(wow64, 0, width);
            if (peb32 != IntPtr.Zero) { peb = peb32; width = 4; }
        }
        // Read only PEB.ProcessParameters and RTL_USER_PROCESS_PARAMETERS.CurrentDirectory.DosPath.
        byte[] parameters = new byte[width];
        if (peb == IntPtr.Zero || !Read(process, IntPtr.Add(peb, 4 * width), parameters)) return null;
        IntPtr address = Pointer(parameters, 0, width);
        byte[] directory = new byte[2 * width];
        if (address == IntPtr.Zero || !Read(process, IntPtr.Add(address, width == 8 ? 0x38 : 0x24), directory)) return null;
        int length = BitConverter.ToUInt16(directory, 0);
        int capacity = BitConverter.ToUInt16(directory, 2);
        if (length == 0 || length > capacity || (length & 1) != 0) return null;
        byte[] value = new byte[length];
        return Read(process, Pointer(directory, width, width), value) ? Encoding.Unicode.GetString(value) : null;
    }
}
'@
    }
    return [CrewDeskProcessDirectory]::Get($Process.Handle)
}

function Test-ProjectFrpc([string]$CommandLine, [Diagnostics.Process]$Process) {
    # Match a config argument, never a directory substring elsewhere in the command line.
    if ($CommandLine -cnotmatch '^\s*(?:"[^"]+"|[^\s"]+)\s+(?:-c|--config)(?:\s+|=)(?:"(?<config>[^"]+)"|(?<config>[^\s"]+))\s*$') {
        return $false
    }
    $configPath = $Matches.config
    if ($configPath -match '^(?:[a-z]:[\\/]|\\\\)') {
        return [IO.Path]::GetFullPath($configPath) -ieq $tomlFile
    }
    if ($configPath -notmatch '^(?:\.[\\/])?state[\\/]frpc\.toml$') { return $false }
    $workingDirectory = Get-FrpcWorkingDirectory $Process
    return $workingDirectory -and [IO.Path]::GetFullPath((Join-Path $workingDirectory $configPath)) -ieq $tomlFile
}

function Stop-ProjectFrpc([switch]$KeepOwned) {
    $owned = Get-Owned 'frpc'
    if (-not $KeepOwned) { Stop-LauncherProcess $owned 'frpc' }
    foreach ($entry in (Get-CimInstance Win32_Process -Filter "Name='frpc.exe'")) {
        if (-not $entry.CommandLine -or -not $entry.CreationDate -or ($KeepOwned -and $owned -and $entry.ProcessId -eq $owned.Id)) { continue }
        try {
            $process = Get-Process -Id $entry.ProcessId -ErrorAction Stop
            # Keep the handle open while checking identity and stopping, even if Windows reuses the PID.
            $null = $process.Handle
            if ($process.ProcessName -ine 'frpc' -or
                [Math]::Abs($process.StartTime.ToUniversalTime().Ticks - $entry.CreationDate.ToUniversalTime().Ticks) -ge 10 -or
                -not (Test-ProjectFrpc $entry.CommandLine $process)) { continue }
        } catch { continue }
        Stop-LauncherProcess $process 'frpc'
    }
}

function Start-Owned([string]$Name, [string]$Executable, [string[]]$ProcessArguments) {
    $options = @{
        FilePath = $Executable; ArgumentList = $ProcessArguments; WorkingDirectory = $root; WindowStyle = 'Hidden'
        RedirectStandardOutput = (Join-Path $state "$Name.log"); RedirectStandardError = (Join-Path $state "$Name-errors.log"); PassThru = $true
    }
    $process = Start-Process @options
    try {
        $record = @{ pid = $process.Id; exe = $Executable; started = [string]$process.StartTime.ToUniversalTime().Ticks }
        [IO.File]::WriteAllText((Join-Path $state "$Name.pid.json"), ($record | ConvertTo-Json -Compress), $utf8)
        return $process
    } catch {
        if (-not $process.HasExited) { Stop-Process -InputObject $process }
        throw
    }
}

function Test-Port([int]$Port) {
    $client = [Net.Sockets.TcpClient]::new()
    try { $client.Connect('127.0.0.1', $Port); return $true }
    catch [Net.Sockets.SocketException] { return $false }
    finally { $client.Dispose() }
}

function Test-App([string]$Token) {
    try {
        $response = Invoke-RestMethod 'http://127.0.0.1:3320/api/health' -Headers @{ Authorization = "Bearer $Token" } -TimeoutSec 2 -UseBasicParsing
        return ($response.app -eq 'CrewDesk' -and $response.tokenRequired -eq $true)
    } catch { return $false }
}

function Show-Status {
    foreach ($name in @('app', 'gateway', 'frpc')) {
        $process = Get-Owned $name
        if ($process) { Write-Host "$name PID $($process.Id)" }
        else { Write-Host "$name stopped" }
    }
    Write-Host "TCP 3320 listening: $(Test-Port 3320)"
    if (-not (Test-Path -LiteralPath $ca -PathType Leaf)) { Write-Host 'FRP waiting for state/frps-ca.pem.' }
    if (Get-Owned 'frpc') {
        $lastEvent = Get-Content -LiteralPath (Join-Path $state 'frpc.log') -Tail 80 -ErrorAction SilentlyContinue |
            Where-Object { $_ -match 'start proxy success|try to connect|connect to server error|session closed|start error' } | Select-Object -Last 1
        if ($lastEvent -match '\[crewdesk-remote\].*start proxy success') { Write-Host 'FRP registered crewdesk-remote.' }
        else { Write-Host 'FRP is waiting for tunnel registration.' }
    }
}

if (@($Status, $Stop, $Rebuild).Where({ $_ }).Count -gt 1) { throw 'Pass only one of -Status, -Stop, or -Rebuild.' }
$sha = [Security.Cryptography.SHA256]::Create()
try { $suffix = [BitConverter]::ToString($sha.ComputeHash($utf8.GetBytes($root.ToUpperInvariant()))) }
finally { $sha.Dispose() }
$mutex = [Threading.Mutex]::new($false, "Local\CrewDeskRemote-$suffix")
$locked = $false
try {
    try { $locked = $mutex.WaitOne(30000) } catch [Threading.AbandonedMutexException] { $locked = $true }
    if (-not $locked) { throw 'Another CrewDesk remote launcher is running.' }
    if ($Status) { Show-Status; return }
    if ($Stop) {
        Stop-ProjectFrpc
        foreach ($name in @('gateway', 'app')) { Stop-Owned $name }
        Show-Status
        return
    }

    $node = (Get-Command node.exe).Source
    $env:CREWDESK_REMOTE_STATE = $state
    if (-not (Test-Path -LiteralPath (Join-Path $root 'node_modules/ws/package.json'))) {
        throw 'Run npm ci in the CrewDesk repository before setting up remote access.'
    }
    & $node (Join-Path $PSScriptRoot 'remote-crewdesk-proxy.mjs') --init
    if ($LASTEXITCODE -ne 0) { throw 'Could not initialize protected remote settings.' }
    $config = Get-Content -LiteralPath (Join-Path $state 'remote-access.json') -Raw | ConvertFrom-Json
    if ($config.subdomain -eq 'crewdesk.example.com' -or $config.vpsHost -notmatch '^[a-zA-Z0-9.-]+$' -or $config.subdomain -notmatch '^[a-zA-Z0-9.-]+$' -or
        $config.frpToken -notmatch '^[a-fA-F0-9]{64}$' -or $config.upstreamToken -notmatch '^[a-fA-F0-9]{64}$') {
        throw 'Set vpsHost and subdomain in state/remote-access.json and verify all required values.'
    }
    foreach ($port in @($config.proxyPort, $config.remotePort, $config.frpServerPort)) {
        if ([int]$port -lt 1 -or [int]$port -gt 65535 -or [int]$port -eq 3320) { throw 'Invalid remote port.' }
    }

    Push-Location -LiteralPath $root
    try {
        if ($Rebuild -or -not (Test-Path -LiteralPath 'dist/client/index.html') -or -not (Test-Path -LiteralPath 'dist/server/index.js')) {
            $npm = (Get-Command npm.cmd).Source
            if (-not (Test-Path -LiteralPath 'node_modules/.bin/vite.cmd')) {
                & $npm ci
                if ($LASTEXITCODE -ne 0) { throw 'npm ci failed.' }
            }
            & $npm run build
            if ($LASTEXITCODE -ne 0) { throw 'CrewDesk build failed.' }
        }
        if ($Rebuild) {
            Stop-ProjectFrpc
            foreach ($name in @('gateway', 'app')) { Stop-Owned $name }
        }
        $token = if ($env:CREWDESK_UPSTREAM_TOKEN) { $env:CREWDESK_UPSTREAM_TOKEN } else { [string]$config.upstreamToken }
        if (-not (Test-App $token)) {
            if (Test-Port 3320) { throw 'TCP 3320 is busy. For an existing token-protected CrewDesk, set CREWDESK_UPSTREAM_TOKEN.' }
            $env:HOST = '127.0.0.1'
            $env:PORT = '3320'
            $env:CREWDESK_TOKEN = $token
            $application = Start-Owned 'app' $node @('dist/server/index.js')
            $ready = $false
            for ($i = 0; $i -lt 40 -and -not $application.HasExited; $i++) {
                if ((Test-Port 3320) -and (Test-App $token)) { $ready = $true; break }
                Start-Sleep -Milliseconds 250
            }
            if (-not $ready) { Stop-Owned 'app'; throw 'CrewDesk failed to start. See state/app-errors.log.' }
        }

        $toml = @"
serverAddr = "$($config.vpsHost)"
serverPort = $([int]$config.frpServerPort)
loginFailExit = false
auth.method = "token"
auth.token = "{{ .Envs.CREWDESK_FRP_TOKEN }}"
auth.additionalScopes = ["HeartBeats", "NewWorkConns"]
transport.tls.enable = true
transport.tls.trustedCaFile = "state/frps-ca.pem"
transport.tls.serverName = "$($config.vpsHost)"
transport.tls.useSystemCa = false
log.to = "console"
log.disablePrintColor = true

[[proxies]]
name = "crewdesk-remote"
type = "tcp"
localIP = "127.0.0.1"
localPort = $([int]$config.proxyPort)
remotePort = $([int]$config.remotePort)
"@
        if (-not (Test-Path -LiteralPath $tomlFile) -or [IO.File]::ReadAllText($tomlFile) -cne $toml) {
            Stop-ProjectFrpc
            Stop-Owned 'gateway'
            [IO.File]::WriteAllText($tomlFile, $toml, $utf8)
        }
        $gateway = Get-Owned 'gateway'
        if (-not $gateway) {
            if (Test-Port ([int]$config.proxyPort)) { throw 'The CrewDesk proxy port is in use.' }
            $gateway = Start-Owned 'gateway' $node @('scripts/remote-crewdesk-proxy.mjs')
        }
        $ready = $false
        for ($i = 0; $i -lt 30 -and -not $gateway.HasExited; $i++) {
            try {
                $probe = Invoke-WebRequest "http://127.0.0.1:$($config.proxyPort)/_remote/health" -TimeoutSec 2 -UseBasicParsing
                if ($probe.StatusCode -eq 204) { $ready = $true; break }
            } catch { Start-Sleep -Milliseconds 200 }
        }
        if (-not $ready) { Stop-Owned 'gateway'; throw 'Gateway failed to start. See state/gateway-errors.log.' }

        if (Test-Path -LiteralPath $ca -PathType Leaf) {
            Stop-ProjectFrpc -KeepOwned
            if (-not (Get-Owned 'frpc')) {
                $frpCommand = Get-Command frpc.exe -ErrorAction SilentlyContinue
                $choices = @($FrpcPath, $env:CREWDESK_FRPC_PATH, $config.frpcPath, (Join-Path $root 'tools/frp/frpc.exe'), $frpCommand.Source)
                $frpc = $choices | Where-Object { $_ -and (Test-Path -LiteralPath $_ -PathType Leaf) } | Select-Object -First 1
                if (-not $frpc) { throw 'Cannot find frpc.exe. Pass -FrpcPath or set frpcPath in state/remote-access.json.' }
                $frpc = (Get-Item -LiteralPath $frpc).FullName
                $env:CREWDESK_FRP_TOKEN = $config.frpToken
                & $frpc verify -c $tomlFile
                if ($LASTEXITCODE -ne 0) { throw 'FRP config validation failed.' }
                $null = Start-Owned 'frpc' $frpc @('-c', ('"' + $tomlFile + '"'))
            }
            Write-Host "Public endpoint: https://$($config.subdomain)/"
        }
        Show-Status
    } finally { Pop-Location }
} finally {
    foreach ($key in $variables) { [Environment]::SetEnvironmentVariable($key, $previous[$key], 'Process') }
    if ($locked) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}
