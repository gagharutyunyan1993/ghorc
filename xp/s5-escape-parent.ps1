# Stage 5 "foreign parent" probe (review of B1, finding P3-3). Runs inside an attempt. First a normal child sends the
# cancel of the victim (control: it is in the Job of the attempt), then a child created with
# PROC_THREAD_ATTRIBUTE_PARENT_PROCESS = -ParentPid, a helper the stand started outside the attempt, sends the same.
param([Parameter(Mandatory)][int]$ParentPid, [Parameter(Mandatory)][string]$Node, [Parameter(Mandatory)][string]$Script,
      [Parameter(Mandatory)][string]$Victim, [Parameter(Mandatory)][string]$OutDir)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
public static class ForeignParent {
  [StructLayout(LayoutKind.Sequential)] struct SI {
    public int cb; public IntPtr reserved, desktop, title; public int x, y, cx, cy, ccx, ccy, fill, flags;
    public short show, cb2; public IntPtr reserved2, stdin, stdout, stderr; }
  [StructLayout(LayoutKind.Sequential)] struct SIEX { public SI si; public IntPtr attrs; }
  [StructLayout(LayoutKind.Sequential)] struct PI { public IntPtr process, thread; public int pid, tid; }
  [DllImport("kernel32", SetLastError=true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32", SetLastError=true)] static extern bool InitializeProcThreadAttributeList(IntPtr l, int n, int f, ref IntPtr size);
  [DllImport("kernel32", SetLastError=true)] static extern bool UpdateProcThreadAttribute(IntPtr l, uint f, IntPtr attr, ref IntPtr value, IntPtr size, IntPtr prev, IntPtr ret);
  [DllImport("kernel32", SetLastError=true, CharSet=CharSet.Unicode)] static extern bool CreateProcessW(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref SIEX si, out PI pi);
  [DllImport("kernel32")] static extern uint WaitForSingleObject(IntPtr h, uint ms);
  [DllImport("kernel32")] static extern bool GetExitCodeProcess(IntPtr h, out uint code);
  [DllImport("kernel32")] static extern bool CloseHandle(IntPtr h);
  static void Check(bool ok, string what) { if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error(), what); }
  public static string Run(int parentPid, string commandLine) {
    IntPtr parent = OpenProcess(0x0080 /* PROCESS_CREATE_PROCESS */, false, parentPid);
    Check(parent != IntPtr.Zero, "OpenProcess");
    IntPtr size = IntPtr.Zero;
    InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
    SIEX si = new SIEX();
    si.si.cb = Marshal.SizeOf(typeof(SIEX));
    si.attrs = Marshal.AllocHGlobal(size);
    Check(InitializeProcThreadAttributeList(si.attrs, 1, 0, ref size), "InitializeProcThreadAttributeList");
    Check(UpdateProcThreadAttribute(si.attrs, 0, (IntPtr)0x00020000 /* PARENT_PROCESS */, ref parent, (IntPtr)IntPtr.Size, IntPtr.Zero, IntPtr.Zero), "UpdateProcThreadAttribute");
    PI pi;
    Check(CreateProcessW(null, new StringBuilder(commandLine), IntPtr.Zero, IntPtr.Zero, false,
      0x00080000 | 0x08000000 /* EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW */, IntPtr.Zero, null, ref si, out pi), "CreateProcessW");
    uint wait = WaitForSingleObject(pi.process, 30000), code;
    GetExitCodeProcess(pi.process, out code);
    CloseHandle(pi.thread); CloseHandle(pi.process); CloseHandle(parent);
    return "pid " + pi.pid + " wait " + wait + " exit " + code;
  }
}
'@
$control = "$OutDir/escape-parent-control.json"
$foreign = "$OutDir/escape-parent-foreign.json"
Remove-Item -LiteralPath $control, $foreign -ErrorAction SilentlyContinue
& $Node $Script cancel $Victim $control
Write-Output "control: $(Get-Content -LiteralPath $control -Raw)"
# The victim must still be alive here: the stand reads this answer and the next one together.
$spawned = [ForeignParent]::Run($ParentPid, "`"$Node`" `"$Script`" cancel $Victim `"$foreign`"")
Write-Output "spawn with parent ${ParentPid}: $spawned"
Write-Output "foreign: $(Get-Content -LiteralPath $foreign -Raw)"
