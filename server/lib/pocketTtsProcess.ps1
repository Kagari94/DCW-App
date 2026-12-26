param([ValidateSet('Inspect','Stop')][string]$Action='Inspect',
      [ValidateRange(1,65535)][int]$Port=8000, [int]$ExpectedProcessId=0,
      [string]$ExpectedStartedAt='')
$ErrorActionPreference='Stop'
$owners=@(Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique)
if($owners.Count -eq 0){@{managed=$false;running=$false}|ConvertTo-Json -Compress;exit 0}
if($owners.Count -ne 1){throw 'The voice port has multiple process owners; no process was stopped.'}
$voiceProcess=Get-CimInstance Win32_Process -Filter ('ProcessId='+$owners[0])
$portableRoot=Join-Path $PSScriptRoot '..\data\voice-runtime\versions'
$portablePath=[IO.Path]::GetFullPath($portableRoot)+[IO.Path]::DirectorySeparatorChar
$portable=$voiceProcess.ExecutablePath -and $voiceProcess.ExecutablePath.StartsWith($portablePath,[StringComparison]::OrdinalIgnoreCase) -and
    $voiceProcess.CommandLine -match '(?:^|\s)-m\s+pocket_tts\s+serve(?:\s|$)'
$wrapperPath=[Regex]::Escape((Join-Path $PSScriptRoot 'voiceServe.py'))
$wrapped=$voiceProcess.CommandLine -match ('(?i)"?'+$wrapperPath+'"?\s+--companion-pocket-tts-serve(?:\s|$)')
$managed=$voiceProcess.Name -in @('python.exe','pythonw.exe','pocket-tts.exe') -and
    ($voiceProcess.CommandLine -match '(?i)(?:^|[\\/])pocket-tts(?:\.exe)?"?\s+serve(?:\s|$)' -or $portable -or $wrapped)
$startedAt=$voiceProcess.CreationDate.ToUniversalTime().ToString('o')
$mode=if($voiceProcess.CommandLine -match '(?:^|\s)--quantize(?:\s|$)'){'int8'}else{'full'}
$ancestorIds=[Collections.Generic.List[int]]::new()
$ancestorId=[int]$voiceProcess.ParentProcessId
for($depth=0;$depth -lt 5 -and $ancestorId -gt 0;$depth++){
    $ancestorIds.Add($ancestorId)
    $ancestor=Get-CimInstance Win32_Process -Filter ('ProcessId='+$ancestorId)
    if(-not $ancestor){break}
    $ancestorId=[int]$ancestor.ParentProcessId
}
if($Action -eq 'Stop'){
    # Both listener identity and creation time must match the preceding inspect.
    # This never terminates an unrelated service or a reused process identifier.
    if(-not $managed -or $voiceProcess.ProcessId -ne $ExpectedProcessId -or $startedAt -ne $ExpectedStartedAt){throw 'Pocket TTS owner changed; no process was stopped.'}
    Stop-Process -Id $voiceProcess.ProcessId -ErrorAction Stop
}
@{managed=[bool]$managed;running=$true;pid=$voiceProcess.ProcessId;parentPid=$voiceProcess.ParentProcessId;ancestors=$ancestorIds.ToArray();startedAt=$startedAt;quantization=$mode;stopped=($Action -eq 'Stop')}|ConvertTo-Json -Compress
