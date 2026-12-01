import { readFile, readdir, open } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import type { DesktopToolExecutor } from "./omni-client";
import { SESSION_ID_RE, validateResumeTargets, type ResumeTarget } from "./handoff";

type DesktopWindow = { hwnd:string;pid:number;title:string;exe:string;visible:boolean;
  rect?:{width:number;height:number} };
type OmniResponse = { ok:boolean;data?:Record<string,unknown>;error?:Record<string,unknown> };
const CODEX_WINDOWS_APP=/(?:^|[\\/])OpenAI\.Codex_[^\\/]+[\\/]app[\\/]ChatGPT\.exe$/i;
const REPO=fileURLToPath(new URL("../../",import.meta.url)).replace(/[\\/]$/,"");
const boundedPath=(path:string):boolean=>/^[A-Za-z]:\\/.test(path) && path.length<512 && !/[";$&|<>\r\n]/.test(path);
function unwrap(raw:string):OmniResponse{
  let response:unknown;
  try{response=JSON.parse(raw);}catch{throw new Error("Desktop MCP response is not JSON");}
  if(!response || typeof response!=="object" || Array.isArray(response) ||
      typeof (response as OmniResponse).ok!=="boolean")
    throw new Error("Desktop MCP response envelope unrecognized");
  const value=response as OmniResponse;
  if(!value.ok)throw new Error("Desktop MCP call did not complete successfully");
  return value;
}
const pause=(ms:number)=>new Promise(r=>setTimeout(r,ms));

export class CodexGoalResumer {
  constructor(private readonly tools:DesktopToolExecutor,
    readonly codexHome=process.env.CODEX_HOME||"E:\\Codex"){}
  async verifySessionIndex(targets:ResumeTarget[]){
    const source=await readFile(join(this.codexHome,"session_index.jsonl"),"utf8");
    return validateResumeTargets(targets,source);
  }
  private async attach():Promise<{window:DesktopWindow;nativeSession?:string}>{
    const listing=unwrap(await this.tools.call("desktop.list_windows",{}));
    const candidates=((listing.data?.windows||[]) as DesktopWindow[]).filter(w=>
      w && w.visible===true && w.title==="ChatGPT" &&
      CODEX_WINDOWS_APP.test(w.exe||"") && /^\d+$/.test(w.hwnd) &&
      Number.isSafeInteger(w.pid)&&w.pid>0);
    if(!candidates.length)throw new Error("No verified visible packaged Codex Desktop main window");
    const sorted=candidates.sort((a,b)=>
      ((b.rect?.width||0)*(b.rect?.height||0))-
      ((a.rect?.width||0)*(a.rect?.height||0)));
    const window=sorted[0]!;
    // Native desktop attach is preferred; if it rejects focus, the fixed
    // UIA script still attaches by HWND and revalidates owner identity.
    let nativeSession:string|undefined;
    try{
      const res=unwrap(await this.tools.call("desktop.session_status",{
        action:"enable",mode:"desktop",pid:window.pid,hwnd:window.hwnd,
        title:"Codex Goal Auto-Recovery",
      }));
      const session=res.data?.session;
      if(typeof session==="string" && /^[a-f0-9-]{36}$/i.test(session))nativeSession=session;
    }catch{/* Native focus may be denied; UIAutomation.FromHandle is fallback */}
    return {window,nativeSession};
  }
  private async runUIA(action:"navigate"|"invoke", target:ResumeTarget):Promise<void>{
    if(!SESSION_ID_RE.test(target.sessionId))throw new Error("Invalid Codex session ID");
    await this.verifySessionIndex([target]);
    if(!boundedPath(REPO) || !boundedPath(this.codexHome))
      throw new Error("Unsafe local Windows workspace path for UIA helper");
    const attached=await this.attach();
    try {
      const command=[
        "powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass",
        "-File \""+join(REPO,"scripts","auto-recovery-uia.ps1")+"\"",
        "-Action "+action,
        "-SessionId "+target.sessionId,
        "-TargetPid "+attached.window.pid,
        "-Hwnd "+attached.window.hwnd,
        "-CodexHome \""+this.codexHome+"\"",
      ].join(" ");
      const result=unwrap(await this.tools.call("desktop.batch_execute",{
        cmd:command,workdir:REPO,yield_time_ms:18000,max_output_tokens:450,
      }));
      if(result.data?.running===true || result.data?.exit_code!==0)
        throw new Error("UIA helper failed or has an unresolved asynchronous process");
      const output=result.data?.output;
      if(typeof output!=="string")throw new Error("UIA helper response missing");
      let evidence:unknown;
      try{evidence=JSON.parse(output.trim());}
      catch{throw new Error("UIA helper returned invalid proof");}
      const proof=evidence as Record<string,unknown>;
      if(proof.phase!==(action==="navigate"?"READY":"INVOKED") ||
        proof.sessionId!==target.sessionId || proof.chatTitle!==target.chatTitle)
        throw new Error("UIA helper did not confirm the exact requested Codex thread");
    }finally{
      if(attached.nativeSession){
        await this.tools.call("desktop.session_status",{
          action:"disable",session:attached.nativeSession,
        }).catch(()=>{});
      }
    }
  }
  async navigateAndInspect(target:ResumeTarget):Promise<void>{
    await this.runUIA("navigate",target);
  }
  /** One-shot non-idempotent operation. Caller must journal ATTEMPTED first. */
  async invokeResumeGoal(target:ResumeTarget):Promise<void>{
    await this.runUIA("invoke",target);
  }
  /**
   * Independent confirmation: a NEW Codex task_started in this exact
   * session's rollout after the UIA invocation, never a stale prior turn.
   */
  async hasResumeAcknowledgement(target:ResumeTarget, invokedAt:string):Promise<boolean>{
    if(!SESSION_ID_RE.test(target.sessionId))return false;
    const folders:string[]=[];
    let years:string[];
    try{years=await readdir(join(this.codexHome,"sessions"));}catch{return false;}
    for(const year of years.filter(x=>/^\d{4}$/.test(x))){
      let months:string[];try{months=await readdir(join(this.codexHome,"sessions",year));}catch{continue;}
      for(const month of months.filter(x=>/^\d{2}$/.test(x))){
        let days:string[];try{days=await readdir(join(this.codexHome,"sessions",year,month));}catch{continue;}
        for(const day of days.filter(x=>/^\d{2}$/.test(x))){
          folders.push(join(this.codexHome,"sessions",year,month,day));
        }
      }
    }
    const minTime=Date.parse(invokedAt)-1000;
    for(const folder of folders){
      let files:string[];try{files=await readdir(folder);}catch{continue;}
      const name=files.find(x=>x.endsWith(target.sessionId+".jsonl") && x.startsWith("rollout-"));
      if(!name)continue;
      const path=join(folder,name),handle=await open(path,"r");
      try{
        const info=await handle.stat();
        const count=Math.min(info.size,2*1024*1024);
        const b=Buffer.alloc(count);
        await handle.read(b,0,count,info.size-count);
        for(const line of b.toString("utf8").split(/\r?\n/)){
          let item:unknown;
          try{item=JSON.parse(line);}catch{continue;}
          const r=item as {type?:string;timestamp?:string;payload?:{type?:string}};
          if(r.type==="event_msg" && r.payload?.type==="task_started" &&
            typeof r.timestamp==="string" && Date.parse(r.timestamp)>=minTime)return true;
        }
      }finally{await handle.close();}
    }
    return false;
  }
}

