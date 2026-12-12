# Dot-source: the W3 check instance - debug service on its own pipe and GHORC_HOME, window with debugging.
. "$PSScriptRoot\app-win.ps1"
$S = "$env:TEMP\ghorc-s4-w3"
New-Item -ItemType Directory -Force "$S\home" | Out-Null
$env:GHORC_PIPE = '\\.\pipe\ghorc-s4-w3-check'
$env:GHORC_HOME = "$S\home"
$env:GHORC_APP_TRACE = '1'
$Exe = Join-Path $PSScriptRoot '..\rust\target\release\ghorc-app.exe'
$Bin = Join-Path $PSScriptRoot '..\rust\target\debug'
$RunKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
function Get-RunEntry { (Get-ItemProperty $RunKey -Name 'ghorc-app' -ErrorAction SilentlyContinue).'ghorc-app' }
function Start-App {
    $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--remote-debugging-port=9333'
    Start-Process $Exe -ArgumentList '--tray' -PassThru
}
function Invoke-Page([string]$expr) { node "$PSScriptRoot\s4-w3-cdp.mjs" $expr }
