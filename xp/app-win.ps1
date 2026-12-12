# Dot-source: window and process facts of a running ghorc-app for the short manual checks of W1.
Add-Type @'
using System; using System.Text; using System.Collections.Generic; using System.Runtime.InteropServices;
public static class W {
  delegate bool P(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(P p, IntPtr l);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  public static IntPtr Find(int pid) {
    IntPtr r = IntPtr.Zero;
    EnumWindows((h, l) => { uint p; GetWindowThreadProcessId(h, out p);
      var s = new StringBuilder(99); GetWindowText(h, s, 99);
      if (p == pid && s.ToString() == "ghorc") r = h; return true; }, IntPtr.Zero);
    return r;
  }
}
'@
function Get-AppState {
    $apps = @(Get-Process ghorc-app -ErrorAction SilentlyContinue)
    foreach ($a in $apps) {
        $all = Get-CimInstance Win32_Process
        $ids = @($a.Id)
        for ($i = 0; $i -lt $ids.Count; $i++) {
            $ids += @($all | Where-Object { $_.ParentProcessId -eq $ids[$i] -and $ids -notcontains $_.ProcessId } | ForEach-Object { [int]$_.ProcessId })
        }
        $names = ($all | Where-Object { $ids -contains $_.ProcessId } | Group-Object Name | ForEach-Object { "$($_.Name)=$($_.Count)" }) -join ' '
        $h = [W]::Find($a.Id)
        "pid $($a.Id) hwnd $h visible $([W]::IsWindowVisible($h)) foreground $($h -eq [W]::GetForegroundWindow()) tree $names"
    }
    if (-not $apps) { 'no ghorc-app' }
}
