# Dot-source: start and facts of the check instance of W2 (stand-in service, own GHORC_HOME).
. "$PSScriptRoot\app-win.ps1"
$S = "$env:TEMP\ghorc-s4-w2"
$Exe = Join-Path $PSScriptRoot '..\rust\target\release\ghorc-app.exe'
$env:GHORC_PIPE = '\\.\pipe\ghorc-s4-w2-check'
$env:GHORC_HOME = "$S\home"
function Get-Tree($root) {
    $all = @(Get-CimInstance Win32_Process)
    $ids = @($root)
    for ($i = 0; $i -lt $ids.Count; $i++) {
        $ids += @($all | Where-Object { $_.ParentProcessId -eq $ids[$i] -and $ids -notcontains $_.ProcessId } | ForEach-Object { [int]$_.ProcessId })
    }
    $all | Where-Object { $ids -contains $_.ProcessId }
}
function Get-Kind($p) {
    if ($p.CommandLine -match '--type=([a-z-]+)') { $matches[1] } else { 'main' }
}
function Get-Requests { @(Get-Content "$S\requests.txt" -ErrorAction SilentlyContinue) }
