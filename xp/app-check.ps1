# The short window checks of W1. -Exe: a build from xp/s4-w1-checkbuild.sh (it ends itself).
param([Parameter(Mandatory)][string]$Exe)
. "$PSScriptRoot\app-win.ps1"
$env:GHORC_MEASURE_SECS = '600'
$env:GHORC_MEASURE_FILE = "$env:TEMP\s4-w1-check-probe.txt"
$a = Start-Process $Exe -PassThru
function State($label) {
    $h = [W]::Find($a.Id)
    "$label | visible $([W]::IsWindowVisible($h)) | app alive $(-not $a.HasExited)"
}
function Second($extra) {
    $p = if ($extra) { Start-Process $Exe -ArgumentList $extra -PassThru } else { Start-Process $Exe -PassThru }
    Start-Sleep 3
    "second start $extra exited $($p.HasExited)"
}
Start-Sleep 5
State 'start without --tray'
$h = [W]::Find($a.Id)
if ([W]::GetForegroundWindow() -eq $h) {
    # With scan codes, as a keyboard sends them: the page matches the physical key (any layout).
    foreach ($k in @((0x11, 0x1D, 0), (0x57, 0x11, 0), (0x57, 0x11, 2), (0x11, 0x1D, 2))) { [W]::keybd_event($k[0], $k[1], $k[2], [UIntPtr]::Zero) }
    Start-Sleep 2; State 'after Ctrl+W'
} else { 'Ctrl+W not sent: the window is not in the foreground' }
Second $null; State 'after a second start'
"foreground $([W]::GetForegroundWindow() -eq $h)"
# WM_SYSCOMMAND SC_CLOSE is what the close button sends.
[W]::PostMessage($h, 0x112, [IntPtr]0xF060, [IntPtr]::Zero) | Out-Null; Start-Sleep 2; State 'after the close button'
Second '--tray'; State 'after a second start with --tray'
"pid $($a.Id)"
Get-AppState
