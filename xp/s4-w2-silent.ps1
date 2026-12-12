# The stand-in accepts and does not answer: `rpc` fails in under 5 s, and meanwhile the window moves
# and answers. The window is on screen only for the moment of the check.
. "$PSScriptRoot\s4-w2-live.ps1"
Add-Type @'
using System; using System.Runtime.InteropServices;
public static class R {
  public struct RECT { public int L, T, Rg, B; }
  [DllImport("user32.dll")] public static extern IntPtr SendMessageTimeout(IntPtr h, uint m, IntPtr w, IntPtr l, uint f, uint ms, out IntPtr r);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr a, int x, int y, int cx, int cy, uint f);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
}
'@
$app = @(Get-Process ghorc-app)[0]
Set-Content "$S\silent" 1
Start-Sleep 5
$js = "(async()=>{const t=performance.now(); const r=await window.__TAURI__.core.invoke('rpc',{method:'status',params:{}}).then(()=>'ok',e=>e); return {r, ms:Math.round(performance.now()-t)}})()"
$job = Start-Job -ArgumentList "$PSScriptRoot\s4-w2-cdp.mjs", $js { param($f, $e) node $f $e }
$h = [W]::Find($app.Id)
$null = [R]::ShowWindow($h, 4)   # SW_SHOWNOACTIVATE
$rect = New-Object R+RECT
$null = [R]::GetWindowRect($h, [ref]$rect)
$worst = 0; $moved = 0
foreach ($i in 1..20) {
    $sw = [Diagnostics.Stopwatch]::StartNew()
    $out = [IntPtr]::Zero
    $ok = [R]::SendMessageTimeout($h, 0, [IntPtr]::Zero, [IntPtr]::Zero, 2, 1000, [ref]$out)
    $null = [R]::SetWindowPos($h, [IntPtr]::Zero, $rect.L + $i * 3, $rect.T, 0, 0, 0x15)  # NOSIZE|NOZORDER|NOACTIVATE
    $now = New-Object R+RECT; $null = [R]::GetWindowRect($h, [ref]$now)
    if ($ok -ne [IntPtr]::Zero -and $now.L -eq $rect.L + $i * 3) { $moved++ }
    $worst = [Math]::Max($worst, $sw.ElapsedMilliseconds)
    Start-Sleep -Milliseconds 150
}
$null = [R]::ShowWindow($h, 0)
"answered and moved $moved of 20, worst step $worst ms, visible after $([W]::IsWindowVisible($h))"
$job | Wait-Job | Receive-Job
$job | Remove-Job
Remove-Item "$S\silent"
Start-Sleep 4
Get-Content "$S\home\ghorc-app.log" | Select-Object -Last 4
