# Tray facts of the check instance. tray-icon gives every icon its own hidden window of class
# `tray_icon_app`, so their number is the number of icons. -Use: open the window by a left click and by
# the first item of the menu (messages to that window), then hide it again.
param([switch]$Use)
. "$PSScriptRoot\s4-w2-live.ps1"
Add-Type @'
using System; using System.Text; using System.Collections.Generic; using System.Runtime.InteropServices;
public static class T {
  delegate bool P(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(P p, IntPtr l);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
  public static IntPtr[] Icons(int pid) {
    var r = new List<IntPtr>();
    EnumWindows((h, l) => { uint p; GetWindowThreadProcessId(h, out p);
      var s = new StringBuilder(99); GetClassName(h, s, 99);
      if (p == pid && s.ToString() == "tray_icon_app") r.Add(h); return true; }, IntPtr.Zero);
    return r.ToArray();
  }
}
'@
$app = @(Get-Process ghorc-app)[0]
$icons = @([T]::Icons($app.Id))
"tray icons: $($icons.Count) ($($icons -join ','))"
if ($Use) {
    $w = [W]::Find($app.Id)
    # WM_USER_TRAYICON 6002; lParam WM_LBUTTONUP 0x202 / WM_RBUTTONUP 0x205.
    $null = [W]::PostMessage($icons[0], 6002, [IntPtr]::Zero, [IntPtr]0x202); Start-Sleep 2
    "left click: window visible $([W]::IsWindowVisible($w))"
    $null = [T]::ShowWindow($w, 0); Start-Sleep 1
    $null = [W]::PostMessage($icons[0], 6002, [IntPtr]::Zero, [IntPtr]0x205); Start-Sleep 1
    foreach ($vk in 0x28, 0x0D) { [W]::keybd_event($vk, 0, 0, [UIntPtr]::Zero); [W]::keybd_event($vk, 0, 2, [UIntPtr]::Zero); Start-Sleep -Milliseconds 300 }
    Start-Sleep 2
    "menu, first item: window visible $([W]::IsWindowVisible($w))"
    $null = [T]::ShowWindow($w, 0)
    "hidden again: $(-not [W]::IsWindowVisible($w))"
}
