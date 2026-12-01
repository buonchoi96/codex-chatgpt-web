import { homedir } from "node:os";
import { join } from "node:path";
import { mkdir } from "node:fs/promises";
import { IncidentScanner, IncidentJournal, acquireWatchLock, type JournalEntry } from "../src/auto-recovery/watcher";
import { connectOmniPlaywright, type ToolExecutor } from "../src/auto-recovery/omni-client";
import { RecoveryDispatcher } from "../src/auto-recovery/dispatcher";
import { AppLiveGate } from "../src/auto-recovery/app-live";
import { BrowserWindowGate, requiresExistingProjectTab } from "../src/auto-recovery/browser-window";
import { SafeLogsManager } from "../src/auto-recovery/safe-logs";
import { ResumeWorkflow } from "../src/auto-recovery/resume-workflow";

const profile = process.env.CODEX_CHATGPT_WEB_HOME || join(homedir(),".codex-chatgpt-web");
const root = join(profile,"auto-recovery");
const journal = new IncidentJournal(join(root,"journal.json"));
const wait = (ms:number) => new Promise(resolve=>setTimeout(resolve,ms));
const log=(message:string) => console.log("[auto-recovery] "+new Date().toISOString()+" "+message);
const args=new Set(process.argv.slice(2));
let stopping=false;
process.on("SIGINT",()=>{stopping=true;});
process.on("SIGTERM",()=>{stopping=true;});

const status = (entry:JournalEntry) =>
  entry.incident.id+" "+entry.status+" "+entry.incident.source+
  " "+entry.incident.code;

