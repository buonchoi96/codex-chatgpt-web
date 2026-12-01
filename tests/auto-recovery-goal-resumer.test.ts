import { afterEach, expect, test } from "bun:test";
import { mkdtemp, mkdir, writeFile, appendFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexGoalResumer } from "../src/auto-recovery/goal-resumer";
import { ResumeWorkflow } from "../src/auto-recovery/resume-workflow";
import { IncidentJournal } from "../src/auto-recovery/watcher";
import { makeIncident } from "../src/auto-recovery/core";
import type { DesktopToolExecutor, AllowedDesktopTool } from "../src/auto-recovery/omni-client";

const thread={sessionId:"01a1e5aa-4010-75f3-8ae2-ec0f0cfec6e5",chatTitle:"Follow Careena project goal"};
const hwnd="394120",pid=8576;
const close: Array<()=>Promise<void>>=[];
afterEach(async()=>{await Promise.allSettled(close.splice(0).map(f=>f()));});
async function fixture(){
  const root=await mkdtemp(join(tmpdir(),"codex-ui-resume-"));
  close.push(()=>rm(root,{recursive:true,force:true}));
  await writeFile(join(root,"session_index.jsonl"),JSON.stringify({
    id:thread.sessionId,thread_name:thread.chatTitle,
  })+"\n");
  const date=new Date();
  const folder=join(root,"sessions",String(date.getFullYear()),
    String(date.getMonth()+1).padStart(2,"0"),
    String(date.getDate()).padStart(2,"0"));
  await mkdir(folder,{recursive:true});
  const rollout=join(folder,"rollout-2026-11-17T00-00-00-"+thread.sessionId+".jsonl");
  await writeFile(rollout,"");
  return {root,rollout};
}
class FakeDesktop implements DesktopToolExecutor {
  commands:string[]=[];
  invoked=false;
  failInvoke=false;
  async close(){}
  async call(name:AllowedDesktopTool,args:Record<string,unknown>):Promise<string>{
    if(name==="desktop.list_windows")return JSON.stringify({
      ok:true,data:{windows:[
        {exe:"C:\\Users\\test\\chrome.exe",hwnd:"123",pid:11,title:"ChatGPT",
          visible:true,rect:{width:1900,height:1000}},
        {exe:"C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1111.2228.0_x64__test\\app\\ChatGPT.exe",
          hwnd,pid,title:"ChatGPT",visible:true,rect:{width:1538,height:1080}},
      ]},
    });
    if(name==="desktop.session_status")return JSON.stringify({
      ok:true,data:args.action==="enable"?{session:"ec8d6a7b-5526-4161-a8e1-42c674219b5b"}:{enabled:false},
    });
    if(name==="desktop.batch_execute"){
      const cmd=String(args.cmd);
      this.commands.push(cmd);
      if(!cmd.includes("-SessionId "+thread.sessionId)||!cmd.includes("-Hwnd "+hwnd) ||
          !cmd.includes("-TargetPid "+pid))throw new Error("Unscoped UIA command");
      if(cmd.includes("-Action navigate"))return JSON.stringify({ok:true,data:{
        running:false,exit_code:0,output:JSON.stringify({
          phase:"READY",sessionId:thread.sessionId,chatTitle:thread.chatTitle,resumeButtons:1,
        })+"\r\n",
      }});
      if(cmd.includes("-Action invoke")){
        this.invoked=true;
        if(this.failInvoke)throw new Error("Lost MCP invoke acknowledgement");
        return JSON.stringify({ok:true,data:{running:false,exit_code:0,
          output:JSON.stringify({phase:"INVOKED",sessionId:thread.sessionId,chatTitle:thread.chatTitle}),
        }});
      }
    }
    throw new Error("Unexpected desktop tool");
  }
}
async function verifiedRestart(journal:IncidentJournal){
  const entry=journal.list()[0]!;
  journal.update(entry.incident.id,"RESUME_PENDING",{
    restartVerifiedAt:new Date().toISOString(),terminalNewLivePid:23456,
  });
  await journal.save();
}
const inc=()=>makeIncident({
  source:"browser-turn",sourcePath:"C:/browser/trace/20-turn-failed.json",
  detectedAt:new Date().toISOString(),traceId:"0123456789ab",code:"browser_turn_failed",
});
test("UIA controller validates Codex window identity and thread before any click",async()=>{
  const {root}=await fixture();
  const mock=new FakeDesktop();
  const runner=new CodexGoalResumer(mock,root);
  await runner.navigateAndInspect(thread);
  expect(mock.invoked).toBe(false);
  expect(mock.commands).toHaveLength(1);
  expect(mock.commands[0]).toContain("codex-chatgpt-web");
  await runner.invokeResumeGoal(thread);
  expect(mock.invoked).toBe(true);
  expect(mock.commands).toHaveLength(2);
  await expect(runner.navigateAndInspect({...thread,chatTitle:"Wrong target"}))
    .rejects.toThrow("session index");
});
test("Journal records resume attempt before UIA click and resolves only after fresh Codex task_started",async()=>{
  const {root,rollout}=await fixture();
  const file=join(root,"journal.json");
  const journal=new IncidentJournal(file);
  journal.add(inc());await journal.save();
  const mock=new FakeDesktop();
  const workflow=new ResumeWorkflow(journal,async()=>mock,root,()=>true);
  const id=inc().id;
  await workflow.accept(id,[thread]);
  expect(journal.list()[0]?.status).toBe("RESTART_PENDING");
  await verifiedRestart(journal);
  let entry=journal.list()[0]!;
  expect(entry.status).toBe("RESUME_PENDING");
  await workflow.tick(entry);
  entry=journal.list()[0]!;
  expect(entry.status).toBe("RESUME_VERIFYING");
  expect(entry.resumeAttemptedAt).toBeTruthy();
  expect(mock.commands.filter(x=>x.includes("-Action invoke"))).toHaveLength(1);
  const started=new Date(Date.now()+1000).toISOString();
  await appendFile(rollout,JSON.stringify({
    timestamp:started,type:"event_msg",payload:{type:"task_started"},
  })+"\n");
  await workflow.tick(entry);
  entry=journal.list()[0]!;
  expect(entry.status).toBe("RESOLVED");
  expect(entry.resumeCursor).toBe(1);
  expect(mock.commands.filter(x=>x.includes("-Action invoke"))).toHaveLength(1);
});
test("Ambiguous InvokePattern result is NEVER automatically clicked again",async()=>{
  const {root}=await fixture();
  const journal=new IncidentJournal(join(root,"journal.json"));
  journal.add(inc());
  const mock=new FakeDesktop();mock.failInvoke=true;
  const workflow=new ResumeWorkflow(journal,async()=>mock,root,()=>true);
  const id=inc().id;
  await workflow.accept(id,[thread]);
  await verifiedRestart(journal);
  await expect(workflow.tick(journal.list()[0]!)).rejects.toThrow("acknowledgement");
  let entry=journal.list()[0]!;
  expect(entry.status).toBe("RESUME_ATTEMPTED");
  expect(entry.resumeAttemptedAt).toBeTruthy();
  mock.failInvoke=false;
  await workflow.tick(entry);
  entry=journal.list()[0]!;
  expect(entry.status).toBe("RESUME_ATTEMPTED");
  expect(mock.commands.filter(x=>x.includes("-Action invoke"))).toHaveLength(1);
});


