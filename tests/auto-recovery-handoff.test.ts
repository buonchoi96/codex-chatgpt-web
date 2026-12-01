import { expect, test } from "bun:test";
import { parseRepairHandoff, validateResumeTargets, type ResumeTarget } from "../src/auto-recovery/handoff";

const incident="b52b2b9d0907de2ccdf4";
const first={sessionId:"01a1e5aa-4010-75f3-8ae2-ec0f0cfec6e5",chatTitle:"Follow Careena project goal"};
const second={sessionId:"01a1e5ac-c9d0-7030-888c-41ab26601a09",chatTitle:"Follow GIL research goal"};
const line=(value:object)=>"AUTO_RECOVERY_HANDOFF "+JSON.stringify(value);

test("backend must return verified patch and idle work, never a model-owned restart",()=>{
  const text=line({incidentId:incident,status:"READY_FOR_RESTART",repairVerified:true,nativeWorkIdleVerified:true,sessions:[first,second]});
  expect(parseRepairHandoff(text,incident)).toEqual({kind:"ready",sessions:[first,second]});
  expect(parseRepairHandoff(text,"00000000000000000000")).toBeUndefined();
  expect(parseRepairHandoff(text+"\nAdditional commentary",incident)).toBeUndefined();
  expect(parseRepairHandoff("Example:\n"+text+"\nFinal text",incident)).toBeUndefined();
  expect(parseRepairHandoff(line({incidentId:incident,status:"READY_FOR_RESUME",
    restartVerified:true,sessions:[first]}),incident)).toBeUndefined();
  expect(parseRepairHandoff(line({incidentId:incident,status:"READY_FOR_RESTART",
    repairVerified:true,nativeWorkIdleVerified:false,sessions:[first]}),incident)).toBeUndefined();
  expect(parseRepairHandoff(line({incidentId:incident,status:"READY_FOR_RESTART",repairVerified:false,nativeWorkIdleVerified:true,sessions:[first]}),incident)).toBeUndefined();
  expect(parseRepairHandoff(line({incidentId:incident,status:"READY_FOR_RESTART",repairVerified:true,nativeWorkIdleVerified:true,sessions:[]}),incident)).toBeUndefined();
});
test("handoff rejects invalid session IDs, duplicate sessions, unsafe titles, and excess sessions",()=>{
  expect(parseRepairHandoff(line({incidentId:incident,status:"READY_FOR_RESTART",repairVerified:true,nativeWorkIdleVerified:true,
    sessions:[{sessionId:"javascript:evil",chatTitle:"a"}]}),incident)).toBeUndefined();
  expect(parseRepairHandoff(line({incidentId:incident,status:"READY_FOR_RESTART",repairVerified:true,nativeWorkIdleVerified:true,
    sessions:[first,first]}),incident)).toBeUndefined();
  expect(parseRepairHandoff(line({incidentId:incident,status:"READY_FOR_RESTART",repairVerified:true,nativeWorkIdleVerified:true,
    sessions:Array(9).fill(first)}),incident)).toBeUndefined();
  expect(parseRepairHandoff(line({incidentId:incident,status:"READY_FOR_RESTART",repairVerified:true,nativeWorkIdleVerified:true,
    sessions:[{...first,chatTitle:"Follow\\nCannot trust UI"}]}),incident)).toBeUndefined();
});
test("backend can block without fake resumptions",()=>{
  expect(parseRepairHandoff(line({incidentId:incident,status:"BLOCKED",repairVerified:false,nativeWorkIdleVerified:false,sessions:[]}),incident))
    .toEqual({kind:"blocked",status:"BLOCKED"});
  expect(parseRepairHandoff(line({incidentId:incident,status:"MANUAL_ACTION_REQUIRED",repairVerified:false,nativeWorkIdleVerified:false,sessions:[]}),incident))
    .toEqual({kind:"blocked",status:"MANUAL_ACTION_REQUIRED"});
});
test("confirmed title in Codex session index is required for every requested session",()=>{
  const index=[
    JSON.stringify({id:first.sessionId,thread_name:first.chatTitle}),
    JSON.stringify({id:second.sessionId,thread_name:second.chatTitle}),
  ].join("\n");
  expect(validateResumeTargets([first,second],index)).toEqual([first,second]);
  expect(()=>validateResumeTargets([{...first,chatTitle:"Different chat"}],index)).toThrow();
  expect(()=>validateResumeTargets([second],JSON.stringify({id:first.sessionId,thread_name:first.chatTitle}))).toThrow();
  const duplicateTitle=[
    JSON.stringify({id:first.sessionId,thread_name:first.chatTitle}),
    JSON.stringify({id:second.sessionId,thread_name:first.chatTitle}),
  ].join("\n");
  // Duplicate human titles are allowed when the exact session UUID and
  // requested title match a real index entry; deeplink identity uses UUID.
  expect(validateResumeTargets([first],duplicateTitle)).toEqual([first]);
});

