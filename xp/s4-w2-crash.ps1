# Crash the renderer of the check instance (CDP Page.crash) and time the first `rpc` of the page after it.
. "$PSScriptRoot\s4-w2-live.ps1"
$app = @(Get-Process ghorc-app)[0]
"renderers: $(@(Get-Tree $app.Id | Where-Object { (Get-Kind $_) -eq 'renderer' }).ProcessId -join ',')"
$at = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
node "$PSScriptRoot\s4-w2-cdp.mjs" --crash
Start-Sleep 45
"renderers now: $(@(Get-Tree $app.Id | Where-Object { (Get-Kind $_) -eq 'renderer' }).ProcessId -join ',')"
$t = @(Get-Requests | ForEach-Object { [long]($_ -split ' ')[0] })
$before = @($t | Where-Object { $_ -le $at + 1500 })
$after = @($t | Where-Object { $_ -gt $at + 1500 })
"last request before: $($before[-1] - $at) ms from the crash; requests after: $($after.Count), first at $($after[0] - $at) ms"
Get-Content "$S\home\ghorc-app.log" | Select-Object -Last 5
