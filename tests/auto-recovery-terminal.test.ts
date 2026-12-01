import {afterEach,expect,test} from "bun:test";
import {mkdtemp,writeFile,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {TerminalRestarter,type TerminalOwnership} from "../src/auto-recovery/terminal-restart";
import {ResumeWorkflow,type RestartDriver} from "../src/auto-recovery/resume-workflow";
import {IncidentJournal} from "../src/auto-recovery/watcher";
import {makeIncident} from "../src/auto-recovery/core";
import type {DesktopToolExecutor,AllowedDesktopTool} from "../src/auto-recovery/omni-client";

const thread={sessionId:"01a1e5aa-4010-75f3-8ae2-ec0f0cfec6e5",chatTitle:"Follow Careena project goal"};
const cleanup:Array<()=>Promise<void>>=[];
afterEach(async()=>{await Promise.allSettled(cleanup.splice(0).map(f=>f()));});
async function fixture(){
 const folder=await mkdtemp(join(tmpdir(),"codex-terminal-"));
 cleanup.push(()=>rm(folder,{force:true,recursive:true}));
 await writeFile(join(folder,"session_index.jsonl"),
   JSON.stringify({id:thread.sessionId,thread_name:thread.chatTitle})+"\n");
 const journal=new IncidentJournal(join(folder,"journal.json"));
 const incident=makeIncident({source:"codex-rollout",sourcePath:"E:/Codex/sessions/x.jsonl",
  detectedAt:new Date().toISOString(),sessionId:thread.sessionId,code:"stream_failure"});
 journal.add(incident); await journal.save();
 return {folder,journal,incident};
}
class FakeDesktop implements DesktopToolExecutor{
 commands:string[]=[];
 async close(){}
 async call(name:AllowedDesktopTool,args:Record<string,unknown>){
  if(name!=="desktop.batch_execute")throw new Error("Unexpected UIA tool invocation");
  const cmd=String(args.cmd);
  this.commands.push(cmd);
  let output:unknown;
  if(cmd.includes("-Action inspect"))
    output={phase:"INSPECTED",mode:"existing",shellPid:12012,livePid:14904};
  else if(cmd.includes("-Action restart"))
    output={phase:"REQUESTED",mode:"existing",shellPid:12012,oldPid:14904};
  else if(cmd.includes("-Action verify"))
    output={phase:"VERIFY",ready:true,shellPid:12012,newPid:29000};
  else throw new Error("Unknown PowerShell action");
  return JSON.stringify({ok:true,data:{running:false,exit_code:0,output:JSON.stringify(output)+"\r\n"}});
 }
}
class FakeRestarter implements RestartDriver{
 starts=0;inspects=0;checks=0;failAfterSend=false;mode:"existing"|"new"="existing";
 observedStatus:string|undefined;
 constructor(private readonly journal:IncidentJournal){}
 async inspect(){
  this.inspects++;
  return {mode:this.mode,shellPid:this.mode==="existing"?12012:0,
    livePid:this.mode==="existing"?14904:0} as TerminalOwnership;
 }
 async restart(){
  this.starts++;
  this.observedStatus=this.journal.list()[0]?.status;
  if(this.failAfterSend)throw new Error("MCP lost terminal restart acknowledgement");
  return {phase:"REQUESTED" as const,mode:this.mode,
    shellPid:this.mode==="existing"?12012:29000,oldPid:this.mode==="existing"?14904:0};
 }
 async verify(){
  this.checks++;
  return {phase:"VERIFY" as const,ready:true,shellPid:12012,newPid:29000};
 }
}
test("Omni terminal controller only executes the fixed helper with validated PID and UUID",async()=>{
 const fake=new FakeDesktop(),controller=new TerminalRestarter(fake);
 const id="0123456789abcdef0123";
 const owned=await controller.inspect(id);
 expect(owned).toEqual({mode:"existing",shellPid:12012,livePid:14904});
 await controller.restart(id,owned);
 expect(await controller.verify(id,owned,new Date().toISOString()))
  .toMatchObject({ready:true,newPid:29000});
 expect(fake.commands).toHaveLength(3);
 expect(fake.commands.every(x=>x.includes("scripts\\auto-recovery-terminal.ps1") &&
   x.includes("-IncidentId "+id))).toBe(true);
 expect(fake.commands[1]).toContain("-ShellPid 12012 -LivePid 14904");
 await expect(controller.inspect("INVALID; rm -rf")).rejects.toThrow("Invalid");
});
test("Watcher journals restart BEFORE Ctrl+C, verifies new launcher, then unlocks UIA stage",async()=>{
 const {folder,journal,incident}=await fixture();
 const fake=new FakeRestarter(journal);
 const connect=async()=>({call:async()=>{throw new Error("unexpected")},close:async()=>{}}) as DesktopToolExecutor;
 const flow=new ResumeWorkflow(journal,connect,folder,()=>true,()=>fake);
 await flow.accept(incident.id,[thread]);
 expect(journal.list()[0]?.status).toBe("RESTART_PENDING");
 await flow.tick(journal.list()[0]!);
 expect(journal.list()[0]?.status).toBe("RESTART_VERIFYING");
 expect(fake.observedStatus).toBe("RESTART_ATTEMPTED");
 expect(fake.starts).toBe(1);
 expect(journal.list()[0]?.terminalOldLivePid).toBe(14904);
 await flow.tick(journal.list()[0]!);
 const state=journal.list()[0]!;
 expect(state.status).toBe("RESUME_PENDING");
 expect(state.restartVerifiedAt).toBeTruthy();
 expect(state.terminalNewLivePid).toBe(29000);
 expect(fake.starts).toBe(1);
});
test("Ambiguous Ctrl+C result NEVER triggers a second restart on journal reload",async()=>{
 const {folder,journal,incident}=await fixture();
 const fake=new FakeRestarter(journal);fake.failAfterSend=true;
 const connect=async()=>({call:async()=>{throw new Error("unexpected")},close:async()=>{}}) as DesktopToolExecutor;
 const flow=new ResumeWorkflow(journal,connect,folder,()=>true,()=>fake);
 await flow.accept(incident.id,[thread]);
 await expect(flow.tick(journal.list()[0]!)).rejects.toThrow("acknowledgement");
 expect(journal.list()[0]?.status).toBe("RESTART_ATTEMPTED");
 const recovered=new IncidentJournal(join(folder,"journal.json"));await recovered.load();
 const next=new ResumeWorkflow(recovered,connect,folder,()=>true,()=>fake);
 await next.tick(recovered.list()[0]!);
 expect(recovered.list()[0]?.status).toBe("RESUME_PENDING");
 expect(fake.starts).toBe(1);
 expect(fake.checks).toBe(1);
});
test("Unacknowledged newly created PowerShell cannot be adopted or started again",async()=>{
 const {folder,journal,incident}=await fixture();
 const fake=new FakeRestarter(journal);fake.mode="new";fake.failAfterSend=true;
 const connect=async()=>({call:async()=>{throw new Error("unexpected")},close:async()=>{}}) as DesktopToolExecutor;
 const flow=new ResumeWorkflow(journal,connect,folder,()=>true,()=>fake);
 await flow.accept(incident.id,[thread]);
 await expect(flow.tick(journal.list()[0]!)).rejects.toThrow("acknowledgement");
 await flow.tick(journal.list()[0]!);
 expect(journal.list()[0]?.status).toBe("MANUAL_ACTION_REQUIRED");
 expect(fake.starts).toBe(1);
 expect(fake.checks).toBe(0);
});

