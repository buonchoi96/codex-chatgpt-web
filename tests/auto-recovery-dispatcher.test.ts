import { expect, test } from "bun:test";
import { RecoveryDispatcher } from "../src/auto-recovery/dispatcher";
import { makeIncident, type ChatCandidate } from "../src/auto-recovery/core";
import type { ToolExecutor, AllowedPlaywrightTool } from "../src/auto-recovery/omni-client";

const link=(n:number)=>"https://chatgpt.com/c/"+
  String(n).padStart(8,"0")+"-aabb-ccdd-eeff-001122334455";
const incident=()=>makeIncident({
  source:"codex-rollout",sourcePath:"E:/Codex/sessions/test.jsonl",
  detectedAt:"2026-11-17T00:00:00Z",sessionId:"12345678-aabb-ccdd-eeff-001122334455",
  turnId:"turn-x",code:"stream_failure",
});
class MockPlaywright implements ToolExecutor {
  calls:string[]=[];
  current="https://chatgpt.com/";
  draft="";
  clipboard="";
  mention=false;
  option=false;
  sent=false;
  sentDraft="";
  report="";
  result:ChatCandidate[]=[];
  search:ChatCandidate[]=[];
  constructor(results:ChatCandidate[],search:ChatCandidate[]=[]){
    this.result=results;this.search=search;
  }
  async close(){}
  async call(name:AllowedPlaywrightTool,args:Record<string,unknown>):Promise<string>{
    this.calls.push(name+":"+(name==="playwright.browser_type"?String(args.text).slice(0,30):String(args.action||args.key||"")));
    if(name==="playwright.browser_tabs"){
      if(args.action==="new")this.current=String(args.url);
      if(args.action==="list")return "### Result\n- 0: (current) [codex-chatgpt-web #02]("+this.current+")\n";
      return "### Result\n- 0: (current) [ChatGPT]("+this.current+")\n";
    }
    if(name==="playwright.browser_navigate"){
      this.current=String(args.url);return "### Ran Playwright code\n";
    }
    if(name==="playwright.browser_type"){
      if(args.text===""){this.draft="";this.mention=false;this.option=false;}
      else if(args.text==="@Omni MCP"){this.draft="@Omni MCP";this.option=true;}
      else if(args.text==="codex-chatgpt-web"){/* search query */}
      else this.draft+=String(args.text);
      return "### Ran Playwright code\n";
    }
    if(name==="playwright.browser_press_key"){
      if(args.key==="ControlOrMeta+V") this.draft+=this.clipboard;
      if(args.key==="Enter"){
        if(!this.mention){this.mention=true;this.draft="Omni MCP ";this.option=false;}
        else {this.sentDraft=this.draft;this.sent=true;this.draft="";}
      }
      return "### Ran Playwright code\n";
    }
    if(name==="playwright.browser_evaluate"){
      const js=String(args.function);
      let observation:unknown;
      if(js.includes("group/nav-section"))observation={
        url:this.current,accountConfirmed:true,results:this.result};
      else if(js.includes('querySelector(\'[role="dialog"]'))observation={
        url:this.current,editorPresent:true,results:this.search};
      else if(js.includes("optionPresent"))observation={
        url:this.current,editorPresent:true,accountConfirmed:true,
        draft:this.draft,mentionPresent:this.mention,optionPresent:this.option,
        assistantRunning:false,editorFocused:true,
      };
      else if(js.includes("assistantText"))observation={
        url:this.current,assistantText:this.report,assistantRunning:false,
      };
      else if(js.includes("INCIDENT_IDENTIFIER") || js.includes("acknowledged:"))
        observation={url:this.current,draft:this.draft,acknowledged:this.sent};
      else throw new Error("Unexpected read-only observation");
      return "### Result\n"+JSON.stringify(observation)+"\n### Ran Playwright code";
    }
    throw new Error("Unexpected tool "+name);
  }
}
const cand=(n:number,pinned:boolean):ChatCandidate=>({
  title:"codex-chatgpt-web #"+String(n).padStart(2,"0"),
  href:link(n),pinned,
});

test("Dispatcher selects Pinned over higher unpinned, verifies app mention and journals BEFORE single Send",async()=>{
  const browser=new MockPlaywright([cand(88,false),cand(2,true)]);
  const events:string[]=[];
  const original=browser.call.bind(browser);
  browser.call=async(name,args)=>{
    if(name==="playwright.browser_press_key"&&args.key==="Enter"&&browser.mention)
      events.push("send");
    return original(name,args);
  };
  const paste=async(text:string,press:()=>Promise<void>)=>{
    browser.clipboard=text;
    await press();
  };
  const result=await new RecoveryDispatcher(browser,paste).deliver(incident(),async(url)=>{
    events.push("journal");
    expect(url).toBe(link(2));
  });
  expect(result.chatUrl).toBe(link(2));
  expect(browser.sent).toBe(true);
  expect(browser.draft).toBe("");
  expect(browser.sentDraft).toContain(incident().id);
  expect(events).toEqual(["journal","send"]);
  expect(browser.calls.filter(x=>x==="playwright.browser_press_key:Enter")).toHaveLength(2);
  expect(browser.calls.filter(x=>x==="playwright.browser_press_key:ControlOrMeta+V")).toHaveLength(1);
  expect(browser.calls.filter(x=>x.startsWith("playwright.browser_type:"))).toHaveLength(1);
  expect(browser.calls.filter(x=>x.startsWith("playwright.browser_type:"))
    .slice(1).every(x=>!x.includes("\n"))).toBe(true);
  expect(browser.calls.every(x=>!x.includes("browser_run_code_unsafe"))).toBe(true);
});

