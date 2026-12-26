param([int]$JobProcessId,[int]$ParentProcessId,[string]$StartedAfter)
$ErrorActionPreference='Stop'
$voiceJob=Get-CimInstance Win32_Process -Filter ('ProcessId='+$JobProcessId)
if(-not $voiceJob){exit 0}
$voiceStart=[DateTime]::Parse($StartedAfter).ToUniversalTime()
if($voiceJob.ParentProcessId -ne $ParentProcessId -or [Math]::Abs(($voiceJob.CreationDate.ToUniversalTime()-$voiceStart).TotalSeconds) -gt 4){throw 'Owned voice preparation identity changed; nothing stopped.'}
& taskkill.exe /PID $JobProcessId /T /F | Out-Null
if($LASTEXITCODE -ne 0){throw 'Owned voice preparation could not be stopped.'}
