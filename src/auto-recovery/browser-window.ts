import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { JournalEntry } from "./watcher";

/**
 * Read-only OS preflight BEFORE any Playwright tool call.
 * playwright.browser_tabs(list) can itself create the Chrome extension's
 * Welcome/Connect tab. A waiting receipt must never reopen it after close.
 * Require an existing, visible project chat window owned by Playwright.
 */
const SCRIPT=fileURLToPath(new URL("../../scripts/auto-recovery-browser-window.ps1",import.meta.url));

/** First dispatch for a real NEW incident may open its own tab. A
 * pre-existing pending action must not reopen the tab after manual close. */
export function requiresExistingProjectTab(
  entry:Pick<JournalEntry,"status"|"attempts">,
):boolean {
  return entry.status==="WAITING_AGENT"||
    entry.status==="SEND_ATTEMPTED"||
    (entry.status==="PREPARING"&&entry.attempts>0);
}

export type ExistingBrowserProbe=()=>boolean;
export function windowsExistingProjectWindowProbe():boolean {
  if(process.platform!=="win32")return false;
  try {
    return execFileSync("powershell.exe",[
      "-NoLogo","-NoProfile","-NonInteractive","-ExecutionPolicy","Bypass",
      "-File",SCRIPT,
    ],{encoding:"utf8",timeout:8_000,windowsHide:true,maxBuffer:1024}).trim()==="ATTACHED";
  }catch{
    // A broken native probe cannot authorize browser bootstrapping.
    return false;
  }
}

export class BrowserWindowGate {
  constructor(private readonly probe:ExistingBrowserProbe=windowsExistingProjectWindowProbe){}
  /** Does not connect to Playwright, inspect DOM or navigate the browser. */
  canPollExistingProjectTab():boolean {
    try{return this.probe()===true;}catch{return false;}
  }
}

