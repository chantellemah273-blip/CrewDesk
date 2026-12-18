import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

test('The Windows remote launcher parses and stops only its tracked or orphaned FRP processes', {
  skip: process.platform !== 'win32', timeout: 30_000,
}, async (t) => {
  const fixture = mkdtempSync(path.join(tmpdir(), 'crewdesk remote '))
  t.after(() => rmSync(fixture, { recursive: true, force: true }))
  const script = String.raw`
$ErrorActionPreference = 'Stop'
$launcher = $env:CREWDESK_TEST_LAUNCHER
$tokens = $null
$errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($launcher, [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw ($errors -join [Environment]::NewLine) }
foreach ($function in $ast.EndBlock.Statements) {
    if ($function -is [System.Management.Automation.Language.FunctionDefinitionAst]) {
        . ([scriptblock]::Create($function.Extent.Text))
    }
}

$root = $env:CREWDESK_TEST_DIR
$state = Join-Path $root 'state'
$tomlFile = Join-Path $state 'frpc.toml'
$foreign = Join-Path $root 'other project'
$null = New-Item -ItemType Directory -Path $state, $foreign
$frpc = Join-Path $root 'frpc.exe'
Add-Type -OutputAssembly $frpc -OutputType ConsoleApplication -TypeDefinition @'
public static class TestFrpc {
    public static void Main() { System.Threading.Thread.Sleep(60000); }
}
'@

$processes = @()
function Start-Fixture([string]$Directory, [string]$Config) {
    Start-Process -FilePath $frpc -ArgumentList @('-c', ('"' + $Config + '"')) -WorkingDirectory $Directory -WindowStyle Hidden -PassThru
}

try {
    $tracked = Start-Fixture $root $tomlFile
    $processes += $tracked
    $record = @{ pid = $tracked.Id; exe = $frpc; started = [string]$tracked.StartTime.ToUniversalTime().Ticks }
    $record | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $state 'frpc.pid.json')
    $absolute = Start-Fixture $foreign $tomlFile
    $processes += $absolute
    $relative = Start-Fixture $root 'state/frpc.toml'
    $processes += $relative
    $foreignRelative = Start-Fixture $foreign 'state/frpc.toml'
    $processes += $foreignRelative
    $foreignAbsolute = Start-Fixture $root ($tomlFile + '.bak')
    $processes += $foreignAbsolute

    # Use real CIM and process metadata for the fixtures only.
    function Get-CimInstance($ClassName, $Filter) {
        if ($ClassName -cne 'Win32_Process' -or $Filter -cne "Name='frpc.exe'") { throw 'Unexpected process query' }
        foreach ($id in $processes.Id) {
            CimCmdlets\Get-CimInstance Win32_Process -Filter "$Filter AND ProcessId=$id"
        }
    }
    Stop-ProjectFrpc -KeepOwned
    if ($tracked.HasExited -or -not $absolute.HasExited -or -not $relative.HasExited) { throw 'Orphan ownership or tracked PID check failed' }
    Stop-ProjectFrpc
    if (-not $tracked.HasExited) { throw 'Tracked FRP did not stop' }
    if ($foreignRelative.HasExited -or $foreignAbsolute.HasExited) { throw 'Another project was stopped' }
    Write-Output 'parse and ownership checks passed'
} finally {
    foreach ($process in $processes) {
        if (-not $process.HasExited) { Stop-Process -InputObject $process; $null = $process.WaitForExit(5000) }
    }
}
`
  const { stdout } = await promisify(execFile)('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64'),
  ], {
    windowsHide: true, signal: t.signal,
    env: { ...process.env, CREWDESK_TEST_DIR: fixture, CREWDESK_TEST_LAUNCHER: fileURLToPath(new URL('./Start-CrewDesk-Remote.ps1', import.meta.url)) },
  })
  assert.match(stdout, /parse and ownership checks passed/)
})