test("No Send if app:live stops after instant paste; clear only the owned draft",async()=>{
  const browser=new MockPlaywright([cand(2,true)]);
  const paste=async(text:string,press:()=>Promise<void>)=>{
    browser.clipboard=text;
    await press();
  };
  let beforeSendCalls=0;
  await expect(new RecoveryDispatcher(browser,paste).deliver(incident(),async()=>{
    beforeSendCalls++;
    throw new Error("app:live stopped before Send; incident remains unsent");
  })).rejects.toThrow("app:live stopped");
  expect(beforeSendCalls).toBe(1);
  expect(browser.sent).toBe(false);
  expect(browser.draft).toBe("");
  expect(browser.mention).toBe(false);
  expect(browser.calls.filter(x=>x==="playwright.browser_press_key:Enter")).toHaveLength(1);
});

test("Safe logs are referenced by path without pasting their contents",async()=>{
  const browser=new MockPlaywright([cand(2,true)]);
  const safeLogs={
    incidentPath:"C:\\\\Recovery\\safe-logs\\0123456789abcdef0123.jsonl",
    latestPath:"C:\\\\Recovery\\safe-logs\\latest.jsonl",
  };
  const paste=async(text:string,press:()=>Promise<void>)=>{
    browser.clipboard=text;await press();
  };
  await new RecoveryDispatcher(browser,paste).deliver(incident(),async()=>{},safeLogs);
  expect(browser.sentDraft).toContain(safeLogs.incidentPath);
  expect(browser.sentDraft).toContain(safeLogs.latestPath);
  expect(browser.sentDraft).toContain("For EACH backend recovery turn");
  expect(browser.sentDraft).not.toContain("private log contents");
});

test("Dispatcher global-search fallback selects highest numeric ID when no Pinned candidate",async()=>{
  const browser=new MockPlaywright([cand(8,false)],[
    cand(9,false),{title:"codex-chatgpt-web #10... search excerpt",
      href:link(10)+"?src=history_search",pinned:false},
  ]);
  const chat=await new RecoveryDispatcher(browser).previewChat();
  expect(chat.number).toBe(10);
  expect(chat.url).toBe(link(10));
  expect(browser.calls).toContain("playwright.browser_press_key:ControlOrMeta+k");
});

test("Delayed Pinned #02 supersedes Recents #01 after sidebar hydration",async()=>{
  const browser=new MockPlaywright([cand(1,false)]);
  const original=browser.call.bind(browser);
  let sidebarReads=0;
  browser.call=async(name,args)=>{
    if(name==="playwright.browser_evaluate" &&
        String(args.function).includes("group/nav-section")){
      sidebarReads++;
      if(sidebarReads===3)browser.result=[cand(1,false),cand(2,true)];
    }
    return original(name,args);
  };
  const selected=await new RecoveryDispatcher(browser).previewChat();
  expect(selected.number).toBe(2);
  expect(selected.pinned).toBe(true);
  expect(selected.url).toBe(link(2));
  expect(sidebarReads).toBeGreaterThanOrEqual(3);
});

test("WAITING_AGENT on old #01 is passive and never opens/selects a browser tab",async()=>{
  const browser=new MockPlaywright([cand(2,true)]);
  browser.current=link(2);
  browser.report="AUTO_RECOVERY_HANDOFF "+JSON.stringify({
    incidentId:incident().id,status:"BLOCKED",sessions:[],
  });
  const result=await new RecoveryDispatcher(browser).pollReport(incident(),link(1));
  expect(result).toBeUndefined();
  expect(browser.current).toBe(link(2));
  expect(browser.calls).toEqual(["playwright.browser_tabs:list"]);
  browser.current="https://chatgpt.com/";
  await new RecoveryDispatcher(browser).pollReport(incident(),link(1));
  expect(browser.calls.some(x=>x==="playwright.browser_tabs:new" ||
    x==="playwright.browser_tabs:select" ||
    x.startsWith("playwright.browser_navigate:"))).toBe(false);
});

test("Report polling only accepts a backend repair handoff, never a fake RESOLVED",async()=>{
  const browser=new MockPlaywright([cand(2,true)]);
  browser.current=link(2);
  const current=incident();
  const dispatcher=new RecoveryDispatcher(browser);
  browser.report="AUTO_RECOVERY_RESULT incident="+current.id+
    " status=RESOLVED restart_verified=true resume_verified=true";
  expect(await dispatcher.pollReport(current,link(2))).toBeUndefined();
  browser.report="AUTO_RECOVERY_HANDOFF "+JSON.stringify({
    incidentId:current.id,status:"READY_FOR_RESTART",repairVerified:true,nativeWorkIdleVerified:true,
    sessions:[{sessionId:"01a1e5aa-4010-75f3-8ae2-ec0f0cfec6e5",chatTitle:"Follow Careena project goal"}],
  });
  expect(await dispatcher.pollReport(current,link(2))).toEqual({
    kind:"ready",sessions:[{sessionId:"01a1e5aa-4010-75f3-8ae2-ec0f0cfec6e5",chatTitle:"Follow Careena project goal"}],
  });
  browser.report="AUTO_RECOVERY_HANDOFF "+JSON.stringify({
    incidentId:current.id,status:"BLOCKED",restartVerified:false,sessions:[],
  });
  expect(await dispatcher.pollReport(current,link(2))).toEqual({
    kind:"blocked",status:"BLOCKED",
  });
});



