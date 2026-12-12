# Close on the current window hides it. The window is shown through the app (menu item), not by a raw
# ShowWindow: tao would not know of that and its `hide` would do nothing.
. "$PSScriptRoot\s4-w2-tray.ps1"
$w = [W]::Find($app.Id)
# On a window the app has not shown yet: the first matching id is `open`. (On one hidden behind tao's
# back `open` changes nothing and the loop would go on to `quit`.)
foreach ($id in 1000..1200) {
    $null = [W]::PostMessage($icons[0], 0x111, [IntPtr]$id, [IntPtr]::Zero); Start-Sleep -Milliseconds 40
    if ([W]::IsWindowVisible($w)) { break }
}
"shown through the app: $([W]::IsWindowVisible($w))"
# WM_SYSCOMMAND SC_CLOSE is what the close button sends.
$null = [W]::PostMessage($w, 0x112, [IntPtr]0xF060, [IntPtr]::Zero); Start-Sleep 2
"after close: visible $([W]::IsWindowVisible($w)), same window $($w -eq [W]::Find($app.Id)), app alive $(-not (Get-Process -Id $app.Id).HasExited)"
(Get-Tree $app.Id | Where-Object { $_.Name -eq 'msedgewebview2.exe' -and (Get-Kind $_) -eq 'main' }).CommandLine -split ' --' | Where-Object { $_ -match 'disable|autoplay|remote-debugging' }
