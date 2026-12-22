# night.ps1 - Windows supervisor for one unattended Night Crew shift.
#
# Usage (from anywhere; works in Windows PowerShell 5.1 and PowerShell 7):
#
#   powershell -ExecutionPolicy Bypass -File scripts\night.ps1              # 8 hour shift
#   powershell -ExecutionPolicy Bypass -File scripts\night.ps1 -Hours 6.5   # other length
#   powershell -ExecutionPolicy Bypass -File scripts\night.ps1 -New         # forget a running shift
#
# What it does:
#   - keeps the computer awake while it runs (SetThreadExecutionState), released at the end;
#     closing the lid can still put a laptop to sleep, so set the lid action to "do nothing";
#   - adds the GitHub CLI folder to PATH;
#   - runs `node --env-file=.env src/cli.ts run --hours <H>`, and when that exits non-zero, there is
#     no STOP file and the shift has not ended, waits 30 s and starts it again. The restarted run
#     continues the same shift (state/shift.json). Restarts are logged to runs/supervisor.log.
#
# A STOP file left from an earlier night ends the shift at once: delete it before you start.

param(
    [double]$Hours = 8,
    [switch]$New
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $root

foreach ($dir in @("$env:ProgramFiles\GitHub CLI", "$env:LOCALAPPDATA\Programs\GitHub CLI")) {
    if (Test-Path -LiteralPath (Join-Path $dir 'gh.exe')) {
        $env:PATH = "$env:PATH;$dir"
    }
}

Add-Type -Namespace NightCrew -Name Power -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("kernel32.dll")]
public static extern uint SetThreadExecutionState(uint esFlags);
'@

# Decimal literals: 0x80000000 is a negative Int32 in Windows PowerShell.
$esContinuous = [uint32]2147483648
$esSystemRequired = [uint32]1

$started = Get-Date
$deadline = $started.AddHours($Hours)

# The shift of state/shift.json, or $null.
function Get-Shift {
    if (-not (Test-Path -LiteralPath 'state\shift.json')) { return $null }
    return Get-Content -LiteralPath 'state\shift.json' -Raw | ConvertFrom-Json
}

function Test-ShiftEnded {
    $end = $deadline
    $shift = Get-Shift
    if ($shift) {
        $saved = ([datetime]$shift.endsAt).ToLocalTime()
        # An end before this script started is an earlier night's shift.
        if ($saved -gt $started) { $end = $saved }
    }
    return (Get-Date) -ge $end
}

function Write-SupervisorLog([string]$message) {
    New-Item -ItemType Directory -Force -Path 'runs' | Out-Null
    $line = '[{0:yyyy-MM-dd HH:mm:ss}] {1}' -f (Get-Date), $message
    Add-Content -LiteralPath 'runs\supervisor.log' -Value $line -Encoding UTF8
    Write-Host $line
}

[void][NightCrew.Power]::SetThreadExecutionState($esContinuous -bor $esSystemRequired)
try {
    $fresh = [bool]$New
    while ($true) {
        $nodeArgs = @('--env-file=.env', 'src/cli.ts', 'run', '--hours', "$Hours")
        if ($fresh) { $nodeArgs += '--new' }
        & node @nodeArgs
        $code = $LASTEXITCODE
        if ($code -eq 0 -or (Test-Path -LiteralPath 'STOP') -or (Test-ShiftEnded)) { break }

        # --new is done once a shift of this session exists; else the restart still needs it.
        $shift = Get-Shift
        if ($shift -and ([datetime]$shift.startedAt).ToLocalTime() -ge $started) { $fresh = $false }

        Write-SupervisorLog "run exited with code $code, restarting in 30 s"
        Start-Sleep -Seconds 30
        if ((Test-Path -LiteralPath 'STOP') -or (Test-ShiftEnded)) { break }
    }
}
finally {
    [void][NightCrew.Power]::SetThreadExecutionState($esContinuous)
}
