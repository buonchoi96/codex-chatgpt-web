import { afterEach, expect, test } from "bun:test";
import { mkdtemp, mkdir, writeFile, appendFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IncidentScanner, IncidentJournal, acquireWatchLock } from "../src/auto-recovery/watcher";
import { makeIncident } from "../src/auto-recovery/core";

const cleanups: Array<()=>Promise<void>> = [];
afterEach(async () => {
  await Promise.allSettled(cleanups.splice(0).map(x=>x()));
});
const folder=async () => {
  const path=await mkdtemp(join(tmpdir(),"codex-recovery-"));
  cleanups.push(()=>rm(path,{force:true,recursive:true}));
  return path;
};
const stamp=() => {
  const d=new Date();
  return [String(d.getFullYear()),String(d.getMonth()+1).padStart(2,"0"),
    String(d.getDate()).padStart(2,"0")];
};
const terminalError = (turnId:string) => JSON.stringify({
  type:"event_msg",payload:{type:"task_complete",turn_id:turnId,error:{
    message:"PRIVATE ERROR SHOULD NOT GO TO JOURNAL",codex_error_info:{type:"stream_failure"},
  }},
})+"\n";

test("Live scanner tails new JSONL lines, handles partial lines, correlates trace sources and does not replay", async()=>{
  const home=await folder();
  const codex=join(home,"Codex");
  const dir=join(codex,"sessions",...stamp());
  const launch=join(home,"launcher.jsonl");
  const browser=join(home,"browser-turns");
  await mkdir(dir,{recursive:true});
  await mkdir(browser);
  const rollout=join(dir,"rollout-2026-11-17T00-00-00-12345678-aabb-ccdd-eeff-001122334455.jsonl");
  await writeFile(rollout,terminalError("historical"));
  await writeFile(launch,"");
  const scanner=new IncidentScanner({codexHome:codex,launcherLog:launch,browserTurnRoot:browser});
  await scanner.initialize();
  expect(await scanner.scan()).toEqual([]);
  expect(scanner.takeTurnActivityChanged()).toBe(false);
  await appendFile(rollout, JSON.stringify({
    type:"event_msg",payload:{type:"task_started",turn_id:"new-turn"},
  })+"\n");
  expect(await scanner.scan()).toEqual([]);
  expect(scanner.takeTurnActivityChanged()).toBe(true);
  expect(scanner.takeTurnActivityChanged()).toBe(false);
  const newLine=terminalError("turn-a");
  await appendFile(rollout,newLine.slice(0,newLine.length-9));
  expect(await scanner.scan()).toEqual([]);
  await appendFile(rollout,newLine.slice(newLine.length-9));
  const x=await scanner.scan();
  expect(x).toHaveLength(1);
  expect(x[0]?.turnId).toBe("turn-a");
  expect(x[0]?.sessionId).toBe("12345678-aabb-ccdd-eeff-001122334455");
  expect(x[0]?.code).toBe("stream_failure");
  expect(JSON.stringify(x)).not.toContain("PRIVATE ERROR");
  expect(await scanner.scan()).toEqual([]);

  const trace="0123456789ab";
  const traceFolder=join(browser,trace+"-11223344");
  await mkdir(traceFolder);
  await writeFile(join(traceFolder,"09-turn-failed.json"),JSON.stringify({
    checkpoint:"turn-failed",traceId:trace,error:"PRIVATE FATAL ERROR",
    capturedAt:new Date().toISOString(),
  }));
  await appendFile(launch,JSON.stringify({
    at:new Date().toISOString(),event:"browser.turn_ended",detail:{status:"failed",traceId:trace},
  })+"\n");
  const correlated=await scanner.scan();
  expect(scanner.takeTurnActivityChanged()).toBe(true);
  expect(correlated).toHaveLength(1);
  expect(correlated[0]?.traceId).toBe(trace);
  expect(await scanner.scan()).toEqual([]);
});

test("Journal persists an attempted Send and rejects duplicate incident IDs after reload",async()=>{
  const temp=await folder();
  const path=join(temp,"journal.json");
  const journal=new IncidentJournal(path);
  const incident=makeIncident({
    source:"codex-rollout",sourcePath:"E:/Codex/example.jsonl",
    detectedAt:new Date().toISOString(),turnId:"turn-12",code:"stream_failure",
  });
  expect(journal.add(incident)).toBe(true);
  journal.update(incident.id,"PREPARING",{attempts:1});
  journal.update(incident.id,"SEND_ATTEMPTED",{chatUrl:"https://chatgpt.com/c/12345678-aabb-ccdd-eeff-001122334455"});
  await journal.save();
  const recovered=new IncidentJournal(path);
  await recovered.load();
  expect(recovered.add(incident)).toBe(false);
  expect(recovered.pending()).toHaveLength(1);
  expect(recovered.pending()[0]?.status).toBe("SEND_ATTEMPTED");
  expect((await readFile(path,"utf8")).includes("stream_failure")).toBe(true);
});

test("Watcher startup quarantines historical unsent queue but preserves accepted WAITING_AGENT",async()=>{
  const root=await folder();
  const path=join(root,"journal.json");
  const first=new IncidentJournal(path);
  const create=(key:string,detectedAt:string)=>makeIncident({
    source:"codex-rollout",sourcePath:"E:/Codex/"+key+".jsonl",
    detectedAt,turnId:key,code:"stream_failure",
  });
  const staleQueued=create("old-queued","2026-11-17T01:00:00.000Z");
  const staleWaiting=create("old-waiting","2026-11-17T01:03:00.000Z");
  const recentWaiting=create("recent-waiting","2026-11-17T03:09:00.000Z");
  const committed=create("sent-uncertain","2026-11-17T01:06:00.000Z");
  for(const item of [staleQueued,staleWaiting,recentWaiting,committed])first.add(item);
  first.update(staleWaiting.id,"WAITING_AGENT",{
    chatUrl:"https://chatgpt.com/c/12345678-aabb-ccdd-eeff-001122334455",
  });
  first.update(recentWaiting.id,"WAITING_AGENT");
  first.update(committed.id,"SEND_ATTEMPTED");
  await first.save();

  const recovered=new IncidentJournal(path);
  await recovered.load();
  expect(recovered.quarantinePreviousRun()).toBe(1);
  await recovered.save();
  expect(recovered.pending().map(e=>e.incident.id).sort()).toEqual(
    [staleWaiting.id,recentWaiting.id,committed.id].sort());
  expect(recovered.list().find(e=>e.incident.id===staleQueued.id)?.status)
    .toBe("MANUAL_ACTION_REQUIRED");
  expect(recovered.list().find(e=>e.incident.id===staleWaiting.id)?.status)
    .toBe("WAITING_AGENT");
  expect(recovered.list().find(e=>e.incident.id===committed.id)?.status)
    .toBe("SEND_ATTEMPTED");
  expect(recovered.has(staleWaiting.id)).toBe(true);
  expect(recovered.quarantinePreviousRun()).toBe(0);
});

test("Watcher lock refuses another live owner, then allows reacquisition",async()=>{
  const tmp=await folder();
  const lock=join(tmp,"watcher.lock");
  const release=await acquireWatchLock(lock);
  await expect(acquireWatchLock(lock)).rejects.toThrow("already owns");
  await release();
  const releaseAgain=await acquireWatchLock(lock);
  await releaseAgain();
});


