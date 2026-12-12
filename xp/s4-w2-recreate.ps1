# The page stays silent through two reloads (it is moved to about:blank, which calls nothing), so the
# watchdog replaces the window; the new one polls, hides on close and keeps the browser arguments.
. "$PSScriptRoot\s4-w2-live.ps1"
$app = @(Get-Process ghorc-app)[0]
$old = [W]::Find($app.Id)
$at = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
"window before: $old visible $([W]::IsWindowVisible($old))"
node "$PSScriptRoot\s4-w2-cdp.mjs" --navigate about:blank
Start-Sleep 105
$new = [W]::Find($app.Id)
"window after: $new visible $([W]::IsWindowVisible($new)) replaced $($old -ne $new) app alive $(-not (Get-Process -Id $app.Id).HasExited)"
$t = @(Get-Requests | ForEach-Object { [long]($_ -split ' ')[0] } | Where-Object { $_ -gt $at + 1500 })
"requests after: $($t.Count), first at $($t[0] - $at) ms"
Get-Content "$S\home\ghorc-app.log" | Select-Object -Last 6
$r = @(Get-Tree $app.Id | Where-Object { (Get-Kind $_) -eq 'renderer' })
"renderers: $($r.Count); browser args: $((Get-Tree $app.Id | Where-Object { $_.Name -eq 'msedgewebview2.exe' -and (Get-Kind $_) -eq 'main' }).CommandLine -replace '^.*?(?=--disable-features)', '' -replace ' --(user-data-dir|webview-exe|embedded|mojo|noerrdialogs|enable-features|lang).*?(?=( --|$))', '')"
# SC_CLOSE (what the close button sends) on the new window: it must hide, not close.
Add-Type -Name V -Namespace U -MemberDefinition '[DllImport("user32.dll")] public static extern bool ShowWindow(System.IntPtr h, int c); [DllImport("user32.dll")] public static extern bool IsWindow(System.IntPtr h);'
$null = [U.V]::ShowWindow($new, 4); $null = [W]::PostMessage($new, 0x112, [IntPtr]0xF060, [IntPtr]::Zero); Start-Sleep 2
"after close on the new window: exists $([U.V]::IsWindow($new)) visible $([W]::IsWindowVisible($new)) app alive $(-not (Get-Process -Id $app.Id).HasExited)"
