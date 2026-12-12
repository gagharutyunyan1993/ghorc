# The menu without input (the desktop may be locked): a click is what WM_COMMAND with the item's id,
# sent to the icon's window, reports. muda hands out ids from 1000 upwards and a rebuilt menu takes new
# ones, so the walk goes DOWN: the first hit is the last item of the current menu, and it never runs after
# the ids of a menu built by the click itself.
# Checks: autostart off / on / off by its item, off after a restart, "exit" with its question.
. "$PSScriptRoot\s4-w3-live.ps1"
. "$PSScriptRoot\s4-w3-tray-type.ps1"
function Get-Dialog { (Invoke-Page "document.getElementById('quit').open") -eq 'true' }
function Send-Down([scriptblock]$done) {
    foreach ($id in 1400..1000) {
        $null = [W]::PostMessage($icons[0], 0x111, [IntPtr]$id, [IntPtr]::Zero)
        Start-Sleep -Milliseconds 40
        if ([W]::IsWindowVisible($w)) { Start-Sleep -Milliseconds 200 }
        if (& $done) { Start-Sleep 1; return $id }
    }
    0
}
function Use-App($app) {
    $script:icons = @([T]::Icons($app.Id)); $script:w = [W]::Find($app.Id)
    "pid $($app.Id), tray icons $($icons.Count)"
}
Invoke-Page 'window.__TAURI__.process.exit(0)' 2>$null | Out-Null
Start-Sleep 3
$app = Start-App
Start-Sleep 6
Use-App $app
"Run at start: [$(Get-RunEntry)]"
$want = -not [bool](Get-RunEntry)
foreach ($step in 1..3) {
    $id = Send-Down { [bool](Get-RunEntry) -eq $want }
    "toggle $step by menu id $id; Run: [$(Get-RunEntry)]"
    $want = -not $want
}
if (Get-RunEntry) { $id = Send-Down { -not (Get-RunEntry) }; "one more toggle, id $id; Run: [$(Get-RunEntry)]" }
Invoke-Page 'window.__TAURI__.process.exit(0)' 2>$null | Out-Null
Start-Sleep 3
"app left: $(@(Get-Process ghorc-app -ErrorAction SilentlyContinue).Count)"
$app = Start-App
Start-Sleep 8
Use-App $app
"restarted with autostart off; Run 8 s after: [$(Get-RunEntry)]"
$null = [T]::ShowWindow($w, 0)
"question opened by menu id $(Send-Down { [W]::IsWindowVisible($w) -and (Get-Dialog) })"
Invoke-Page "JSON.stringify([...document.querySelectorAll('#quit p, #quit button')].map(e=>e.textContent.slice(0,20)))"
Invoke-Page "document.getElementById('quit-stay').click()" | Out-Null
Start-Sleep 1
"after stay: dialog open $(Get-Dialog), app alive $(-not $app.HasExited)"
$null = [T]::ShowWindow($w, 0)
"question again by menu id $(Send-Down { [W]::IsWindowVisible($w) -and (Get-Dialog) })"
Invoke-Page "setTimeout(()=>document.getElementById('quit-exit').click(),200)" | Out-Null
Start-Sleep 5
"after exit: app alive $(-not $app.HasExited); app processes: $(@(Get-Process ghorc-app -ErrorAction SilentlyContinue).Count); Run: [$(Get-RunEntry)]"
