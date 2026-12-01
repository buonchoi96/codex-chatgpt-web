# Fixed recovery terminal controller. NEVER accepts backend-supplied commands.
[CmdletBinding()]
param(
 [Parameter(Mandatory=$true)][ValidateSet('inspect','restart','verify')][string]$Action,
 [Parameter(Mandatory=$true)][ValidatePattern('^[a-f0-9]{20}$')][string]$IncidentId,
 [Parameter(Mandatory=$true)][string]$Repository,
 [ValidateRange(0,4294967295)][long]$ShellPid=0,
 [ValidateRange(0,4294967295)][long]$LivePid=0,
 [ValidateSet('existing','new')][string]$Mode='new',
 [string]$AttemptedAt=''
)
$ErrorActionPreference='Stop'
Set-StrictMode -Version Latest
$Repository=[IO.Path]::GetFullPath($Repository)
$expected=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
if($Repository.TrimEnd('\') -ine $expected.TrimEnd('\')){throw 'Recovery repository mismatch'}
Add-Type -Path (Join-Path $PSScriptRoot 'auto-recovery-console.cs')
function Live-Children {
 return @(Get-CimInstance Win32_Process -Filter "Name='bun.exe'" |
  Where-Object {$_.CommandLine -match '(?i)(?:^|\s)run\s+app:live(?:\s|$)'})
}
function Process([long]$id) {
 if($id -lt 1){return $null}
 return Get-CimInstance Win32_Process -Filter ("ProcessId="+$id) -ErrorAction SilentlyContinue
}
function Valid-Shell($shell) {
 return $shell -and ($shell.Name -eq 'powershell.exe' -or $shell.Name -eq 'pwsh.exe') -and
  ([string]$shell.CommandLine -notmatch '(?i)\s-File\s') 
}
function Has-Ancestor([long]$child,[long]$ancestor) {
 $seen=@{}
 $id=$child
 for($n=0;$n -lt 20;$n++){
  $p=Process $id
  if(-not $p -or $seen.ContainsKey([string]$id)){return $false}
  $seen[[string]$id]=$true
  $id=[long]$p.ParentProcessId
  if($id -eq $ancestor){return $true}
  if($id -le 0){return $false}
 }
 return $false
}
function Console-Owned([long]$shell,[long]$live,[long]$child,[long]$helper){
 if($child -eq $shell -or $child -eq $live -or $child -eq $helper){return $true}
 # A second child of PowerShell is NOT owned by this launcher.
 return Has-Ancestor $child $live
}
function Active-Browser-Turn([datetime]$LiveStartedAt) {
 $log=Join-Path $env:APPDATA 'Codex Web GPT\logs\launcher.jsonl'
 if(-not (Test-Path -LiteralPath $log)){throw 'Cannot verify browser turn idleness'}
 $active=@{}
 $boundary=$LiveStartedAt.ToUniversalTime().AddSeconds(-2)
 # The launcher.jsonl is persistent across many application restarts. A
 # dangling browser.turn_started from a PREVIOUS Bun launcher lifetime does
 # not represent current native work. Ignore only events older than this
 # independently observed Bun process creation timestamp.
 $files=@(($log+'.1'),$log)|Where-Object{Test-Path -LiteralPath $_}
 foreach($file in $files){
  foreach($line in [IO.File]::ReadLines($file)){
   try {
    $j=ConvertFrom-Json -InputObject $line
    if($j.event -ne 'browser.turn_started' -and $j.event -ne 'browser.turn_ended'){continue}
    $when=[datetime]::Parse([string]$j.at).ToUniversalTime()
    if($when -lt $boundary){continue}
    $id=[string]$j.detail.traceId
    if(-not $id){throw 'Recent browser lifecycle event missing traceId'}
    if($j.event -eq 'browser.turn_started'){$active[$id]=$true}
    else{[void]$active.Remove($id)}
   }catch{
    # A malformed recent lifecycle record makes the idle proof uncertain.
    if($line -match 'browser.turn_started|browser.turn_ended'){
      throw 'Browser lifecycle log could not be checked safely'
    }
   }
  }
 }
 return $active.Count -gt 0
}
function Runtime-Ready([long]$launcherRootPid) {
 $runtimeRoot=Join-Path $env:USERPROFILE '.codex-chatgpt-web\runtime'
 $browser=Join-Path $runtimeRoot 'launcher-browser.json'
 $supervisor=Join-Path $runtimeRoot 'launcher-supervisor.json'
 if(-not (Test-Path $browser) -or -not (Test-Path $supervisor)){return $false}
 try{
  $a=Get-Content $browser -Raw|ConvertFrom-Json
  $b=Get-Content $supervisor -Raw|ConvertFrom-Json
  $started=[datetime]::Parse([string]$a.createdAt).ToUniversalTime()
  $since=[datetime]::Parse($AttemptedAt).ToUniversalTime()
  $electron=Process ([long]$a.pid)
  $expectedExe=Join-Path $Repository 'launcher\node_modules\electron\dist\electron.exe'
  return $a.profile -eq 'production' -and [int]$a.pid -gt 0 -and
    [int]$a.pid -eq [int]$b.ownerPid -and [bool]$electron -and
    [string]$electron.ExecutablePath -ieq $expectedExe -and
    (Has-Ancestor ([long]$a.pid) $launcherRootPid) -and
    $started -ge $since.AddSeconds(-2)
 }catch{return $false}
}
if($Action -eq 'inspect'){
 $live=@(Live-Children)
 if($live.Count -gt 1){throw 'Multiple Bun app:live processes; terminal ownership ambiguous'}
 if($live.Count -eq 0){
  [pscustomobject]@{phase='INSPECTED';mode='new';shellPid=0;livePid=0}|ConvertTo-Json -Compress
  exit 0
 }
 $process=$live[0]
 $shell=Process ([long]$process.ParentProcessId)
 if(-not (Valid-Shell $shell)){throw 'app:live does not have an interactive PowerShell parent'}
 if(Active-Browser-Turn ([datetime]$process.CreationDate)){throw 'Browser turn still active: no terminal interruption permitted'}
 # Validate that the source launcher currently owns the production Electron.
 $descriptor=Join-Path $env:USERPROFILE '.codex-chatgpt-web\runtime\launcher-browser.json'
 if(-not (Test-Path $descriptor)){throw 'No production launcher descriptor available'}
 $runtime=Get-Content $descriptor -Raw|ConvertFrom-Json
 $app=Process ([long]$runtime.pid)
 $exe=Join-Path $Repository 'launcher\node_modules\electron\dist\electron.exe'
 if($runtime.profile -ne 'production' -or -not $app -or
   [string]$app.ExecutablePath -ine $exe -or
   -not (Has-Ancestor ([long]$runtime.pid) ([long]$process.ProcessId))){
   throw 'app:live does not own the configured project Electron runtime'
 }
 [pscustomobject]@{phase='INSPECTED';mode='existing';shellPid=[int]$shell.ProcessId;
   livePid=[int]$process.ProcessId}|ConvertTo-Json -Compress
 exit 0
}
if($Action -eq 'restart'){
 if($Mode -eq 'new'){
  if(@(Live-Children).Count -ne 0){throw 'Unexpected existing app:live owner; refusing duplicate launcher'}
  $body="Set-Location -LiteralPath '"+($Repository.Replace("'","''"))+"'; bun run app:live"
  $encoded=[Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($body))
  $shell=Start-Process powershell.exe -ArgumentList @('-NoLogo','-NoProfile','-NoExit','-EncodedCommand',$encoded) -WorkingDirectory $Repository -PassThru
  [pscustomobject]@{phase='REQUESTED';mode='new';shellPid=[int]$shell.Id;oldPid=0}|ConvertTo-Json -Compress
  exit 0
 }
 $shell=Process $ShellPid
 $live=@(Live-Children)
 if(-not (Valid-Shell $shell) -or $live.Count -ne 1 -or
   [long]$live[0].ProcessId -ne $LivePid -or
   [long]$live[0].ParentProcessId -ne $ShellPid){throw 'Expected app:live PowerShell ownership changed'}
 if(Active-Browser-Turn ([datetime]$live[0].CreationDate)){throw 'Native browser work is active; refusing Ctrl+C'}
 [RecoveryConsole]::FreeConsole()|Out-Null
 if(-not [RecoveryConsole]::AttachConsole([uint32]$ShellPid)){throw 'Cannot attach to exact PowerShell console'}
 try{
  $members=[RecoveryConsole]::Members()
  if($members -notcontains [uint32]$ShellPid -or $members -notcontains [uint32]$LivePid){
    throw 'PowerShell/Bun console membership changed'
  }
  foreach($id in $members){
   if(-not (Console-Owned $ShellPid $LivePid ([long]$id) ([long]$PID))){
    throw 'Unrelated process shares target console: refusing Ctrl+C'
   }
  }
  [RecoveryConsole]::SetConsoleCtrlHandler([IntPtr]::Zero,$true)|Out-Null
  if(-not [RecoveryConsole]::GenerateConsoleCtrlEvent(0,0)){
    throw 'Unable to deliver Ctrl+C to owned console'
  }
  $stopped=$false
  for($i=0;$i -lt 80;$i++){
   Start-Sleep -Milliseconds 250
   if(-not (Process $LivePid)){$stopped=$true;break}
  }
  if(-not $stopped){throw 'app:live did not stop gracefully; manual action required'}
  Start-Sleep -Milliseconds 750
  if(-not (Valid-Shell (Process $ShellPid))){throw 'Original PowerShell shell has exited'}
  if(@(Live-Children).Count -ne 0){throw 'Another app:live process appeared during stop'}
  # If native descendants survived Bun's exit, console input could be read by
  # the wrong process. Never inject until only the shell and helper remain.
  $isolated=$false
  for($i=0;$i -lt 40;$i++){
    $remaining=@([RecoveryConsole]::Members() | Where-Object {
      $_ -ne [uint32]$ShellPid -and $_ -ne [uint32]$PID
    })
    if($remaining.Count -eq 0){$isolated=$true;break}
    Start-Sleep -Milliseconds 250
  }
  if(-not $isolated){throw 'Native console descendants remain after Ctrl+C; no command injected'}
  $command="Set-Location -LiteralPath '"+($Repository.Replace("'","''"))+"'; bun run app:live"
  [RecoveryConsole]::QueueCommand($command)
  [pscustomobject]@{phase='REQUESTED';mode='existing';shellPid=[int]$ShellPid;
    oldPid=[int]$LivePid}|ConvertTo-Json -Compress
 }finally{[RecoveryConsole]::FreeConsole()|Out-Null}
 exit 0
}
if($Action -eq 'verify'){
 if(-not (Valid-Shell (Process $ShellPid))){throw 'Recovery PowerShell terminal exited'}
 if(-not $AttemptedAt){throw 'Missing immutable restart timestamp'}
 $when=[datetime]::Parse($AttemptedAt).ToUniversalTime()
 $fresh=@(Live-Children|Where-Object{
  [long]$_.ParentProcessId -eq $ShellPid -and [long]$_.ProcessId -ne $LivePid -and
  $_.CreationDate.ToUniversalTime() -ge $when.AddSeconds(-2)
 })
 if($fresh.Count -gt 1){throw 'Duplicate app:live process after recovery'}
 $ready=$fresh.Count -eq 1 -and (Runtime-Ready ([long]$fresh[0].ProcessId))
 [pscustomobject]@{phase='VERIFY';ready=[bool]$ready;newPid=if($fresh.Count -eq 1){[int]$fresh[0].ProcessId}else{0};
  shellPid=[int]$ShellPid}|ConvertTo-Json -Compress
 exit 0
}

