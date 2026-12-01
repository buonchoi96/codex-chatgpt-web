import { afterEach, expect, test } from "bun:test";
import { mkdtemp, mkdir, writeFile, appendFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppLiveGate, windowsAppLiveProbe } from "../src/auto-recovery/app-live";
import { SafeLogsManager } from "../src/auto-recovery/safe-logs";

const cleanups: Array<()=>Promise<void>>=[];
afterEach(async()=>{await Promise.allSettled(cleanups.splice(0).map(f=>f()));});
async function directory(){
  const p=await mkdtemp(join(tmpdir(),"codex-safe-logs-"));
  cleanups.push(()=>rm(p,{force:true,recursive:true}));
  return p;
}
const entry=(event:string,detail:object)=>JSON.stringify({
  at:"2026-11-17T01:20:00.000Z",level:"info",event,detail,
})+"\n";

test("AppLiveGate fails closed on missing process and on probe errors",()=>{
  const off=new AppLiveGate(()=>false);
  expect(off.isRunning()).toBe(false);
  const broken=new AppLiveGate(()=>{throw new Error("WMI offline");});
  expect(()=>broken.isRunning()).toThrow("WMI offline");
  expect(new AppLiveGate(()=>true).isRunning()).toBe(true);
});

test("System Win32_Process probe returns boolean (not an arbitrary process count)",()=>{
  const result=windowsAppLiveProbe();
  expect(typeof result).toBe("boolean");
});

test("Safe logs use the SAME Electron Activity sanitizer, refresh latest, preserve incident snapshot",async()=>{
  const base=await directory();
  const source=join(base,"logs","launcher.jsonl");
  const safe=new SafeLogsManager(source,join(base,"recovery"));
  expect(await safe.refresh()).toBeUndefined();
  await mkdir(join(base,"logs"));
  await writeFile(source+".1",entry("older",{user:"no-user",message:"https://chatgpt.com/c/private-chat?secret=1"}));
  await writeFile(source,entry("new-turn",{
    prompt:"private user prompt",authorization:"Bearer privateSecretValue123456",
    message:"started in C:\\Users\\real-name\\private\\repo",
  }));
  const first=await safe.refresh();
  expect(first?.updated).toBe(true);
  expect(first?.records).toBe(2);
  expect((await safe.refresh())?.updated).toBe(false);
  const before=await readFile(safe.latestPath,"utf8");
  expect(before).toContain("new-turn");
  expect(before).toContain("older");
  expect(before).not.toContain("private user prompt");
  expect(before).not.toContain("real-name");
  expect(before).not.toContain("private-chat");
  expect(before).not.toContain("privateSecretValue123456");
  const snap=await safe.snapshot("0123456789abcdef0123");
  expect(await readFile(snap.incidentPath,"utf8")).toBe(before);
  expect(snap.latestPath).toBe(safe.latestPath);
  await appendFile(source,entry("next-turn",{eventId:"new"}));
  const second=await safe.refresh();
  expect(second?.updated).toBe(true);
  expect(await readFile(safe.latestPath,"utf8")).toContain("next-turn");
  expect(await readFile(snap.incidentPath,"utf8")).not.toContain("next-turn");
  await expect(safe.snapshot("../dangerous")).rejects.toThrow("Invalid incident ID");
});

