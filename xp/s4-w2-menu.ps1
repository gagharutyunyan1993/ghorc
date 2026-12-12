# The tray menu without input (the desktop may be locked): a menu item is what `WM_COMMAND` with its id,
# sent to the icon's window, reports. muda matches only the ids of the menu attached now, and `open` is
# created before `quit`, so ascending ids reach `open` first; it stops as soon as the window shows.
. "$PSScriptRoot\s4-w2-tray.ps1"
$w = [W]::Find($app.Id)
$null = [T]::ShowWindow($w, 0)
"window visible before: $([W]::IsWindowVisible($w))"
# muda hands out command ids from 1000.
foreach ($id in 1000..1200) {
    $null = [W]::PostMessage($icons[0], 0x111, [IntPtr]$id, [IntPtr]::Zero)
    Start-Sleep -Milliseconds 40
    if ([W]::IsWindowVisible($w)) { "window shown by menu id $id"; break }
}
"window visible after: $([W]::IsWindowVisible($w))"
$null = [T]::ShowWindow($w, 0)
"hidden again: $(-not [W]::IsWindowVisible($w)), app alive: $(-not (Get-Process -Id $app.Id).HasExited)"
