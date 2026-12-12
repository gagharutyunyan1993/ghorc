# "No answer" on the 30th second after the debug service is drained and gone, then "updating"
# against ghorc-mockd of another protocol version. Every started process ends by itself or by drain.
. "$PSScriptRoot\s4-w3-live.ps1"
"Run entry before: [$(Get-RunEntry)]"
$d = Start-Process "$Bin\ghorcd.exe" -PassThru -WindowStyle Hidden
Start-Sleep 2
$app = Start-App
Start-Sleep 6
"service pid $($d.Id) alive $(-not $d.HasExited), app pid $($app.Id)"
Invoke-Page "@$PSScriptRoot\s4-w3-hook.js"
& "$Bin\ghorc.exe" drain
"drained at $((Get-Date).ToUniversalTime().ToString('HH:mm:ss.fff'))Z"
Start-Sleep 36
"service exited: $($d.HasExited)"
Invoke-Page "@$PSScriptRoot\s4-w3-log.js"
$m = Start-Process "$Bin\ghorc-mockd.exe" -ArgumentList '--pipe', $env:GHORC_PIPE, '--proto', '2', '--lifetime-s', '25' -PassThru -WindowStyle Hidden
Start-Sleep 4
Invoke-Page 'JSON.stringify(window.__log.slice(-3))'
"Run entry after first start: [$(Get-RunEntry)]"
reg query 'HKCU\Software\Microsoft\Windows\CurrentVersion\Run' /v ghorc-app
Get-AppState
