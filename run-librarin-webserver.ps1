param(
    [switch]$DebugLogs,

    [switch]$FreshStart,

    [string]$LogFile,

    [ValidateRange(1, 65535)]
    [int]$Port
)

$appDir = Join-Path $PSScriptRoot 'src'

if (-not (Test-Path (Join-Path $appDir 'node_modules'))) {
    npm --prefix $appDir install
    if ($LASTEXITCODE) { exit $LASTEXITCODE }
}

if ($FreshStart) {
    $DebugLogs = $true
}

if (-not $PSBoundParameters.ContainsKey('DebugLogs') -and -not $PSBoundParameters.ContainsKey('FreshStart')) {
    Write-Host ''
    Write-Host 'Select Librarin dev server mode:' -ForegroundColor Cyan
    Write-Host '  [1] Standard (default)'
    Write-Host '  [2] Debug logging enabled (accepts live client logs + captured images)'
    Write-Host '  [3] Debug logging + FORCE FRESH START (wipes client IndexedDB, settings, caches & SW)'
    $choice = (Read-Host 'Enter choice [1/2/3] (default 1)').Trim()

    if ($choice -eq '2' -or $choice -eq '3') {
        $DebugLogs = $true
        if ($choice -eq '3') {
            $FreshStart = $true
        }
        if (-not $PSBoundParameters.ContainsKey('LogFile')) {
            $customLog = (Read-Host 'Log file path (press Enter for .scratch\client-debug.log)').Trim()
            if ($customLog) {
                $LogFile = $customLog
            }
        }
    }
}

$prevDebug = $env:LIBRARIN_DEBUG_LOGS
$prevFreshStart = $env:LIBRARIN_DEBUG_FRESH_START
$prevLogFile = $env:LIBRARIN_DEBUG_LOG_FILE

try {
    if ($DebugLogs) {
        $env:LIBRARIN_DEBUG_LOGS = '1'
        if ($FreshStart) {
            $env:LIBRARIN_DEBUG_FRESH_START = '1'
        }
        else {
            Remove-Item Env:LIBRARIN_DEBUG_FRESH_START -ErrorAction SilentlyContinue
        }
        if ($LogFile) {
            $env:LIBRARIN_DEBUG_LOG_FILE = $LogFile
        }
        Write-Host '==> Starting Librarin dev server with live client debug logging ENABLED (/__debug/logs)' -ForegroundColor Yellow
        if ($FreshStart) {
            Write-Host '==> FORCE FRESH START active: connected clients will wipe IndexedDB, settings, caches & SW and reload uncached code' -ForegroundColor Magenta
        }
    }
    else {
        Remove-Item Env:LIBRARIN_DEBUG_LOGS -ErrorAction SilentlyContinue
        Remove-Item Env:LIBRARIN_DEBUG_FRESH_START -ErrorAction SilentlyContinue
        Remove-Item Env:LIBRARIN_DEBUG_LOG_FILE -ErrorAction SilentlyContinue
    }

    if ($PSBoundParameters.ContainsKey('Port')) {
        npm --prefix $appDir run dev -- --port $Port --strictPort
    }
    else {
        npm --prefix $appDir run dev
    }
    exit $LASTEXITCODE
}
finally {
    if ($null -eq $prevDebug) {
        Remove-Item Env:LIBRARIN_DEBUG_LOGS -ErrorAction SilentlyContinue
    }
    else {
        $env:LIBRARIN_DEBUG_LOGS = $prevDebug
    }
    if ($null -eq $prevFreshStart) {
        Remove-Item Env:LIBRARIN_DEBUG_FRESH_START -ErrorAction SilentlyContinue
    }
    else {
        $env:LIBRARIN_DEBUG_FRESH_START = $prevFreshStart
    }
    if ($null -eq $prevLogFile) {
        Remove-Item Env:LIBRARIN_DEBUG_LOG_FILE -ErrorAction SilentlyContinue
    }
    else {
        $env:LIBRARIN_DEBUG_LOG_FILE = $prevLogFile
    }
}
