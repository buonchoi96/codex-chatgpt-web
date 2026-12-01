import { connectOmniDesktop, type DesktopToolExecutor } from "./omni-client";
import { CodexGoalResumer } from "./goal-resumer";
import { TerminalRestarter, type TerminalOwnership } from "./terminal-restart";
import type { ResumeTarget } from "./handoff";
import { IncidentJournal, type JournalEntry } from "./watcher";
import { AppLiveGate } from "./app-live";

export type RestartDriver=Pick<TerminalRestarter,"inspect"|"restart"|"verify">;
export class ResumeWorkflow {
  constructor(private readonly journal:IncidentJournal,
    private readonly connect:()=>Promise<DesktopToolExecutor>=connectOmniDesktop,
    private readonly codexHome=process.env.CODEX_HOME||"E:\\Codex",
    private readonly appLive:()=>boolean=()=>new AppLiveGate().isRunning(),
    private readonly makeRestarter:(client:DesktopToolExecutor)=>RestartDriver=
      client=>new TerminalRestarter(client)) {}
  async accept(incidentId:string,targets:ResumeTarget[]):Promise<void> {
    const origin=this.journal.list().find(e=>e.incident.id===incidentId)?.incident;
    if(!origin)throw new Error("Unknown incident in goal resume journal");
    if(origin.sessionId && !targets.some(t=>
      t.sessionId.toLowerCase()===origin.sessionId?.toLowerCase()))
      throw new Error("Backend handoff omitted the explicitly failed Codex session");
    const client=await this.connect();
    try{
      const runner=new CodexGoalResumer(client,this.codexHome);
      await runner.verifySessionIndex(targets);
    }finally{await client.close();}
    this.journal.update(incidentId,"RESTART_PENDING",{
      resumeTargets:targets,resumeCursor:0,resumeAttempts:0,
      resumeAttemptedAt:undefined,terminalRestartAttempts:0,
      terminalAttemptedAt:undefined,retryAfter:undefined,
    });
    await this.journal.save();
  }
  async tick(entry:JournalEntry):Promise<string|undefined>{
    const targets=entry.resumeTargets||[];
    const cursor=entry.resumeCursor||0;
    const target=targets[cursor];
    if(!target || targets.length===0){
      this.journal.update(entry.incident.id,"MANUAL_ACTION_REQUIRED",{
        lastIssue:"No validated resume target remains in journal",retryAfter:undefined,
      });
      await this.journal.save();
      return "Missing resume target";
    }
    const restarting=["RESTART_PENDING","RESTART_ATTEMPTED","RESTART_VERIFYING"].includes(entry.status);
    if(entry.status==="RESTART_PENDING" && (entry.terminalRestartAttempts||0)>=4){
      this.journal.update(entry.incident.id,"MANUAL_ACTION_REQUIRED",{
        lastIssue:"Four PowerShell terminal preflight failures; no Ctrl+C sent",
        retryAfter:undefined,
      });
      await this.journal.save();
      return "Unable to establish PowerShell terminal ownership";
    }
    if(entry.status==="RESUME_PENDING" && (entry.resumeAttempts||0)>=4){
      this.journal.update(entry.incident.id,"MANUAL_ACTION_REQUIRED",{
        lastIssue:"Four UIA navigation failures, no Resume goal clicks performed",
        retryAfter:undefined,
      });
      await this.journal.save();
      return "UIA navigation blocked";
    }
    const client=await this.connect();
    try{
      if(restarting){
        const terminal=this.makeRestarter(client);
        if(entry.status==="RESTART_PENDING"){
          this.journal.update(entry.incident.id,"RESTART_PENDING",{
            terminalRestartAttempts:(entry.terminalRestartAttempts||0)+1,
          });
          await this.journal.save();
          const owned=await terminal.inspect(entry.incident.id);
          // Persist exact console identity before Ctrl+C and command injection.
          // An uncertain result MUST NOT trigger another terminal.restart().
          const at=new Date().toISOString();
          this.journal.update(entry.incident.id,"RESTART_ATTEMPTED",{
            terminalMode:owned.mode,terminalShellPid:owned.shellPid,
            terminalOldLivePid:owned.livePid,terminalAttemptedAt:at,
            retryAfter:undefined,
          });
          await this.journal.save();
          const requested=await terminal.restart(entry.incident.id,owned);
          this.journal.update(entry.incident.id,"RESTART_VERIFYING",{
            terminalShellPid:requested.shellPid,retryAfter:undefined,
          });
          await this.journal.save();
          return "PowerShell app:live restart issued; verifying new launcher";
        }
        const at=entry.terminalAttemptedAt,mode=entry.terminalMode;
        if(!at || !Number.isFinite(Date.parse(at)) ||
           (mode!=="existing" && mode!=="new")){
          this.journal.update(entry.incident.id,"MANUAL_ACTION_REQUIRED",{
            lastIssue:"Incomplete terminal attempt journal; never replay Ctrl+C",
            retryAfter:undefined,
          });
          await this.journal.save();
          return "Terminal restart unverified";
        }
        const identity:TerminalOwnership={
          mode,shellPid:entry.terminalShellPid||0,livePid:entry.terminalOldLivePid||0,
        };
        if(identity.shellPid===0){
          // A new PowerShell window might have been started, but the MCP
          // acknowledgement containing its PID was lost. Never adopt an
          // unrelated user's terminal or dispatch a second start.
          this.journal.update(entry.incident.id,"MANUAL_ACTION_REQUIRED",{
            lastIssue:"New PowerShell shell PID was not acknowledged; unsafe to adopt or restart",
            retryAfter:undefined,
          });
          await this.journal.save();
          return "Uncertain PowerShell window ownership; manual verification required";
        }
        const proof=await terminal.verify(entry.incident.id,identity,at);
        if(proof.ready && proof.newPid>0 && this.appLive()){
          this.journal.update(entry.incident.id,"RESUME_PENDING",{
            terminalShellPid:proof.shellPid,terminalNewLivePid:proof.newPid,
            restartVerifiedAt:new Date().toISOString(),
            retryAfter:undefined,
          });
          await this.journal.save();
          return "PowerShell restarted; new launcher verified before Codex /goal";
        }
        if(Date.now()-Date.parse(at)>180_000){
          this.journal.update(entry.incident.id,"MANUAL_ACTION_REQUIRED",{
            lastIssue:"New launcher not verified within three minutes; never repeat Ctrl+C",
            retryAfter:undefined,
          });
          await this.journal.save();
          return "Terminal restart verification timeout";
        }
        this.journal.update(entry.incident.id,entry.status,{
          retryAfter:new Date(Date.now()+8_000).toISOString(),
        });
        await this.journal.save();
        return undefined;
      }
      const runner=new CodexGoalResumer(client,this.codexHome);
      if(entry.status==="RESUME_PENDING"){
        if(!entry.restartVerifiedAt || !entry.terminalNewLivePid)
          throw new Error("New launcher not independently verified; refusing Resume goal");
        const attempts=(entry.resumeAttempts||0)+1;
        this.journal.update(entry.incident.id,"RESUME_PENDING",{
          resumeAttempts:attempts,
          retryAfter:new Date(Date.now()+15_000).toISOString(),
        });
        await this.journal.save();
        await runner.navigateAndInspect(target);
        if(!this.appLive())throw new Error("app:live stopped before Resume goal InvokePattern");
        // This is the last write BEFORE a non-idempotent UIA InvokePattern.
        const attemptTime=new Date().toISOString();
        this.journal.update(entry.incident.id,"RESUME_ATTEMPTED",{
          resumeAttemptedAt:attemptTime,retryAfter:undefined,
        });
        await this.journal.save();
        await runner.invokeResumeGoal(target);
        this.journal.update(entry.incident.id,"RESUME_VERIFYING");
        await this.journal.save();
        return "Resume goal invoked for "+target.sessionId+"; checking Codex acknowledgement";
      }
      const timestamp=entry.resumeAttemptedAt;
      if(!timestamp || !Number.isFinite(Date.parse(timestamp))){
        this.journal.update(entry.incident.id,"MANUAL_ACTION_REQUIRED",{
          lastIssue:"Incomplete UIA attempt journal record; no replay",retryAfter:undefined,
        });
        await this.journal.save();
        return "Unverified UIA attempt";
      }
      if(await runner.hasResumeAcknowledgement(target,timestamp)){
        if(cursor+1===targets.length){
          this.journal.update(entry.incident.id,"RESOLVED",{
            resumeCursor:targets.length,retryAfter:undefined,
          });
          await this.journal.save();
          return "All "+targets.length+" Codex /goal sessions verified resumed";
        }
        this.journal.update(entry.incident.id,"RESUME_PENDING",{
          resumeCursor:cursor+1,resumeAttempts:0,
          resumeAttemptedAt:undefined,retryAfter:undefined,
        });
        await this.journal.save();
        return "Resume confirmed; advancing to next Codex session";
      }
      if(Date.now()-Date.parse(timestamp)>120_000){
        this.journal.update(entry.incident.id,"MANUAL_ACTION_REQUIRED",{
          lastIssue:"No fresh task_started observed; click not repeated",
          retryAfter:undefined,
        });
        await this.journal.save();
        return "Resume acknowledgement timeout";
      }
      this.journal.update(entry.incident.id,entry.status,{
        retryAfter:new Date(Date.now()+7_000).toISOString(),
      });
      await this.journal.save();
      return undefined;
    }finally{await client.close();}
  }
}

