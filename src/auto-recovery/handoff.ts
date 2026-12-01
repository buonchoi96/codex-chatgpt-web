export type ResumeTarget = { sessionId: string; chatTitle: string };
export type RepairHandoff =
  | { kind: "ready"; sessions: ResumeTarget[] }
  | { kind: "blocked"; status: "BLOCKED" | "MANUAL_ACTION_REQUIRED" };

const INCIDENT_RE = /^[a-f0-9]{20}$/;
export const SESSION_ID_RE =
  /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const object = (v:unknown):v is Record<string,unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);
export function validResumeTarget(v:unknown):v is ResumeTarget {
  if(!object(v))return false;
  return typeof v.sessionId==="string" && SESSION_ID_RE.test(v.sessionId) &&
    typeof v.chatTitle==="string" && v.chatTitle.trim()===v.chatTitle &&
    v.chatTitle.length>=2 && v.chatTitle.length<=200 &&
    !/[\x00-\x1f\x7f<>]/.test(v.chatTitle) &&
    !/\\[nr]/i.test(v.chatTitle);
}

/** Parse only a single-line machine-readable assistant handoff.
 * Backend report is a CLAIM until the watcher validates Codex session_index. */
export function parseRepairHandoff(assistantText:string, incidentId:string):RepairHandoff|undefined {
  if(!INCIDENT_RE.test(incidentId))return undefined;
  const marker="AUTO_RECOVERY_HANDOFF ";
  // A handoff MUST be the final nonempty assistant line. Never interpret
  // an example, quoted block or older assistant turn as a live instruction.
  const lines=assistantText.trimEnd().split(/\r?\n/);
  const line=lines[lines.length-1]?.trim()||"";
  if(!line.startsWith(marker)||line.length>3400||
     lines.slice(0,-1).some(x=>x.trim().startsWith(marker)))return undefined;
  {
    let value:unknown;
    try{value=JSON.parse(line.slice(marker.length));}catch{return undefined;}
    if(!object(value)||value.incidentId!==incidentId||!Array.isArray(value.sessions))return undefined;
    if(value.status==="BLOCKED"||value.status==="MANUAL_ACTION_REQUIRED"){
      if(value.sessions.length===0)
        return {kind:"blocked",status:value.status};
      return undefined;
    }
    if(value.status!=="READY_FOR_RESTART" || value.repairVerified!==true ||
        value.nativeWorkIdleVerified!==true ||
        value.sessions.length<1 || value.sessions.length>8 ||
        !value.sessions.every(validResumeTarget))return undefined;
    const targets=value.sessions as ResumeTarget[];
    const unique=new Set(targets.map(t=>t.sessionId.toLowerCase()));
    if(unique.size!==targets.length)return undefined;
    return {kind:"ready",sessions:targets};
  }
  return undefined;
}

/** Reject a hallucinated/incorrect thread title before visiting its deeplink. */
export function validateResumeTargets(targets:ResumeTarget[], indexJsonl:string):ResumeTarget[] {
  const last=new Map<string,string>();
  for(const line of indexJsonl.split(/\r?\n/)){
    try {
      const item:unknown=JSON.parse(line);
      if(object(item) && typeof item.id==="string" &&
          typeof item.thread_name==="string" && SESSION_ID_RE.test(item.id)) {
        last.set(item.id.toLowerCase(),item.thread_name);
      }
    }catch{/* tolerate an incomplete trailing index line */}
  }
  // The stable UUID, not the human-readable title, is the primary key.
  // Multiple Codex sessions can legitimately have the SAME chat title.
  // Reject mismatched ID/title pairs; the fixed UIA helper must navigate
  // codex://threads/<exact UUID> and then verify RootWebArea.Name.
  for(const target of targets){
    if(!validResumeTarget(target)||last.get(target.sessionId.toLowerCase())!==target.chatTitle)
      throw new Error("Codex session index does not verify requested chat title and session ID");
  }
  return targets;
}

