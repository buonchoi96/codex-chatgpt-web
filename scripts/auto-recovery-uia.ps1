# A fixed, fail-closed Codex Desktop deeplink/UI Automation helper.
[CmdletBinding()]
param(
 [Parameter(Mandatory=$true)][ValidateSet('navigate','invoke')][string]$Action,
 [Parameter(Mandatory=$true)][ValidatePattern('^[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[1-8][a-fA-F0-9]{3}-[89abAB][a-fA-F0-9]{3}-[a-fA-F0-9]{12}$')][string]$SessionId,
 [Parameter(Mandatory=$true)][ValidateRange(1,4294967295)][long]$TargetPid,
 [Parameter(Mandatory=$true)][ValidateRange(1,9999999999)][long]$Hwnd,
 [string]$CodexHome = 'E:\Codex'
)
$ErrorActionPreference='Stop'
Set-StrictMode -Version Latest
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class CodexRecoveryWin32 {
 [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hwnd);
 [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
}
"@
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

function Assert-CodexDesktop {
 $handle=[IntPtr]::new([long]$Hwnd)
 if(-not [CodexRecoveryWin32]::IsWindow($handle)){throw 'Codex window is closed'}
 [uint32]$owner=0
 [void][CodexRecoveryWin32]::GetWindowThreadProcessId($handle,[ref]$owner)
 if($owner -ne [uint32]$TargetPid){throw 'Codex HWND PID mismatch'}
 $proc=Get-CimInstance Win32_Process -Filter ('ProcessId='+$TargetPid)
 if(-not $proc -or $proc.Name -ne 'ChatGPT.exe' -or
    [string]$proc.ExecutablePath -notmatch '(?i)\\WindowsApps\\OpenAI\.Codex_' -or
    [string]$proc.ExecutablePath -notmatch '(?i)\\app\\ChatGPT\.exe$'){
   throw 'Target is not the packaged Codex Desktop'
 }
 $root=[System.Windows.Automation.AutomationElement]::FromHandle($handle)
 if($null -eq $root){throw 'Codex UIA root unavailable'}
 return $root
}
function Session-Title {
 $file=Join-Path $CodexHome 'session_index.jsonl'
 if(-not [IO.File]::Exists($file)){throw 'Missing Codex session index'}
 $title=$null
 foreach($line in [IO.File]::ReadLines($file)){
   try {
     $entry=ConvertFrom-Json -InputObject $line
     if([string]$entry.id -eq $SessionId){$title=[string]$entry.thread_name}
   }catch { }
 }
 if([string]::IsNullOrWhiteSpace($title)){throw 'Unrecognized Codex session'}
 return $title
}
function Current-Resume($root,$title) {
 $nodes=$root.FindAll([System.Windows.Automation.TreeScope]::Descendants,
    [System.Windows.Automation.Condition]::TrueCondition)
 $docs=@()
 for($i=0;$i -lt $nodes.Count;$i++){
   $node=$nodes.Item($i)
   if($node.Current.ControlType -eq [System.Windows.Automation.ControlType]::Document -and
      $node.Current.AutomationId -eq 'RootWebArea' -and
      $node.Current.Name -ceq $title){$docs+=,$node}
 }
 if($docs.Count -ne 1){return $null}
 $children=$docs[0].FindAll([System.Windows.Automation.TreeScope]::Descendants,
    [System.Windows.Automation.Condition]::TrueCondition)
 $buttons=@()
 for($i=0;$i -lt $children.Count;$i++){
   $b=$children.Item($i)
   if($b.Current.ControlType -eq [System.Windows.Automation.ControlType]::Button -and
     $b.Current.Name -ceq 'Resume goal' -and $b.Current.IsEnabled -and
     -not $b.Current.IsOffscreen){$buttons+=,$b}
 }
 return @{count=$buttons.Count; button=if($buttons.Count -eq 1){$buttons[0]}else{$null}}
}
$root=Assert-CodexDesktop
$title=Session-Title
if($Action -eq 'navigate'){
 Start-Process -FilePath ('codex://threads/'+$SessionId)
 $result=$null
 for($n=0;$n -lt 35;$n++){
   Start-Sleep -Milliseconds 300
   $root=Assert-CodexDesktop
   $result=Current-Resume $root $title
   if($result -and $result.count -eq 1){break}
 }
 if(-not $result -or $result.count -ne 1){
   throw 'Deeplink did not show exactly one enabled Resume goal in the expected chat'
 }
 [pscustomobject]@{phase='READY';sessionId=$SessionId;chatTitle=$title;resumeButtons=1}|ConvertTo-Json -Compress
 exit 0
}
$result=Current-Resume $root $title
if(-not $result -or $result.count -ne 1 -or -not $result.button){
 throw 'Expected thread or Resume goal button not found; no action taken'
}
$pattern=$null
if(-not $result.button.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern,[ref]$pattern)){
 throw 'Resume goal is not invokable using UIA; no click attempted'
}
$pattern.Invoke()
[pscustomobject]@{phase='INVOKED';sessionId=$SessionId;chatTitle=$title}|ConvertTo-Json -Compress

