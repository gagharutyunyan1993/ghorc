# Measurement of docs/v2/window-plan.md section 3: the window with the real polling and a debug service of
# its own pipe and GHORC_HOME, with a harmless alarm command. Memory: sum of private bytes over ghorc-app.exe
# + its msedgewebview2.exe. CPU: share of one core. Poll: intervals between the `rpc status` lines of the
# window journal (GHORC_APP_TRACE). The result is printed and kept in <Out>\result.txt.
# No other ghorc-app may run (a second start hands over to it). The first start of the window sets the
# autostart entry (Run and StartupApproved\Run) and makes a WebView2 profile: all are removed at the end, also
# after an error, unless they were there before. Nothing is killed: the app gets WM_ENDSESSION (app-end.ps1,
# it exits with 0), the service is drained; one that does not leave is named with its PID.
#   -Visible   the window shown (default: --tray, hidden)
#   -Load      3 tasks printing 50 lines/s (projects vids-1..3: the service runs one per project) and the
#              heartbeat of vids-1; at the end a heartbeat of an idle engine raises engine_idle and the toast
#              Windows took is read next to alert_raised (needs the installed copy, window hidden)
#   -Opens N   no sampling: N cold starts and N times "show the hidden window" by a second start (Rust shows
#              it and tells the page by the event `shown`). The click on the tray icon, which the page serves
#              itself, is not measured here. A try not seen in 15 s is a failure, not part of the median
param(
    [Parameter(Mandatory)][string]$Exe,
    [Parameter(Mandatory)][string]$Bin,
    [Parameter(Mandatory)][string]$Out,
    [int]$Minutes = 30,
    [int]$SampleSec = 10,
    [switch]$Visible,
    [switch]$Load,
    [int]$Opens = 0
)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\app-win.ps1"
if (Test-Path $Out) { throw "$Out exists: give a new directory" }
if (Get-Process ghorc-app -ErrorAction SilentlyContinue) { throw 'a ghorc-app already runs' }
$run = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$hadRun = $null -ne (Get-ItemProperty $run).'ghorc-app'
$approved = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run'
$hadApproved = $null -ne (Get-ItemProperty $approved -ErrorAction SilentlyContinue).'ghorc-app'
$profileDir = "$env:LOCALAPPDATA\dev.ghorc.desktop"
$hadProfile = Test-Path $profileDir
function Restore-Machine {
    if (-not $hadRun) { Remove-ItemProperty $run 'ghorc-app' -ErrorAction SilentlyContinue }
    if (-not $hadApproved) { Remove-ItemProperty $approved 'ghorc-app' -ErrorAction SilentlyContinue }
    if (-not $hadProfile) { Start-Sleep 3; Remove-Item -LiteralPath $profileDir -Recurse -Force -ErrorAction SilentlyContinue }
}
New-Item -ItemType Directory -Force "$Out\home" | Out-Null
$Out = (Resolve-Path $Out).Path
$env:GHORC_HOME = "$Out\home"
$env:GHORC_PIPE = "\\.\pipe\ghorc-app-measure-$PID"
$env:GHORC_APP_TRACE = '1'
$utf8 = New-Object Text.UTF8Encoding $false

function Say([string]$Text) { $Text; Add-Content "$Out\result.txt" $Text }

# `ghorc <cmd>` with the arguments in a file: PowerShell 5.1 spoils quotes on a command line.
function Send([string]$Cmd, $With) {
    [IO.File]::WriteAllText("$Out\args.json", (ConvertTo-Json $With -Depth 5 -Compress), $utf8)
    & "$Bin\ghorc.exe" $Cmd --args "$Out\args.json" --json
}

function Get-Tree([int]$Root) {
    $all = Get-CimInstance Win32_Process
    $ids = @($Root)
    for ($i = 0; $i -lt $ids.Count; $i++) {
        $ids += @($all | Where-Object { $_.ParentProcessId -eq $ids[$i] -and $ids -notcontains $_.ProcessId } |
            ForEach-Object { [int]$_.ProcessId })
    }
    $ids
}

function Read-Journal {
    @(Get-ChildItem "$Out\home\ghorc-app.log*" -ErrorAction SilentlyContinue | Sort-Object Name -Descending |
        ForEach-Object { Get-Content $_.FullName })
}

# Milliseconds from `$From` until the window of `$Id` is visible, and until the page has asked for the list.
function Wait-Shown([int]$Id, [DateTimeOffset]$From) {
    $seen = -1
    while (([DateTimeOffset]::Now - $From).TotalSeconds -lt 15) {
        if ([W]::IsWindowVisible([W]::Find($Id))) {
            if ($seen -lt 0) { $seen = [math]::Round(([DateTimeOffset]::Now - $From).TotalMilliseconds) }
            $line = Read-Journal | Where-Object { $_ -match ' rpc list' -and [DateTimeOffset]::Parse(($_ -split ' ')[0]) -ge $From } |
                Select-Object -First 1
            if ($line) { return [pscustomobject]@{ visible = $seen; list = [math]::Round(([DateTimeOffset]::Parse(($line -split ' ')[0]) - $From).TotalMilliseconds) } }
        }
        Start-Sleep -Milliseconds 30
    }
    [pscustomobject]@{ visible = $seen; list = -1 }
}

