# W1: the poll of a minimized window (the page is then really hidden). -Exe: a build from xp/s4-w1-checkbuild.sh.
# The window is minimized without being activated, so nothing appears on the screen except a taskbar button.
param([Parameter(Mandatory)][string]$Exe, [Parameter(Mandatory)][string]$Out, [int]$Minutes = 16)
. "$PSScriptRoot\app-win.ps1"
Add-Type @'
using System; using System.Runtime.InteropServices;
public static class S { [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd); }
'@
if (Test-Path $Out) { Remove-Item -LiteralPath $Out }
$env:GHORC_MEASURE_FILE = $Out
$env:GHORC_MEASURE_SECS = $Minutes * 60
$a = Start-Process $Exe -ArgumentList '--tray' -PassThru
Start-Sleep 5
[S]::ShowWindow([W]::Find($a.Id), 7) | Out-Null # SW_SHOWMINNOACTIVE
Start-Sleep 5
$flags = @(Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe' AND ParentProcessId=$($a.Id)" |
    Where-Object { $_.CommandLine -match 'disable-background-timer-throttling' }).Count
"browser process with the flags: $flags"
$a.WaitForExit()
$lines = @(Get-Content $Out)
"states: $(($lines | ForEach-Object { ($_ -split ' ')[1] } | Group-Object | ForEach-Object { "$($_.Name)=$($_.Count)" }) -join ' ')"
$t = @($lines | ForEach-Object { [int64]($_ -split ' ')[0] })
$d = @(@(for ($i = 1; $i -lt $t.Count; $i++) { $t[$i] - $t[$i - 1] }) | Sort-Object)
"poll, minimized: $($d.Count) intervals, median $($d[[int][math]::Floor($d.Count / 2)]) ms, max $($d[-1]) ms"
