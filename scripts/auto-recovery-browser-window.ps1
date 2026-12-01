# Read-only Playwright browser ownership probe. No browser/MCP calls.
# Only allow heartbeat polling if the active browser tab is an existing
# codex-chatgpt-web #NN conversation in a Playwright extension-owned window.
$ErrorActionPreference='Stop'
$items=@(Get-CimInstance Win32_Process -Filter "Name='chrome.exe' OR Name='msedge.exe' OR Name='brave.exe'")
foreach($p in $items){
  if(([string]$p.CommandLine) -notmatch 'chrome-extension://[a-z]{32}/connect\.html\?mcpRelayUrl='){continue}
  $owner=Get-CimInstance Win32_Process -Filter ('ProcessId='+$p.ParentProcessId)
  if(-not $owner -or $owner.Name -ne 'node.exe' -or
      ([string]$owner.CommandLine) -notmatch '(?i)playwright[-/\\]mcp'){continue}
  $window=Get-Process -Id $p.ProcessId -ErrorAction SilentlyContinue
  if($window -and $window.MainWindowHandle -ne 0 -and
      ([string]$window.MainWindowTitle) -match '(?i)^codex-chatgpt-web\s+#\d+\b'){
    [Console]::Write('ATTACHED')
    exit 0
  }
}
[Console]::Write('ABSENT')

