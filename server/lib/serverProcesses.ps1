param([ValidateSet('Inspect','Collect','Stop')][string]$Action='Inspect',
      [int]$RootProcessId=0, [int]$Port=0, [string]$RecordsPath='')
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$processList=@(Get-CimInstance Win32_Process)
function Identity($proc) {
    $sha=[Security.Cryptography.SHA256]::Create()
    try {$hash=([BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes([string]$proc.CommandLine)))).Replace('-','').ToLowerInvariant()}
    finally {$sha.Dispose()}
    @{pid=[int]$proc.ProcessId;parentPid=[int]$proc.ParentProcessId;startedAt=$proc.CreationDate.ToUniversalTime().ToString('o');executable=[string]$proc.ExecutablePath;commandHash=$hash}
}
function Matches($proc,$record) {
    if(-not $proc -or -not $record){return $false}
    $actual=Identity $proc
    return $actual.pid -eq $record.pid -and $actual.startedAt -ceq $record.startedAt -and
        $actual.executable -ieq $record.executable -and $actual.commandHash -ceq $record.commandHash
}
if($Action -eq 'Inspect') {
    $proc=$processList | Where-Object ProcessId -eq $RootProcessId | Select-Object -First 1
    $ownerIds=@()
    if($Port -gt 0){$ownerIds=@(Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique)}
    $result=@{running=[bool]$proc;owners=$ownerIds;identity=$null;backend=$false}
    if($proc){
        $result.identity=Identity $proc
        $result.backend=$proc.Name -ieq 'node.exe' -and $proc.CommandLine -match 'server[\\/](?:index\.js|start\.cjs)'
    }
    $result | ConvertTo-Json -Depth 6 -Compress
    exit 0
}
if(-not $RecordsPath -or (Get-Item -LiteralPath $RecordsPath).Length -gt 262144){throw 'Invalid process identity file.'}
# Windows PowerShell 5.1 can box ConvertFrom-Json's array as one pipeline item.
# Assign directly so foreach visits every saved process, including dead roots.
$records=ConvertFrom-Json -InputObject (Get-Content -LiteralPath $RecordsPath -Raw -Encoding UTF8)
if($records.Count -gt 256){throw 'Too many process records.'}
$collected=[Collections.Generic.List[object]]::new()
$seen=@{}
# Installation brokers own cancellation and rollback independently of the server.
# Protect their whole living tree, even when a manual console launch made one a
# backend descendant. Pending approvals are revoked through the install service.
$installProtected=@{}
$installQueue=[Collections.Generic.Queue[object]]::new()
foreach($broker in $processList | Where-Object { ($_.Name -ieq 'CompanionInstall.exe' -and $_.CommandLine -match '(?:^|\s)--(?:review(?:-folder)?|worker)(?:\s|$)') -or ($_.Name -ieq 'node.exe' -and $_.CommandLine -match 'folderProbe\.mjs"?\s+--companion-folder-probe') }){$installQueue.Enqueue($broker)}
while($installQueue.Count -gt 0) {
    $broker=$installQueue.Dequeue();$brokerId=[int]$broker.ProcessId
    if($installProtected.ContainsKey($brokerId)){continue}
    $installProtected[$brokerId]=$true
    if($installProtected.Count -gt 256){throw 'Installation process ownership exceeds the safe control limit; nothing was stopped.'}
    foreach($child in $processList | Where-Object { $_.ParentProcessId -eq $broker.ProcessId -and $_.CreationDate -ge $broker.CreationDate }){$installQueue.Enqueue($child)}
}
foreach($record in $records) {
    $proc=$processList | Where-Object ProcessId -eq $record.pid | Select-Object -First 1
    if(-not (Matches $proc $record)){continue}
    $queue=[Collections.Generic.Queue[object]]::new();$queue.Enqueue($proc)
    while($queue.Count -gt 0 -and $collected.Count -lt 256) {
        $parent=$queue.Dequeue()
        if($seen.ContainsKey([int]$parent.ProcessId)){continue}
        if($installProtected.ContainsKey([int]$parent.ProcessId)){continue}
        # Pocket TTS is separately selected by the user, never an implicit helper.
        if($parent.CommandLine -match '(?:pocket-tts(?:\.exe)?"?\s+serve|\s-m\s+pocket_tts\s+serve|voiceServe\.py"?\s+--companion-pocket-tts-serve)'){continue}
        $seen[[int]$parent.ProcessId]=$true;$collected.Add((Identity $parent))
        if(-not $record.exact){foreach($child in $processList | Where-Object { $_.ParentProcessId -eq $parent.ProcessId -and $_.CreationDate -ge $parent.CreationDate }){$queue.Enqueue($child)}}
    }
}
if($collected.Count -ge 256){throw 'The companion helper tree exceeds the process limit; no process was stopped.'}
if($Action -eq 'Collect'){@{records=$collected.ToArray()} | ConvertTo-Json -Depth 6 -Compress;exit 0}
# Recheck each identity immediately before termination. Never kill by image name,
# parent ID alone, or a PID from an earlier run of this script.
$stopped=[Collections.Generic.List[int]]::new()
for($index=$collected.Count-1;$index -ge 0;$index--) {
    $record=$collected[$index]
    $current=Get-CimInstance Win32_Process -Filter ('ProcessId='+$record.pid)
    if(Matches $current $record){Stop-Process -Id $record.pid -ErrorAction Stop;$stopped.Add([int]$record.pid)}
}
@{stopped=$stopped.ToArray()} | ConvertTo-Json -Compress
