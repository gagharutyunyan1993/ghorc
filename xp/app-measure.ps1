# Measurement of docs/v2/window-plan.md section 3 ("Замеры"): the hidden window (--tray).
# Memory: sum of private bytes over the tree ghorc-app.exe + its msedgewebview2.exe. CPU: share of one core.
# Poll: intervals between the lines of the `probe` command (build with --features measure).
# This script ends no process: the measure build exits by itself after GHORC_MEASURE_SECS.
param(
    [Parameter(Mandatory)][string]$Exe,
    [Parameter(Mandatory)][string]$Out,
    [int]$Minutes = 60,
    [int]$SampleSec = 30
)
$ErrorActionPreference = 'Stop'
New-Item -ItemType Directory -Force $Out | Out-Null
$probe = Join-Path $Out 'probe.txt'
$samples = Join-Path $Out 'samples.csv'
foreach ($f in $probe, $samples) { if (Test-Path $f) { Remove-Item -LiteralPath $f } }
$env:GHORC_MEASURE_FILE = $probe
$env:GHORC_MEASURE_SECS = $Minutes * 60 + 20

function Get-Tree([int]$Root) {
    $all = Get-CimInstance Win32_Process
    $ids = @($Root)
    for ($i = 0; $i -lt $ids.Count; $i++) {
        $ids += @($all | Where-Object { $_.ParentProcessId -eq $ids[$i] -and $ids -notcontains $_.ProcessId } |
            ForEach-Object { [int]$_.ProcessId })
    }
    $ids
}

$app = Start-Process -FilePath $Exe -ArgumentList '--tray' -PassThru
$start = Get-Date
$cpu = @{}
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
    }
    $sec = [int]((Get-Date) - $start).TotalSeconds
    $total = ($cpu.Values | Measure-Object -Sum).Sum
    "$sec,$n,$([math]::Round($bytes / 1MB, 1)),$([math]::Round($total, 2))" | Add-Content $samples
}
$tree = @(Get-Tree $app.Id)
$app.WaitForExit(120000) | Out-Null
Start-Sleep 5
$left = @($tree | Where-Object { Get-Process -Id $_ -ErrorAction SilentlyContinue })
"app exited: $($app.HasExited); tree processes left: $($left.Count) of $($tree.Count) $($left -join ',')"

$rows = @(Import-Csv $samples)
# Memory and CPU after the first minute (start-up excluded).
$idle = @($rows | Where-Object { [int]$_.sec -ge 60 })
$first = [double]$idle[0].privateMB
$last = [double]$idle[-1].privateMB
$max = ($idle | ForEach-Object { [double]$_.privateMB } | Measure-Object -Maximum).Maximum
$cpuPct = 100 * ([double]$idle[-1].cpuSec - [double]$idle[0].cpuSec) / ([int]$idle[-1].sec - [int]$idle[0].sec)
"memory MB: first $first, last $last, max $max, growth $([math]::Round(100 * ($last - $first) / $first, 1)) %"
"processes: $($idle[-1].processes); cpu: $([math]::Round($cpuPct, 3)) % of one core"

$lines = @(Get-Content $probe)
$t = @($lines | ForEach-Object { [int64]($_ -split ' ')[0] })
"states: $(($lines | ForEach-Object { ($_ -split ' ')[1] } | Group-Object | ForEach-Object { "$($_.Name)=$($_.Count)" }) -join ' ')"
foreach ($window in 15, $Minutes) {
    $d = @(@(for ($i = 1; $i -lt $t.Count; $i++) { if ($t[$i] - $t[0] -le $window * 60000) { $t[$i] - $t[$i - 1] } }) |
        Sort-Object)
    "poll over first $window min: $($d.Count) intervals, median $($d[[int][math]::Floor($d.Count / 2)]) ms, max $($d[-1]) ms"
}