# Of the tries that were seen; -1 (not seen in 15 s) is counted apart as a failure.
function Get-Median($Values) {
    $s = @($Values | Where-Object { $_ -ge 0 } | Sort-Object)
    if ($s.Count -eq 0) { return 'none' }
    $s[[int][math]::Floor($s.Count / 2)]
}

$app = $null
$service = Start-Process "$Bin\ghorcd.exe" -ArgumentList '--idle-after-s', '30', '--min-free-memory-mib', '0', '--alarm-cmd', '"[\"cmd.exe\",\"/c\",\"exit\",\"0\"]"' -PassThru -WindowStyle Hidden
Start-Sleep 2
try {

if ($Opens -gt 0) {
    $cold = @(foreach ($i in 1..$Opens) {
        $from = [DateTimeOffset]::Now
        $app = Start-Process -FilePath $Exe -PassThru
        Wait-Shown $app.Id $from
        Start-Sleep 2
        & "$PSScriptRoot\app-end.ps1" -Id $app.Id | Out-Null
        Start-Sleep 3
    })
    $app = Start-Process -FilePath $Exe -ArgumentList '--tray' -PassThru
    Start-Sleep 5
    $warm = @(foreach ($i in 1..$Opens) {
        $from = [DateTimeOffset]::Now
        Start-Process -FilePath $Exe
        Wait-Shown $app.Id $from
        Start-Sleep 1
        [W]::PostMessage([W]::Find($app.Id), 0x10, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null
        Start-Sleep 3
    })
    & "$PSScriptRoot\app-end.ps1" -Id $app.Id | Out-Null
    & "$Bin\ghorc.exe" drain | Out-Null
    $service.WaitForExit(30000) | Out-Null
    foreach ($pair in @(@('cold start', $cold), @('show the hidden window', $warm))) {
        foreach ($what in 'visible', 'list') {
            $v = @($pair[1] | ForEach-Object { $_.$what })
            $failed = @($v | Where-Object { $_ -lt 0 }).Count
            Say "$($pair[0]) until $what, ms: median $(Get-Median $v) of $($v -join ' '); failed (not in 15 s): $failed of $($v.Count)"
        }
    }
    return
}

$beat = @{ project = 'vids-1'; interval_s = 30; ready = 0; running = 1 }
if ($Load) {
    foreach ($i in 1..3) {
        Send submit @{ project = "vids-$i"; run_id = "m$i"; task = "m$i"; cwd = $Out; timeout_s = 3600
            cmd = @("$Bin\ghorc-stub.exe", 'print', '--every-ms', '20') } | Out-Null
    }
    Send heartbeat $beat | Out-Null
}
$app = if ($Visible) { Start-Process -FilePath $Exe -PassThru } else { Start-Process -FilePath $Exe -ArgumentList '--tray' -PassThru }
$start = Get-Date
if ($Load) { Start-Sleep 10; Say "service status with the load: $(& "$Bin\ghorc.exe" status --json)" }
$cpu = @{}
$kind = @{}
$samples = "$Out\samples.csv"
'sec,processes,privateMB,cpuSec' | Set-Content $samples
while (((Get-Date) - $start).TotalMinutes -lt $Minutes) {
    Start-Sleep -Seconds $SampleSec
    if ($app.HasExited) { break }
    if ($Load) { Send heartbeat $beat | Out-Null }
    $bytes = 0L; $n = 0
    foreach ($id in Get-Tree $app.Id) {
        $p = Get-Process -Id $id -ErrorAction SilentlyContinue
        if (-not $p) { continue }
        $bytes += $p.PrivateMemorySize64; $n++
        $cpu[$id] = $p.TotalProcessorTime.TotalSeconds
        if (-not $kind[$id]) {
            $line = (Get-CimInstance Win32_Process -Filter "ProcessId=$id").CommandLine
            $kind[$id] = if ($line -match '--type=([a-z-]+)') { $matches[1] } elseif ($id -eq $app.Id) { 'app' } else { 'browser' }
        }
    }
    $sec = [math]::Round(((Get-Date) - $start).TotalSeconds, 1)
    $total = ($cpu.Values | Measure-Object -Sum).Sum
    "$sec,$n,$([math]::Round($bytes / 1MB, 1)),$([math]::Round($total, 2))" | Add-Content $samples
}
if ($Load) {
    # An engine with work ready and nothing running: engine_idle after --idle-after-s, red at once.
    $since = (Get-Date).ToUniversalTime().ToString('o')
    foreach ($i in 1..9) {
        Send heartbeat $beat | Out-Null
        Send heartbeat @{ project = 'vids-idle'; interval_s = 30; ready = 1; running = 0 } | Out-Null
        Start-Sleep 7
    }
    $events = (& "$Bin\ghorc.exe" events --after 0 --json | ConvertFrom-Json).result.events
    $raised = @($events | Where-Object { $_.kind -eq 'alert_raised' })
    Say "alert_raised: $(($raised | ForEach-Object { "$($_.alert.kind) $($_.at)" }) -join '; ')"
    Say "toasts after it: $((node "$PSScriptRoot\app-toast.cjs" $since) -join '; ')"
}
$shown = [W]::IsWindowVisible([W]::Find($app.Id))
$tree = @(Get-Tree $app.Id)
& "$PSScriptRoot\app-end.ps1" -Id $app.Id
Say "cpu seconds by process: $(($cpu.Keys | ForEach-Object { "$($kind[$_])=$([math]::Round($cpu[$_], 2))" }) -join ' ')"
Start-Sleep 5
$left = @($tree | Where-Object { Get-Process -Id $_ -ErrorAction SilentlyContinue })
if ($Load) { foreach ($i in 1..3) { Send cancel @{ project = "vids-$i"; run_id = "m$i" } | Out-Null } }
& "$Bin\ghorc.exe" drain | Out-Null
# `drain` holds the service in `draining` for 5 s.
$service.WaitForExit(30000) | Out-Null
Say "window visible at the end: $shown; app exited: $($app.HasExited); tree left: $($left.Count) of $($tree.Count) $($left -join ','); service exited: $($service.HasExited)"

$rows = @(Import-Csv $samples)
# Memory and CPU after the first minute (start-up excluded).
$idle = @($rows | Where-Object { [double]$_.sec -ge 60 })
$first = [double]$idle[0].privateMB
$last = [double]$idle[-1].privateMB
$max = ($idle | ForEach-Object { [double]$_.privateMB } | Measure-Object -Maximum).Maximum
$mean = 100 * ([double]$idle[-1].cpuSec - [double]$idle[0].cpuSec) / ([double]$idle[-1].sec - [double]$idle[0].sec)
Say "memory MB: first $first, last $last, max $max, growth $([math]::Round(100 * ($last - $first) / $first, 1)) %"
$later = @($idle | Where-Object { [double]$_.sec -ge 3600 })
if ($later.Count -gt 1) {
    $hour = [double]$later[0].privateMB
    $top = ($later | ForEach-Object { [double]$_.privateMB } | Measure-Object -Maximum).Maximum
    Say "against the first hour: $hour MB at 1 h, max later $top MB, end $last MB, growth $([math]::Round(100 * ($last - $hour) / $hour, 1)) %"
}
$windows = @(foreach ($i in 0..($idle.Count - 1)) {
    $from = $idle[$i]
    $to = $idle | Where-Object { [double]$_.sec -ge [double]$from.sec + 600 } | Select-Object -First 1
    if ($to) { 100 * ([double]$to.cpuSec - [double]$from.cpuSec) / ([double]$to.sec - [double]$from.sec) }
})
Say "processes: $($idle[-1].processes); cpu, % of one core: mean $([math]::Round($mean, 3)), worst 10 min $([math]::Round(($windows | Measure-Object -Maximum).Maximum, 3))"

$lines = Read-Journal
Say "journal: $(($lines | ForEach-Object { ($_ -split ' ', 3)[2] } | Group-Object | Sort-Object Name | ForEach-Object { "$($_.Name)=$($_.Count)" }) -join '; ')"
$t = @($lines | Where-Object { $_ -match ' rpc status' } |
    ForEach-Object { [DateTimeOffset]::Parse(($_ -split ' ')[0]).ToUnixTimeMilliseconds() })
$d = @(@(for ($i = 1; $i -lt $t.Count; $i++) { $t[$i] - $t[$i - 1] }) | Sort-Object)
Say "status intervals: $($d.Count), median $($d[[int][math]::Floor($d.Count / 2)]) ms, max $($d[-1]) ms"

} finally {
    # After an error too: the window, the service of its own and the autostart entry do not stay.
    if ($app -and -not $app.HasExited) { & "$PSScriptRoot\app-end.ps1" -Id $app.Id | Out-Null }
    if (-not $service.HasExited) {
        & "$Bin\ghorc.exe" drain | Out-Null
        if (-not $service.WaitForExit(30000)) { Say "the service of this run did not leave: PID $($service.Id)" }
    }
    Restore-Machine
}
