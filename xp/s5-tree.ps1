# Stage 5: snapshot of the process tree of one attempt (docs/v2/stage5-plan.md, section 3, "tree is gone").
# Waits for -PidFile (the attempt pid), then every 0.5 s records the descendants by PID and creation time, until
# -StopFile holds the finished_at of the attempt. Two seconds after it, writes to -Out which of them are alive.
param([Parameter(Mandatory)][string]$PidFile, [Parameter(Mandatory)][string]$StopFile, [Parameter(Mandatory)][string]$Out,
      [int]$MaxSeconds = 1900)
$ErrorActionPreference = 'Stop'
$limit = (Get-Date).AddSeconds($MaxSeconds)
$seen = @{}     # "pid|ticks" -> record
$member = @{}   # pid -> creation ticks of the tree member that last had this pid
function Get-Procs { Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId, CreationDate, Name |
  Where-Object { $_.CreationDate } }
function Add-Member1($p) {
  $k = "$($p.ProcessId)|$($p.CreationDate.Ticks)"
  if ($seen.ContainsKey($k)) { return $false }
  $seen[$k] = [ordered]@{ pid = [int]$p.ProcessId; ppid = [int]$p.ParentProcessId; name = $p.Name; ticks = $p.CreationDate.Ticks }
  $member[[int]$p.ProcessId] = $p.CreationDate.Ticks
  return $true
}
function Update-Tree($all, [int]$root) {
  $now = @{}
  foreach ($p in $all) { $now[[int]$p.ProcessId] = $p.CreationDate.Ticks }
  do {
    $grew = $false
    foreach ($p in $all) {
      $parent = [int]$p.ParentProcessId
      if (-not $member.ContainsKey($parent)) { continue }
      if ($p.CreationDate.Ticks -lt $member[$parent]) { continue }
      # the parent pid now names another process: its children are not ours
      if ($now.ContainsKey($parent) -and $now[$parent] -ne $member[$parent] -and $p.CreationDate.Ticks -ge $now[$parent]) { continue }
      if (Add-Member1 $p) { $grew = $true }
    }
  } while ($grew)
}
$null = Get-Procs
Set-Content -Path "$Out.ready" -Value 'ready' -Encoding ascii
while (-not (Test-Path $PidFile)) {
  if ((Get-Date) -gt $limit) { throw 'no pid file' }
  Start-Sleep -Milliseconds 50
}
$root = [int](Get-Content $PidFile -TotalCount 1)
$rootSeen = $false
$samples = 0
while (-not (Test-Path $StopFile)) {
  if ((Get-Date) -gt $limit) { break }
  $all = Get-Procs
  if (-not $rootSeen) {
    $r = $all | Where-Object { [int]$_.ProcessId -eq $root }
    if ($r) { $null = Add-Member1 $r; $rootSeen = $true }
  }
  Update-Tree $all $root
  $samples++
  Start-Sleep -Milliseconds 500
}
Start-Sleep -Milliseconds 100
$finished = [datetimeoffset]::Parse((Get-Content $StopFile -TotalCount 1), [cultureinfo]::InvariantCulture)
$wait = ($finished.AddSeconds(2) - [datetimeoffset]::Now).TotalMilliseconds
if ($wait -gt 0) { Start-Sleep -Milliseconds ([int]$wait) }
$all = Get-Procs
Update-Tree $all $root
$alive = @{}
foreach ($p in $all) { $alive["$($p.ProcessId)|$($p.CreationDate.Ticks)"] = $true }
$list = @($seen.Keys | ForEach-Object { $e = $seen[$_]; $e['alive'] = $alive.ContainsKey($_); [pscustomobject]$e } | Sort-Object ticks)
[pscustomobject]@{
  root = $root; root_seen = $rootSeen; samples = $samples; finished_at = $finished.ToString('o')
  checked_at = [datetimeoffset]::Now.ToString('o'); alive_count = @($list | Where-Object { $_.alive }).Count
  processes = $list
} | ConvertTo-Json -Depth 4 | Set-Content -Path $Out -Encoding utf8
