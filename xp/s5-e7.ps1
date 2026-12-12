# Stage 5 experiment E7 (docs/v2/stage5-plan.md, section 4, check 2): runs one command in a kill-on-close Job under a
# restricted token of this account (DISABLE_MAX_PRIVILEGE, the two Administrators groups deny-only). The child gets this
# process's environment, so the caller builds it. No console window. Prints one line of JSON.
# -CommandFile: JSON array, the program first.
param([Parameter(Mandatory)][string]$CommandFile, [Parameter(Mandatory)][string]$Cwd, [Parameter(Mandatory)][string]$Stdin,
      [Parameter(Mandatory)][string]$Stdout, [Parameter(Mandatory)][string]$Stderr, [int]$TimeoutS = 300)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
public static class Restricted {
  [StructLayout(LayoutKind.Sequential)] struct SIDATTR { public IntPtr sid; public uint attrs; }
  [StructLayout(LayoutKind.Sequential)] struct SI {
    public int cb; public IntPtr reserved, desktop, title; public int x, y, cx, cy, ccx, ccy, fill, flags;
    public short show, cb2; public IntPtr reserved2, stdin, stdout, stderr; }
  [StructLayout(LayoutKind.Sequential)] struct PI { public IntPtr process, thread; public int pid, tid; }
  [DllImport("kernel32")] static extern IntPtr GetCurrentProcess();
  [DllImport("advapi32", SetLastError=true)] static extern bool OpenProcessToken(IntPtr p, uint access, out IntPtr token);
  [DllImport("advapi32", SetLastError=true, CharSet=CharSet.Unicode)] static extern bool ConvertStringSidToSidW(string s, out IntPtr sid);
  [DllImport("advapi32", SetLastError=true)] static extern bool CreateRestrictedToken(IntPtr token, uint flags, uint nd, SIDATTR[] disable, uint np, IntPtr privs, uint nr, IntPtr restrict, out IntPtr result);
  [DllImport("advapi32", SetLastError=true, CharSet=CharSet.Unicode)] static extern bool CreateProcessAsUserW(IntPtr token, string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref SI si, out PI pi);
  [DllImport("kernel32", SetLastError=true)] static extern IntPtr CreateJobObjectW(IntPtr sa, IntPtr name);
  [DllImport("kernel32", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job, int cls, IntPtr info, int size);
  [DllImport("kernel32", SetLastError=true)] static extern bool QueryInformationJobObject(IntPtr job, int cls, IntPtr info, int size, IntPtr ret);
  [DllImport("kernel32", SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32")] static extern bool SetHandleInformation(IntPtr h, uint mask, uint flags);
  [DllImport("kernel32")] static extern uint ResumeThread(IntPtr t);
  [DllImport("kernel32")] static extern uint WaitForSingleObject(IntPtr h, uint ms);
  [DllImport("kernel32")] static extern bool GetExitCodeProcess(IntPtr h, out uint code);
  [DllImport("kernel32")] static extern bool CloseHandle(IntPtr h);
  static void Check(bool ok, string what) { if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error(), what); }
  static IntPtr Inheritable(FileStream f) {
    IntPtr h = f.SafeFileHandle.DangerousGetHandle();
    SetHandleInformation(h, 1, 1);
    return h;
  }
  public static string Run(string commandLine, string cwd, string inPath, string outPath, string errPath, int timeoutS) {
    IntPtr own, token;
    Check(OpenProcessToken(GetCurrentProcess(), 0xF01FF, out own), "OpenProcessToken");
    string[] names = { "S-1-5-32-544", "S-1-5-114" };
    SIDATTR[] disable = new SIDATTR[names.Length];
    for (int i = 0; i < names.Length; i++) Check(ConvertStringSidToSidW(names[i], out disable[i].sid), "ConvertStringSidToSid");
    Check(CreateRestrictedToken(own, 1 /* DISABLE_MAX_PRIVILEGE */, (uint)disable.Length, disable, 0, IntPtr.Zero, 0, IntPtr.Zero, out token), "CreateRestrictedToken");
    IntPtr job = CreateJobObjectW(IntPtr.Zero, IntPtr.Zero);
    Check(job != IntPtr.Zero, "CreateJobObject");
    IntPtr limits = Marshal.AllocHGlobal(144);
    for (int i = 0; i < 144; i++) Marshal.WriteByte(limits, i, 0);
    Marshal.WriteInt32(limits, 16, 0x2000 /* KILL_ON_JOB_CLOSE */);
    Check(SetInformationJobObject(job, 9, limits, 144), "SetInformationJobObject");
    using (FileStream i = new FileStream(inPath, FileMode.Open, FileAccess.Read, FileShare.Read))
    using (FileStream o = new FileStream(outPath, FileMode.Create, FileAccess.Write, FileShare.Read))
    using (FileStream e = new FileStream(errPath, FileMode.Create, FileAccess.Write, FileShare.Read)) {
      SI si = new SI();
      si.cb = Marshal.SizeOf(typeof(SI));
      si.flags = 0x100 /* STARTF_USESTDHANDLES */;
      si.stdin = Inheritable(i); si.stdout = Inheritable(o); si.stderr = Inheritable(e);
      PI pi;
      Check(CreateProcessAsUserW(token, null, new StringBuilder(commandLine), IntPtr.Zero, IntPtr.Zero, true,
        0x4 | 0x08000000 /* CREATE_SUSPENDED | CREATE_NO_WINDOW */, IntPtr.Zero, cwd, ref si, out pi), "CreateProcessAsUser");
      Check(AssignProcessToJobObject(job, pi.process), "AssignProcessToJobObject");
      ResumeThread(pi.thread);
      uint wait = WaitForSingleObject(pi.process, (uint)timeoutS * 1000), code;
      GetExitCodeProcess(pi.process, out code);
      IntPtr acc = Marshal.AllocHGlobal(48);
      Check(QueryInformationJobObject(job, 1, acc, 48, IntPtr.Zero), "QueryInformationJobObject");
      int total = Marshal.ReadInt32(acc, 36), active = Marshal.ReadInt32(acc, 40);
      CloseHandle(job);  // kills whatever is left
      CloseHandle(pi.thread); CloseHandle(pi.process); CloseHandle(token); CloseHandle(own);
      return "{\"pid\":" + pi.pid + ",\"timed_out\":" + (wait != 0 ? "true" : "false") + ",\"exit\":" + code +
        ",\"job_total\":" + total + ",\"job_active_at_exit\":" + active + "}";
    }
  }
}
'@
$argv = Get-Content -LiteralPath $CommandFile -Raw -Encoding UTF8 | ConvertFrom-Json
$line = ($argv | ForEach-Object { if ($_ -match '[\s"]') { '"' + ($_ -replace '"', '\"') + '"' } else { $_ } }) -join ' '
[Restricted]::Run($line, $Cwd, $Stdin, $Stdout, $Stderr, $TimeoutS)
