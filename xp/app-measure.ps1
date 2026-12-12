# Measurement of docs/v2/window-plan.md section 3: the hidden window (--tray) with the real polling and a
# debug service. Memory: sum of private bytes over ghorc-app.exe + its msedgewebview2.exe. CPU: share of
# one core. Poll: intervals between the `rpc status` lines of the window journal (GHORC_APP_TRACE).
# Nothing is killed: the app gets WM_ENDSESSION (app-end.ps1, it exits with 0), the service is drained.
param(
    [Parameter(Mandatory)][string]$Exe,
    [Parameter(Mandatory)][string]$Bin,
    [Parameter(Mandatory)][string]$Out,
    [int]$Minutes = 30,
    [int]$SampleSec = 10
)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\app-win.ps1"
if (Test-Path $Out) { throw "$Out exists: give a new directory" }
New-Item -ItemType Directory -Force "$Out\home" | Out-Null
$env:GHORC_HOME = "$Out\home"
$env:GHORC_PIPE = "\\.\pipe\ghorc-app-measure-$PID"
$env:GHORC_APP_TRACE = '1'

function Get-Tree([int]$Root) {
    $all = Get-CimInstance Win32_Process
    $ids = @($Root)
    for ($i = 0; $i -lt $ids.Count; $i++) {
        $ids += @($all | Where-Object { $_.ParentProcessId -eq $ids[$i] -and $ids -notcontains $_.ProcessId } |
            ForEach-Object { [int]$_.ProcessId })
    }
    $ids
}

$service = Start-Process "$Bin\ghorcd.exe" -PassThru -WindowStyle Hidden
Start-Sleep 2
$app = Start-Process -FilePath $Exe -ArgumentList '--tray' -PassThru
$start = Get-Date
$cpu = @{}
$kind = @{}
$samples = "$Out\samples.csv"
'sec,processes,privateMB,cpuSec' | Set-Content $samples
while (((Get-Date) - $start).TotalMinutes -lt $Minutes) {
    Start-Sleep -Seconds $SampleSec
    if ($app.HasExited) { break }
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
$visible = [W]::IsWindowVisible([W]::Find($app.Id))
$tree = @(Get-Tree $app.Id)
& "$PSScriptRoot\app-end.ps1" -Id $app.Id
"cpu seconds by process: $(($cpu.Keys | ForEach-Object { "$($kind[$_])=$([math]::Round($cpu[$_], 2))" }) -join ' ')"
Start-Sleep 5
$left = @($tree | Where-Object { Get-Process -Id $_ -ErrorAction SilentlyContinue })
& "$Bin\ghorc.exe" drain | Out-Null
$service.WaitForExit(30000) | Out-Null
"window visible at the end: $visible; app exited: $($app.HasExited); tree left: $($left.Count) of $($tree.Count) $($left -join ','); service exited: $($service.HasExited)"

$rows = @(Import-Csv $samples)
# Memory and CPU after the first minute (start-up excluded).
$idle = @($rows | Where-Object { [double]$_.sec -ge 60 })
$first = [double]$idle[0].privateMB
$last = [double]$idle[-1].privateMB
$max = ($idle | ForEach-Object { [double]$_.privateMB } | Measure-Object -Maximum).Maximum
$mean = 100 * ([double]$idle[-1].cpuSec - [double]$idle[0].cpuSec) / ([double]$idle[-1].sec - [double]$idle[0].sec)
"memory MB: first $first, last $last, max $max, growth $([math]::Round(100 * ($last - $first) / $first, 1)) %"
$windows = @(foreach ($i in 0..($idle.Count - 1)) {
    $from = $idle[$i]
    $to = $idle | Where-Object { [double]$_.sec -ge [double]$from.sec + 600 } | Select-Object -First 1
    if ($to) { 100 * ([double]$to.cpuSec - [double]$from.cpuSec) / ([double]$to.sec - [double]$from.sec) }
})
"processes: $($idle[-1].processes); cpu, % of one core: mean $([math]::Round($mean, 3)), worst 10 min $([math]::Round(($windows | Measure-Object -Maximum).Maximum, 3))"

$lines = @(Get-ChildItem "$Out\home\ghorc-app.log*" | Sort-Object Name -Descending | ForEach-Object { Get-Content $_.FullName })
"journal: $(($lines | ForEach-Object { ($_ -split ' ', 3)[2] } | Group-Object | Sort-Object Name | ForEach-Object { "$($_.Name)=$($_.Count)" }) -join '; ')"
$t = @($lines | Where-Object { $_ -match ' rpc status ' } |
    ForEach-Object { [DateTimeOffset]::Parse(($_ -split ' ')[0]).ToUnixTimeMilliseconds() })
$d = @(@(for ($i = 1; $i -lt $t.Count; $i++) { $t[$i] - $t[$i - 1] }) | Sort-Object)
"status intervals: $($d.Count), median $($d[[int][math]::Floor($d.Count / 2)]) ms, max $($d[-1]) ms"
