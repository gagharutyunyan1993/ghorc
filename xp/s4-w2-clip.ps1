# A21, live: the page calls `copy_plain`; the text is on the clipboard with the three formats and is not
# in the Win+V history (read through WinRT). A plain copy is the control. The owner's text is restored.
Add-Type -AssemblyName System.Windows.Forms, System.Runtime.WindowsRuntime
$null = [Windows.ApplicationModel.DataTransfer.Clipboard, Windows.ApplicationModel.DataTransfer, ContentType = WindowsRuntime]
function Await($op, [Type]$type) {
    $m = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' } | Select-Object -First 1
    $t = $m.MakeGenericMethod($type).Invoke($null, @($op))
    $null = $t.Wait(5000); $t.Result
}
function Read-ClipHistory {
    # Only a focused window may read the history: a small form for the moment of the call.
    $form = New-Object System.Windows.Forms.Form -Property @{ Width = 240; Height = 80; TopMost = $true; Text = 's4-w2 history' }
    $form.Show(); $form.Activate(); [System.Windows.Forms.Application]::DoEvents(); Start-Sleep -Milliseconds 500
    "focused: $([System.Windows.Forms.Form]::ActiveForm -eq $form)" | Write-Host
    $r = Await ([Windows.ApplicationModel.DataTransfer.Clipboard]::GetHistoryItemsAsync()) ([Windows.ApplicationModel.DataTransfer.ClipboardHistoryItemsResult])
    $texts = foreach ($i in $r.Items) { try { [pscustomobject]@{ item = $i; text = (Await ($i.Content.GetTextAsync()) ([string])) } } catch {} }
    $form.Close()
    [pscustomobject]@{ status = $r.Status; entries = @($texts) }
}
"history enabled: $([Windows.ApplicationModel.DataTransfer.Clipboard]::IsHistoryEnabled())"
$saved = [System.Windows.Forms.Clipboard]::GetText()
$nonce = [guid]::NewGuid().ToString('N').Substring(0, 8)
$control = "s4-w2 control $nonce"; $secret = "s4-w2 secret $nonce"
[System.Windows.Forms.Clipboard]::SetText($control); Start-Sleep 2
node "$PSScriptRoot\s4-w2-cdp.mjs" "window.__TAURI__.core.invoke('copy_plain',{text:'$secret'}).then(()=>'copied',e=>'error '+e)"
Start-Sleep 3
"clipboard holds the text: $([System.Windows.Forms.Clipboard]::GetText() -eq $secret)"
$data = [System.Windows.Forms.Clipboard]::GetDataObject()
foreach ($f in 'ExcludeClipboardContentFromMonitorProcessing', 'CanIncludeInClipboardHistory', 'CanUploadToCloudClipboard') {
    $v = $data.GetData($f)
    $bytes = if ($v) { ($v.ToArray() -join ',') } else { 'absent' }
    "format $f present=$($data.GetDataPresent($f)) bytes=$bytes"
}
$h = Read-ClipHistory
"history status: $($h.status), entries $($h.entries.Count)"
"control in history: $(@($h.entries | Where-Object text -eq $control).Count)"
"secret in history: $(@($h.entries | Where-Object text -eq $secret).Count)"
foreach ($e in @($h.entries | Where-Object text -eq $control)) { $null = [Windows.ApplicationModel.DataTransfer.Clipboard]::DeleteItemFromHistory($e.item) }
if ($saved) { [System.Windows.Forms.Clipboard]::SetText($saved); 'owner text restored' } else { [System.Windows.Forms.Clipboard]::Clear(); 'clipboard had no text: cleared' }