test("Launcher stop between deeplink and InvokePattern blocks Resume goal click",async()=>{
  const {root}=await fixture();
  const journal=new IncidentJournal(join(root,"journal.json"));
  journal.add(inc());
  const mock=new FakeDesktop();
  const workflow=new ResumeWorkflow(journal,async()=>mock,root,()=>false);
  await workflow.accept(inc().id,[thread]);
  await verifiedRestart(journal);
  await expect(workflow.tick(journal.list()[0]!)).rejects.toThrow("app:live stopped");
  expect(mock.invoked).toBe(false);
  expect(journal.list()[0]?.status).toBe("RESUME_PENDING");
  expect(mock.commands.filter(x=>x.includes("-Action invoke"))).toHaveLength(0);
});

test("Backend handoff must include source rollout session when its ID is known",async()=>{
  const {root}=await fixture();
  const journal=new IncidentJournal(join(root,"journal.json"));
  const origin=makeIncident({
    source:"codex-rollout",
    sourcePath:"E:/Codex/sessions/rollout.jsonl",
    detectedAt:new Date().toISOString(),
    sessionId:thread.sessionId,turnId:"turn-abc",code:"stream_failure",
  });
  journal.add(origin);
  const mock=new FakeDesktop();
  const workflow=new ResumeWorkflow(journal,async()=>mock,root,()=>true);
  const unrelated={
    sessionId:"01a1e5ac-c9d0-7030-888c-41ab26601a09",
    chatTitle:"Follow GIL research goal",
  };
  await expect(workflow.accept(origin.id,[unrelated])).rejects.toThrow("omitted");
  expect(journal.list()[0]?.status).toBe("QUEUED");
  expect(mock.commands).toHaveLength(0);
});
