import { fileURLToPath } from "node:url";
import { join } from "node:path";
import type { DesktopToolExecutor } from "./omni-client";

export type TerminalOwnership = {
  mode: "existing" | "new"; shellPid: number; livePid: number;
};
export type TerminalRestartProof = {
  phase: "REQUESTED"; mode: "existing" | "new"; shellPid: number; oldPid: number;
};
export type TerminalVerify = { phase:"VERIFY"; ready:boolean; newPid:number; shellPid:number };
const REPO=fileURLToPath(new URL("../../",import.meta.url)).replace(/[\\/]$/,"");
const safePath=(path:string)=>/^[A-Za-z]:\\/.test(path) && path.length<500 &&
  !/[";$&|<>\r\n]/.test(path);
const validPid=(pid:unknown)=>Number.isInteger(pid) && Number(pid)>=0 && Number(pid)<2**32;

export class TerminalRestarter {
  constructor(private readonly tools: DesktopToolExecutor,readonly repo=REPO) {}
  private async execute(
    action:"inspect"|"restart"|"verify",incidentId:string,
    state:TerminalOwnership={mode:"new",shellPid:0,livePid:0},
    attemptedAt?:string,
  ):Promise<Record<string,unknown>>{
    if(!/^[a-f0-9]{20}$/.test(incidentId) || !safePath(this.repo))
      throw new Error("Invalid local terminal recovery request");
    if(!validPid(state.shellPid) || !validPid(state.livePid))
      throw new Error("Invalid PowerShell/Bun ownership PID");
    if(attemptedAt && (!Number.isFinite(Date.parse(attemptedAt)) ||
        !/^\d{4}-\d\d-\d\dT/.test(attemptedAt)))
      throw new Error("Invalid saved restart timestamp");
    const command=[
      "powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass",
      '-File "'+join(this.repo,"scripts","auto-recovery-terminal.ps1")+'"',
      "-Action "+action,
      "-IncidentId "+incidentId,
      '-Repository "'+this.repo+'"',
      "-Mode "+state.mode,
      "-ShellPid "+state.shellPid,
      "-LivePid "+state.livePid,
      ...(attemptedAt?["-AttemptedAt "+attemptedAt]:[]),
    ].join(" ");
    let env=this.unwrap(await this.tools.call("desktop.batch_execute",{
      cmd:command,workdir:this.repo,yield_time_ms:45_000,max_output_tokens:700,
    }));
    for(let n=0;n<5 && env.data?.running===true;n++){
      const id=env.data.session_id;
      if(typeof id!=="string" || !/^[a-f0-9-]{36}$/i.test(id))
        throw new Error("Unverified in-flight terminal helper session");
      env=this.unwrap(await this.tools.call("desktop.write_stdin",{
        session_id:id,chars:"",yield_time_ms:15_000,max_output_tokens:700,
      }));
    }
    if(env.data?.running===true || env.data?.exit_code!==0)
      throw new Error("PowerShell terminal recovery helper did not finish successfully");
    const output=env.data?.output;
    if(typeof output!=="string") throw new Error("Terminal helper returned no output");
    let parsed:unknown;
    try{parsed=JSON.parse(output.trim());}
    catch{throw new Error("Terminal helper returned unparseable proof");}
    if(!parsed || typeof parsed!=="object" || Array.isArray(parsed))
      throw new Error("Terminal helper proof was not a record");
    return parsed as Record<string,unknown>;
  }
  private unwrap(value:string):{ok:boolean;data:Record<string,unknown>}{
    let r:unknown;
    try{r=JSON.parse(value);}catch{throw new Error("Unexpected Omni Desktop terminal response");}
    if(!r||typeof r!=="object"||Array.isArray(r)||(r as {ok?:boolean}).ok!==true)
      throw new Error("Omni Desktop terminal operation failed");
    const d=(r as {data?:unknown}).data;
    if(!d||typeof d!=="object"||Array.isArray(d))
      throw new Error("Omni terminal response data missing");
    return {ok:true,data:d as Record<string,unknown>};
  }
  async inspect(incidentId:string):Promise<TerminalOwnership>{
    const r=await this.execute("inspect",incidentId);
    if(r.phase!=="INSPECTED" || (r.mode!=="new"&&r.mode!=="existing") ||
       !validPid(r.shellPid)||!validPid(r.livePid) ||
       (r.mode==="existing" && (Number(r.shellPid)===0||Number(r.livePid)===0)) ||
       (r.mode==="new" && (Number(r.shellPid)!==0||Number(r.livePid)!==0)))
      throw new Error("Terminal ownership evidence inconsistent");
    return {mode:r.mode,shellPid:Number(r.shellPid),livePid:Number(r.livePid)};
  }
  /** One-shot non-idempotent restart: caller MUST journal ATTEMPTED before this. */
  async restart(incidentId:string,owner:TerminalOwnership):Promise<TerminalRestartProof>{
    const r=await this.execute("restart",incidentId,owner);
    if(r.phase!=="REQUESTED" || r.mode!==owner.mode ||
       !validPid(r.shellPid) || Number(r.shellPid)===0 ||
       r.oldPid!==owner.livePid ||
       (owner.mode==="existing" && r.shellPid!==owner.shellPid))
      throw new Error("Terminal restart request acknowledgement invalid");
    return {phase:"REQUESTED",mode:owner.mode,
      shellPid:Number(r.shellPid),oldPid:Number(r.oldPid)};
  }
  async verify(incidentId:string,ownership:TerminalOwnership,attemptedAt:string):Promise<TerminalVerify>{
    const r=await this.execute("verify",incidentId,ownership,attemptedAt);
    if(r.phase!=="VERIFY" || typeof r.ready!=="boolean" ||
      !validPid(r.newPid) || r.shellPid!==ownership.shellPid)
      throw new Error("Invalid terminal restart verification proof");
    return {phase:"VERIFY",ready:r.ready,newPid:Number(r.newPid),shellPid:Number(r.shellPid)};
  }
}

