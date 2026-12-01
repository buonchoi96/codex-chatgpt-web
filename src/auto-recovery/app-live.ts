import { execFileSync } from "node:child_process";

/** Only the exact Bun launcher entrypoint counts. No Electron-only process
 * or unrelated Bun invocation authorizes automated ChatGPT Send. */
const LIVE_QUERY = "$ErrorActionPreference='Stop'; " +
  "$items=@(Get-CimInstance Win32_Process -Filter \"Name='bun.exe'\" | " +
  "Where-Object { $_.CommandLine -match '(?i)(?:^|\\s)run\\s+app:live(?:\\s|$)' }); " +
  "if($items.Count -gt 0){[Console]::Write('LIVE')}else{[Console]::Write('OFF')}";

export type LiveProbe = () => boolean;
export function windowsAppLiveProbe(): boolean {
  if (process.platform !== "win32") return false;
  try {
    return execFileSync("powershell.exe",
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", LIVE_QUERY],
      { encoding: "utf8", timeout: 8_000, windowsHide: true, maxBuffer: 2048 },
    ).trim() === "LIVE";
  } catch {
    // A broken WMI connection, timeout, or permission error is NOT an
    // authorization to dispatch privileged remote recovery instructions.
    return false;
  }
}
export class AppLiveGate {
  constructor(private readonly probe: LiveProbe = windowsAppLiveProbe) {}
  /** Force a fresh OS check before opening the browser and again before Send. */
  isRunning(): boolean { return this.probe() === true; }
}

