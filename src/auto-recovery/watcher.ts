import { open, readdir, readFile, rename, mkdir, stat, writeFile, unlink } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { makeIncident, parseRolloutIncident, parseLauncherIncident,
  parseBrowserTurnIncident, type Incident } from "./core";
import type { ResumeTarget } from "./handoff";

const ageDays = (date:Date, days:number) => new Date(date.getTime()-days*86_400_000);
const dateFolder = (date:Date) => [
  date.getFullYear().toString(),String(date.getMonth()+1).padStart(2,"0"),
  String(date.getDate()).padStart(2,"0"),
];
const fileInfo = async (path:string) => {
  try { const s=await stat(path);return s.isFile()?s:undefined; }
  catch {return undefined;}
};
type Cursor = { offset:number; partial:Buffer };
export type ScanOptions = {
  codexHome?:string;
  launcherLog?:string;
  browserTurnRoot?:string;
};
export class IncidentScanner {
  private readonly cursors=new Map<string,Cursor>();
  private readonly browserSeen=new Set<string>();
  private turnActivityChanged=false;
  private readonly codexHome:string;
  private readonly launcherLog:string;
  private readonly browserRoot:string;
  constructor(options:ScanOptions={}) {
    this.codexHome=options.codexHome||process.env.CODEX_HOME||"E:\\Codex";
    this.launcherLog=options.launcherLog||
      join(process.env.APPDATA||join(homedir(),"AppData","Roaming"),
        "Codex Web GPT","logs","launcher.jsonl");
    this.browserRoot=options.browserTurnRoot||
      join(homedir(),".codex-chatgpt-web","diagnostics","browser-turns");
  }
  private async files():Promise<string[]> {
    const roots = new Set<string>();
    for(let d=0;d<3;d++) {
      roots.add(join(this.codexHome,"sessions",...dateFolder(ageDays(new Date(),d))));
      roots.add(join(this.codexHome,"sessions",...dateFolder(ageDays(new Date(Date.now()+7*3600_000),d))));
    }
    const files:string[]=[];
    for(const folder of roots) {
      let names:string[];
      try {names=await readdir(folder);}catch{continue;}
      files.push(...names.filter(n=>/^rollout-.+\.jsonl$/i.test(n)).map(n=>join(folder,n)));
    }
    if(await fileInfo(this.launcherLog))files.push(this.launcherLog);
    return [...new Set(files)];
  }
  private async browserFiles():Promise<string[]> {
    let dirs:string[];
    try {dirs=await readdir(this.browserRoot);}catch{return [];}
    const newest: Array<{name:string,mtime:number}>=[];
    for(const name of dirs) {
      if(!/^[a-z0-9_-]{8,96}$/i.test(name))continue;
      try {const s=await stat(join(this.browserRoot,name));
        if(s.isDirectory() && Date.now()-s.mtimeMs<86_400_000)
          newest.push({name,mtime:s.mtimeMs});
      }catch{/* disappeared */}
    }
    const files:string[]=[];
    for(const d of newest.sort((a,b)=>b.mtime-a.mtime).slice(0,80)) {
      const folder=join(this.browserRoot,d.name);
      let names:string[];try{names=await readdir(folder);}catch{continue;}
      files.push(...names.filter(n=>/^\d+-turn-failed\.json$/.test(n)).map(n=>join(folder,n)));
    }
    return files;
  }
  async initialize():Promise<void> {
    for(const path of await this.files()) {
      const info=await fileInfo(path);
      if(info)this.cursors.set(path,{offset:info.size,partial:Buffer.alloc(0)});
    }
    for(const path of await this.browserFiles())this.browserSeen.add(path);
  }
  private async addedLines(path:string):Promise<string[]> {
    const info=await fileInfo(path);if(!info)return [];
    let cursor=this.cursors.get(path);
    if(!cursor){cursor={offset:0,partial:Buffer.alloc(0)};this.cursors.set(path,cursor);}
    if(info.size<cursor.offset){cursor.offset=0;cursor.partial=Buffer.alloc(0);}
    if(info.size===cursor.offset)return [];
    const size=Math.min(info.size-cursor.offset,1_000_000);
    const buffer=Buffer.alloc(size);
    const file=await open(path,"r");
    let bytes=0;
    try {bytes=(await file.read(buffer,0,size,cursor.offset)).bytesRead;}
    finally {await file.close();}
    if(!bytes)return [];
    cursor.offset+=bytes;
    const payload=Buffer.concat([cursor.partial,buffer.subarray(0,bytes)]);
    const lines:string[]=[];
    let start=0;
    for(let i=0;i<payload.length;i++) if(payload[i]===10){
      if(i-start<=1_000_000)lines.push(payload.subarray(start,i).toString("utf8").trim());
      start=i+1;
    }
    cursor.partial=payload.subarray(start).subarray(0,1_000_000);
    return lines;
  }
  /** Consume one logical change; safe-logs refresh is turn-based, not
   * every heartbeat/log line (which would continuously rewrite megabytes). */
  takeTurnActivityChanged():boolean {
    const changed=this.turnActivityChanged;
    this.turnActivityChanged=false;
    return changed;
  }
  async scan():Promise<Incident[]> {
    const incidents:Incident[]=[];
    for(const path of await this.files()) {
      const fromRollout=/rollout-.+\.jsonl$/i.test(path);
      for(const line of await this.addedLines(path)){
        try {
          const record=JSON.parse(line);
          if(fromRollout && record?.type==="event_msg" && record?.payload?.type==="task_started")
            this.turnActivityChanged=true;
          if(!fromRollout && ["browser.turn_started","browser.turn_ended"].includes(record?.event))
            this.turnActivityChanged=true;
        } catch { /* invalid/unfinished JSON is not a turn boundary */ }
        const incident=fromRollout?parseRolloutIncident(line,path):
          parseLauncherIncident(line,path);
        if(incident)incidents.push(incident);
      }
    }
    for(const path of await this.browserFiles()) {
      if(this.browserSeen.has(path))continue;
      this.browserSeen.add(path);
      try {
        const data:unknown=JSON.parse(await readFile(path,"utf8"));
        const incident=parseBrowserTurnIncident(data,path);
        if(incident)incidents.push(incident);
      }catch{/* incomplete JSON or file moved; launcher/rollout remain authoritative */}
    }
    return [...new Map(incidents.map(x=>[x.id,x])).values()];
  }
}
export type IncidentStatus =
  "QUEUED" | "PREPARING" | "SEND_ATTEMPTED" | "WAITING_AGENT" |
  "RESTART_PENDING" | "RESTART_ATTEMPTED" | "RESTART_VERIFYING" |
  "RESUME_PENDING" | "RESUME_ATTEMPTED" | "RESUME_VERIFYING" |
  "RESOLVED" | "BLOCKED" | "MANUAL_ACTION_REQUIRED";