async function doctor(){
  await journal.load();
  const client=await connectOmniPlaywright();
  try {
    const result=await client.call("playwright.browser_tabs",{action:"list"});
    if(!result.includes("### Result"))
      throw new Error("MCP browser_tabs returned an unexpected envelope");
    log("MCP bearer handshake, six-tool allowlist, and read-only browser tab inventory: OK");
    log("Journal entries: "+journal.list().length);
    log("bun run app:live running: "+new AppLiveGate().isRunning());
    log("Activity safe logs path: "+join(root,"safe-logs","latest.jsonl"));
    if (args.has("--inspect-target")) {
      const selected=await new RecoveryDispatcher(client).previewChat();
      log("Verified target conversation: codex-chatgpt-web #"+selected.number+
        " pinned="+selected.pinned+" url="+selected.url);
    }
  }finally{await client.close();}
}
async function watch(){
  await mkdir(root,{recursive:true});
  const release=await acquireWatchLock(join(root,"watcher.lock"));
  let client:ToolExecutor|undefined;
  const scanner=new IncidentScanner({browserTurnRoot:join(profile,"diagnostics","browser-turns")});
  const appLive=new AppLiveGate();
  const browserWindow=new BrowserWindowGate();
  let browserPollSuppressed=false;
  const resumeWorkflow=new ResumeWorkflow(journal,undefined,undefined,
    ()=>appLive.isRunning());
  const safeLogs=new SafeLogsManager(
    join(process.env.APPDATA||join(homedir(),"AppData","Roaming"),"Codex Web GPT","logs","launcher.jsonl"),
    root,
  );
  let lastRuntimeState: boolean|undefined;
  try {
    await journal.load();
    await scanner.initialize(); // Never replay existing historical errors on startup.
    const historic=journal.quarantinePreviousRun();
    if(historic)await journal.save();
    log("Watcher armed. Historical rollout/launcher/browser-turn data baselined.");
    if(historic)log("Quarantined "+historic+
      " previous-run unsent/stale incidents for manual review; no old ChatGPT Send replay.");
    while(!stopping){
      try {
        const incidents=await scanner.scan();
        let added=0;
        for(const incident of incidents) if(journal.add(incident)) {
          added++;log("Queued "+incident.id+" source="+incident.source+" code="+incident.code);
        }
        if(added)await journal.save();
        const live=appLive.isRunning();
        const runtimeChanged=live!==lastRuntimeState;
        if(runtimeChanged){
          log(live?"bun run app:live detected; dispatch enabled.":"bun run app:live NOT running; all new incident dispatch blocked.");
          lastRuntimeState=live;
        }
        const turnChanged=scanner.takeTurnActivityChanged();
        if(live && (turnChanged || runtimeChanged)){
          try{await safeLogs.refresh();}
          catch { log("Activity safe logs refresh unavailable; dispatch will be held if a snapshot is required."); }
        }

        const entry=journal.pending()[0];
        if(!entry){await wait(3000);continue;}
        const now=Date.now();
        if(entry.retryAfter && new Date(entry.retryAfter).getTime()>now){
          await wait(3000);continue;
        }
        try {
          // A detached watcher can outlive the launcher. It must not even
          // open the ChatGPT composer for a new incident when app:live is off.
          if(!live && !["RESTART_PENDING","RESTART_ATTEMPTED",
              "RESTART_VERIFYING"].includes(entry.status)){
            // Do not open/send/poll ChatGPT when app:live is absent.
            // A journaled restart is the only exception, with a fixed local
            // PowerShell terminal helper (never another Send).
            await wait(5_000);
            continue;
          }
          // Playwright's extension backend auto-creates a Chrome "Welcome"
          // tab when browser_tabs(list) is invoked without an attached tab.
          // WAITING_AGENT and uncertain Send receipts are read-only polling;
          // they must NEVER cause that browser bootstrap. Repeated PREPARING
          // attempts also cannot reopen a browser the user has closed.
          const needsExistingBrowser=requiresExistingProjectTab(entry);
          if(needsExistingBrowser && !browserWindow.canPollExistingProjectTab()){
            if(!browserPollSuppressed){
              log("Playwright receipt polling suspended: no existing active project tab in an MCP-owned browser window. No new Welcome tab will be opened.");
              browserPollSuppressed=true;
            }
            await wait(5_000);
            continue;
          }
          if(browserPollSuppressed && needsExistingBrowser){
            log("Playwright project tab returned; read-only receipt polling permitted.");
            browserPollSuppressed=false;
          }
          if(entry.status==="QUEUED"||entry.status==="PREPARING"){
            if(!client)client=await connectOmniPlaywright();
            const dispatcher=new RecoveryDispatcher(client);
            if(entry.attempts>=4){
              journal.update(entry.incident.id,"BLOCKED",{lastIssue:"Four pre-Send failures; manual inspection required."});
              await journal.save();
              log("Blocked after four unsuccessful preparation attempts: "+entry.incident.id);
              continue;
            }
            journal.update(entry.incident.id,"PREPARING",{
              attempts:entry.attempts+1, retryAfter:undefined,
            });
            await journal.save();
            // Snapshot the exact Activity-safe log format for this incident.
            // The agent can read this and the continuously refreshed latest
            // export through its authorized Omni MCP desktop tools.
            const evidence=await safeLogs.snapshot(entry.incident.id);
            const sent=await dispatcher.deliver(entry.incident,async(chatUrl)=>{
              if(!appLive.isRunning())
                throw new Error("app:live stopped before Send; incident remains unsent");
              journal.update(entry.incident.id,"SEND_ATTEMPTED",{chatUrl});
              await journal.save();
            },evidence);
            journal.update(entry.incident.id,"WAITING_AGENT",{chatUrl:sent.chatUrl});
            await journal.save();
            log("Dispatched "+entry.incident.id+" to verified chat "+sent.chatUrl+
              ". Waiting for patch/restart handoff; watcher owns Resume goal.");
          }else if(entry.status==="SEND_ATTEMPTED"||entry.status==="WAITING_AGENT"){
            if(!client)client=await connectOmniPlaywright();
            const dispatcher=new RecoveryDispatcher(client);
            if(!entry.chatUrl){
              journal.update(entry.incident.id,"BLOCKED",{lastIssue:"No verified chat URL after ambiguous Send."});
              await journal.save();continue;
            }
            const result=await dispatcher.pollReport(entry.incident,entry.chatUrl);
            if(result?.kind==="blocked"){
              journal.update(entry.incident.id,result.status,{retryAfter:undefined});
              await journal.save();
              log("Backend blocked incident "+entry.incident.id+": "+result.status);
            }else if(result?.kind==="ready"){
              await resumeWorkflow.accept(entry.incident.id,result.sessions);
              log("Watcher accepted "+result.sessions.length+" verified Codex thread(s) for UIA Resume goal.");
            }else{
              // Avoid repeatedly stealing the browser's current tab while the
              // repair agent may itself be invoking Playwright through Omni.
              journal.update(entry.incident.id,entry.status,{
                retryAfter:new Date(Date.now()+30_000).toISOString(),
              });
              await journal.save();
            }
          }else if(["RESTART_PENDING","RESTART_ATTEMPTED","RESTART_VERIFYING",
              "RESUME_PENDING","RESUME_ATTEMPTED","RESUME_VERIFYING"].includes(entry.status)){
            const step=await resumeWorkflow.tick(entry);
            if(step)log("Incident "+entry.incident.id+": "+step);
          }
        }catch(error){
          const existing=journal.list().find(x=>x.incident.id===entry.incident.id);
          // Unknown Send acknowledgement: hold the existing attempt; NEVER
          // prepare/resubmit it again, including after a watcher restart.
          if(existing?.status==="PREPARING") {
            const msg=error instanceof Error?error.message:"";
            const occupied=msg.includes("assistant is busy") ||
              msg.includes("Existing ChatGPT draft") ||
              msg.includes("app:live stopped before Send");
            const delay=occupied?120_000:Math.min(15*60_000,60_000*Math.max(1,existing.attempts));
            journal.update(entry.incident.id,"PREPARING",{
              // Waiting for an existing ChatGPT reply/draft is not a failed
              // delivery attempt and must never exhaust the preparation budget.
              attempts:occupied?Math.max(0,existing.attempts-1):existing.attempts,
              retryAfter:new Date(Date.now()+delay).toISOString(),
              lastIssue:occupied?"Target busy or app:live stopped; no Send attempted.":
                "MCP preparation failed before Send; may require browser attention.",
            });
            await journal.save();
          }
          if(existing?.status==="RESTART_PENDING"){
            journal.update(entry.incident.id,"RESTART_PENDING",{
              retryAfter:new Date(Date.now()+15_000).toISOString(),
              lastIssue:"PowerShell terminal preflight failed before Ctrl+C",
            });
            await journal.save();
          }
          if(existing?.status==="RESUME_PENDING"){
            journal.update(entry.incident.id,"RESUME_PENDING",{
              retryAfter:new Date(Date.now()+15_000).toISOString(),
              lastIssue:"Codex Desktop UIA navigation failed; no Resume goal click attempted",
            });
            await journal.save();
          }
          log("Incident "+entry.incident.id+" progress paused; state="+
            (existing?.status||"unknown")+"; reason="+
            (error instanceof Error?error.name:"unknown"));
          await client?.close().catch(()=>{});
          client=undefined;
          await wait(5000);
        }
      }catch(error){
        log("Watcher scan/journal error: "+(error instanceof Error?error.name:"unknown"));
        await wait(5000);
      }
      await wait(3000);
    }
  }finally{
    await client?.close().catch(()=>{});
    await release();
    log("Watcher stopped; incident journal retained.");
  }
}

async function main(){
  const mode=process.argv[2]||"help";
  if(mode==="doctor")return doctor();
  if(mode==="status"){
    await journal.load();
    for(const entry of journal.list().slice(-25))console.log(status(entry));
    return;
  }
  if(mode==="watch")return watch();
  console.log("Usage: bun run scripts/auto-recovery.ts doctor|status|watch");
}
await main().catch(error=>{
  console.error("[auto-recovery] Fatal: "+(error instanceof Error?error.message:String(error)));
  process.exitCode=1;
});

