# Ends a ghorc-app of this script's caller without killing it: WM_ENDSESSION to every top window of the
# process (the event loop of tao listens on its own hidden window, not on the app window).
param([Parameter(Mandatory)][int]$Id)
Add-Type @'
using System; using System.Runtime.InteropServices;
public static class E {
  delegate bool P(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(P p, IntPtr l);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  public static void End(int pid) {
    EnumWindows((h, l) => { uint p; GetWindowThreadProcessId(h, out p);
      if (p == pid) PostMessage(h, 0x16, (IntPtr)1, IntPtr.Zero); return true; }, IntPtr.Zero);
  }
}
'@
$p = Get-Process -Id $Id -ErrorAction Stop
if ($p.ProcessName -ne 'ghorc-app') { throw "pid $Id is $($p.ProcessName)" }
[E]::End($Id)
"app $Id exited: $($p.WaitForExit(20000))"