export type JournalEntry = {
  incident:Incident; status:IncidentStatus; attempts:number;
  updatedAt:string; chatUrl?:string; retryAfter?:string; lastIssue?:string;
  resumeTargets?:ResumeTarget[]; resumeCursor?:number; resumeAttempts?:number;
  resumeAttemptedAt?:string;
  terminalMode?:"existing"|"new"; terminalShellPid?:number;
  terminalOldLivePid?:number; terminalAttemptedAt?:string;
  terminalNewLivePid?:number; restartVerifiedAt?:string;
  terminalRestartAttempts?:number;
};
export class IncidentJournal {
  private entries=new Map<string,JournalEntry>();
  constructor(readonly path:string) {}
  async load() {
    if(!existsSync(this.path))return;
    const raw:unknown=JSON.parse(await readFile(this.path,"utf8"));
    if(!Array.isArray(raw))throw new Error("Invalid recovery journal (expected array)");
    for(const value of raw) {
      if(!value || typeof value!=="object")continue;
      const entry=value as JournalEntry;
      if(entry.incident?.id && typeof entry.status==="string")
        this.entries.set(entry.incident.id,entry);
    }
  }
  list(){return [...this.entries.values()];}
  has(id:string){return this.entries.has(id);}
  add(incident:Incident) {
    if(this.entries.has(incident.id))return false;
    this.entries.set(incident.id,{incident,status:"QUEUED",attempts:0,
      updatedAt:new Date().toISOString()});
    return true;
  }
  update(id:string,status:IncidentStatus,details:Partial<JournalEntry>={}) {
    const old=this.entries.get(id);if(!old)throw new Error("Unknown recovery incident");
    const updated={...old,...details,status,updatedAt:new Date().toISOString()};
    this.entries.set(id,updated);
    return updated;
  }
  /**
   * The scanner baselines historical files on start. Do the same for the
   * journal's PREVIOUS process lifetime: old unsent incidents are never
   * automatically replayed after a watcher reload. A long-stale
   * WAITING_AGENT receipt likewise must not keep navigating an old chat.
   * Preserve incident IDs and evidence for manual review/requeue.
   *
   * SEND_ATTEMPTED and irreversible restart/resume checkpoints must stay
   * untouched: their settlement is uncertain, never replay the action.
   */
  quarantinePreviousRun():number {
    let quarantined=0;
    for(const e of this.list()){
      const unsent=e.status==="QUEUED"||e.status==="PREPARING";
      // An ACCEPTED Send with a durable ChatGPT URL must be allowed to
      // finish even if the watcher restarts after a long backend repair.
      // Polling is passive: preserving WAITING_AGENT cannot steal a tab
      // or cause another Send. This also keeps a valid handoff recoverable.
      if(!unsent)continue;
      this.update(e.incident.id,"MANUAL_ACTION_REQUIRED",{
        retryAfter:undefined,
        lastIssue:"Undispatched incident from a previous watcher run; manual review required",
      });
      quarantined++;
    }
    return quarantined;
  }
  pending() {
    return this.list().filter(e=>["QUEUED","PREPARING","SEND_ATTEMPTED","WAITING_AGENT",
      "RESTART_PENDING","RESTART_ATTEMPTED","RESTART_VERIFYING",
      "RESUME_PENDING","RESUME_ATTEMPTED","RESUME_VERIFYING"].includes(e.status))
      .sort((a,b)=>a.incident.detectedAt.localeCompare(b.incident.detectedAt));
  }
  async save() {
    await mkdir(dirname(this.path),{recursive:true});
    const tmp=this.path+"."+process.pid+".tmp";
    await writeFile(tmp,JSON.stringify(this.list(),null,2),"utf8");
    await rename(tmp,this.path);
  }
}
export async function acquireWatchLock(path:string):Promise<()=>Promise<void>> {
  await mkdir(dirname(path),{recursive:true});
  let handle;
  try {
    handle=await open(path,"wx");
  }catch(error){
    if((error as NodeJS.ErrnoException).code!=="EEXIST")throw error;
    const before=await readFile(path,"utf8");
    let pid=0;
    try {pid=Number((JSON.parse(before) as {pid?:number}).pid)||0;}catch{/* invalid lock */}
    if(pid>0) {
      try {process.kill(pid,0);}
      catch(e){
        if((e as NodeJS.ErrnoException).code==="ESRCH")pid=0;
      }
    }
    if(pid>0)throw new Error("Auto-recovery watcher already owns the lock, PID "+pid);
    if(await readFile(path,"utf8")!==before)
      throw new Error("Auto-recovery watcher lock changed during stale-lock verification");
    await unlink(path);
    handle=await open(path,"wx");
  }
  await handle.writeFile(JSON.stringify({pid:process.pid,startedAt:new Date().toISOString()}));
  return async()=>{await handle.close();await unlink(path).catch(()=>{});};
}

