import { selectRecoveryChat, incidentPrompt, type ChatCandidate, type Incident } from "./core";
import { structuredToolResult, type ToolExecutor } from "./omni-client";
import { windowsClipboardPaste, type PasteDriver } from "./clipboard";
import { parseRepairHandoff } from "./handoff";

const SITE = "https://chatgpt.com";
const MENTION = "app://asdk_app_6afa31c962e081918127e71aac49ac11";
const EDITOR = '[role="textbox"][contenteditable="true"]';
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
type BrowserState = {
  url: string; title?: string; accountConfirmed?: boolean; editorPresent?: boolean;
  draft?: string; mentionPresent?: boolean; assistantRunning?: boolean;
  editorFocused?: boolean;
  optionPresent?: boolean; results?: ChatCandidate[]; assistantText?: string;
};
export type DeliveryResult = { chatUrl: string; sent: boolean; incidentId: string };

/** The function bodies are serialized for read-only browser evaluation. */
const SECTIONS_JS = (() => {
  const nav = document.querySelector('nav[aria-label="Chat history"]');
  const sections = [...(nav?.querySelectorAll('[class~="group/nav-section"]') || [])];
  const result: ChatCandidate[] = [];
  for (const section of sections) {
    const label = section.querySelector("button")?.textContent?.trim();
    if (label !== "Pinned" && label !== "Recents") continue;
    for (const a of section.querySelectorAll('a[href^="/c/"]')) {
      result.push({ title:a.textContent?.trim()||"",href:a.getAttribute("href")||"",
        pinned:label==="Pinned" });
    }
  }
  const b = document.querySelector('button[aria-label="Open profile menu"]');
  return { url:location.href,title:document.title,
    // ChatGPT may keep the profile button in its Loading profile skeleton
    // even after the authenticated homepage has rendered its account greeting.
    accountConfirmed: (!!b && /fextivity/i.test(b.parentElement?.parentElement?.textContent||"")) ||
      [...document.querySelectorAll(".sidebar-item")].some(x =>
        !!x.querySelector('button[aria-label="Open profile menu"]') &&
        [...x.querySelectorAll("span")].some(label =>
          label.children.length===0 && label.textContent?.trim()==="fextivity")) ||
      [...document.querySelectorAll("main h1")].some(h => /\bfextivity\b/i.test(h.textContent||"")),
    results:result };
}).toString();
const SEARCH_JS = (() => {
  const d = document.querySelector('[role="dialog"]');
  return {url:location.href, editorPresent:!!d?.querySelector('input[role="combobox"]'),
    results:[...(d?.querySelectorAll('a[href*="/c/"]')||[])]
      .map(a=>({title:a.textContent?.trim()||"",href:a.getAttribute("href")||"",pinned:false}))};
}).toString();
const STATE_JS = (() => {
  const editor=document.querySelector('[role="textbox"][contenteditable="true"]');
  const running=[...document.querySelectorAll("button")].some(b =>
    b.getBoundingClientRect().width>0 &&
    /stop|cancel response/i.test((b.getAttribute("aria-label")||"")+" "+(b.getAttribute("data-testid")||"")));
  const b=document.querySelector('button[aria-label="Open profile menu"]');
  return {url:location.href,title:document.title,
    accountConfirmed:!!b && /fextivity/i.test(b.parentElement?.parentElement?.textContent||""),
    editorPresent:!!editor,draft:editor?.textContent||"",
    editorFocused:!!editor && (document.activeElement===editor || editor.contains(document.activeElement)),
    mentionPresent:!!editor?.querySelector(
      'span[app-mention-name="omni-mcp"][app-mention-path="app://asdk_app_6afa31c962e081918127e71aac49ac11"]'),
    assistantRunning:running,
    optionPresent:[...document.querySelectorAll("button")].some(x =>
      x.getBoundingClientRect().width>0 && /Omni MCP/.test(x.textContent||"") &&
      /Unified MCP gateway/.test(x.textContent||"") &&
      !/Omni MCP · Console/.test(x.textContent||""))};
}).toString();
const REPORT_JS = (() => {
  // ChatGPT groups a user message and its assistant answer under one
  // [data-turn-key]. Attribute [data-turn="assistant"] can match only
  // the accessible H4 "ChatGPT said" heading, not the actual answer.
  // Bind receipts to the exact incident's USER bubble, then inspect only
  // the associated ASSISTANT MarkdownRoot (never the user prompt).
  const incidentId="INCIDENT_IDENTIFIER";
  const turns=[...document.querySelectorAll("[data-turn-key]")].filter(turn=>
    [...turn.querySelectorAll("[data-user-message-bubble]")].some(bubble=>
      (bubble.textContent||"").includes(incidentId)));
  let assistantText="";
  if(turns.length===1){
    const roots=[...turns[0].querySelectorAll('[class*="MarkdownRoot"]')].filter(root=>
      !root.closest("[data-user-message-bubble]"));
    // Only the last assistant answer is authorized to hand off work. DIL's
    // textContent flattens paragraphs without newlines, so look for an
    // exact standalone final paragraph, not a substring of the whole turn.
    const lastRoot=roots[roots.length-1];
    const paragraphs=lastRoot
      ? [...lastRoot.querySelectorAll("p")].filter(p=>!p.querySelector("p"))
      : [];
    const finalParagraph=paragraphs[paragraphs.length-1];
    const receipt=finalParagraph?.textContent?.trim()||"";
    if((receipt.startsWith("AUTO_RECOVERY_HANDOFF ") ||
        receipt.startsWith("AUTO_RECOVERY_RESULT incident=")) &&
        (lastRoot?.textContent||"").trim().endsWith(receipt)){
      assistantText=receipt;
    }
  }
  const running=[...document.querySelectorAll("button")].some(b=>
    b.getBoundingClientRect().width>0 && /stop|cancel response/i.test(
      (b.getAttribute("aria-label")||"")+" "+(b.getAttribute("data-testid")||"")));
  return {url:location.href,assistantText,assistantRunning:running};
}).toString();

export class RecoveryDispatcher {
  constructor(private readonly tools: ToolExecutor,
    private readonly paste: PasteDriver = windowsClipboardPaste) {}
  private async call(name: Parameters<ToolExecutor["call"]>[0], args: Record<string, unknown>) {
    return this.tools.call(name,args);
  }
  private async observe(js: string): Promise<BrowserState> {
    return structuredToolResult<BrowserState>(
      await this.call("playwright.browser_evaluate",{function:js}));
  }
  private async chooseChat() {
    await this.call("playwright.browser_tabs",{action:"new",url:SITE});
    let home: BrowserState | undefined;
    for (let attempt=0;attempt<24;attempt++) {
      home=await this.observe(SECTIONS_JS);
      const matching=(home.results||[]).filter(x=>
        /^codex-chatgpt-web\s+#\d+(?:\s|\.|\u2026|$)/i.test(x.title));
      if (home.accountConfirmed &&
          (matching.some(x=>x.pinned) ||
           // Avoid racing an asynchronously populated Pinned section:
           // Recents may appear before the newest pinned conversation.
           (matching.length>0 && attempt>=4))) break;
      await pause(500);
    }
    if (!home?.accountConfirmed) throw new Error("ChatGPT account fextivity not verified.");
    const pinned = selectRecoveryChat((home.results||[]).filter(x=>x.pinned));
    if (pinned) return pinned;
    await this.call("playwright.browser_press_key",{key:"ControlOrMeta+k"});
    let modalReady=false;
    for(let n=0;n<12;n++){
      if((await this.observe(SEARCH_JS)).editorPresent){modalReady=true;break;}
      await pause(250);
    }
    if(!modalReady)throw new Error("ChatGPT global search dialog failed to open.");
    await this.call("playwright.browser_type",{
      target:'[role="dialog"] input[role="combobox"]',
      text:"codex-chatgpt-web",slowly:false,submit:false,
    });
    let candidates: ChatCandidate[]=[];
    for (let attempt=0;attempt<12;attempt++) {
      const view=await this.observe(SEARCH_JS);
      candidates=view.results||[];
      if (candidates.some(x=>/^codex-chatgpt-web\s+#\d+/.test(x.title))) break;
      await pause(350);
    }
    const found=selectRecoveryChat(candidates);
    if (!found) throw new Error("No verified Pinned or numbered project chat in global search.");
    return found;
  }
  private async ready(url:string) {
    for (let n=0;n<15;n++) {
      const state=await this.observe(STATE_JS);
      if (state.url.startsWith(url) && state.editorPresent)
        return state;
      await pause(600);
    }
    throw new Error("Target conversation account/composer did not become ready.");
  }
  async deliver(
    incident: Incident,
    beforeSend:(chatUrl:string)=>Promise<void>,
    safeLogs?: { incidentPath:string; latestPath:string },
  ):Promise<DeliveryResult> {
    const chosen=await this.chooseChat();
    await this.call("playwright.browser_navigate",{url:chosen.url});
    let state=await this.ready(chosen.url);
    if (state.assistantRunning) throw new Error("Target ChatGPT assistant is busy; incident remains queued.");
    if (state.draft?.trim()) throw new Error("Existing ChatGPT draft; refusing to overwrite it.");
    await this.call("playwright.browser_type",{
      target:EDITOR,text:"@Omni MCP",slowly:true,submit:false,
    });
    state=await this.observe(STATE_JS);
    if (!state.optionPresent) throw new Error("Exact Omni MCP plugin suggestion missing.");
    await this.call("playwright.browser_press_key",{key:"Enter"});
    state=await this.observe(STATE_JS);
    if (!state.mentionPresent || state.assistantRunning)
      throw new Error("Omni MCP mention token was not verified; no Send attempted.");
    // Ctrl+V inserts text instantly and keeps the selected Omni MCP mention
    // token intact; unlike an editor fill() it does not replace existing DOM.
    // The source text never appears in the process arguments or browser tool args.
    if (!state.editorFocused)
      throw new Error("Composer lost focus after selecting Omni MCP; paste not attempted.");
    const prompt=(" "+incidentPrompt(incident,safeLogs)).replace(/\s+/g," ");
    await this.paste(prompt, async()=>{
      await this.call("playwright.browser_press_key",{key:"ControlOrMeta+V"});
    });
    state=await this.observe(STATE_JS);
    if (!state.mentionPresent || !state.draft?.includes(incident.id) ||
        !state.url.startsWith(chosen.url) || state.assistantRunning)
      throw new Error("Draft ownership, incident or plugin token changed; refusing to Send.");
    try {
      await beforeSend(chosen.url); // The live runtime is rechecked here.
    } catch (error) {
      // We own this previously empty composer. If the launcher stopped
      // during preparation, discard only our verified unsent draft.
      try {
        const current=await this.observe(STATE_JS);
        if(current.url.startsWith(chosen.url) && current.mentionPresent &&
            current.draft?.includes(incident.id)) {
          await this.call("playwright.browser_type",{
            target:EDITOR,text:"",slowly:false,submit:false,
          });
        }
      } catch { /* fail closed: never press Send */ }
      throw error;
    }
    // Journal was written before Enter. Unknown acknowledgement must NOT be retried.
    await this.call("playwright.browser_press_key",{key:"Enter"});
    // A completed Enter command is not a proven user message. Require a
    // freshly rendered user bubble with this unique incident ID; never retry
    // Send when this acknowledgement is absent or ambiguous.
    const ackJS = (() => {
      const incidentId="INCIDENT_IDENTIFIER";
      const editor=document.querySelector('[role="textbox"][contenteditable="true"]');
      return {
        url:location.href, draft:editor?.textContent||"",
        acknowledged:[...document.querySelectorAll("[data-user-message-bubble]")]
          .slice(-5).some(e=>(e.textContent||"").includes(incidentId)),
      };
    }).toString().replace("INCIDENT_IDENTIFIER",incident.id);
    let acknowledged=false;
    for(let attempt=0;attempt<12;attempt++){
      const evidence=await this.observe(ackJS) as BrowserState & {acknowledged?:boolean};
      if(evidence.url.startsWith(chosen.url) && evidence.acknowledged){
        acknowledged=true;break;
      }
      await pause(500);
    }
    if(!acknowledged)
      throw new Error("ChatGPT Send acknowledgement unproven; Send will NOT be repeated.");
    return {chatUrl:chosen.url,incidentId:incident.id,sent:true};
  }
  async previewChat() { return this.chooseChat(); }

  async pollReport(incident:Incident, chatUrl:string) {
    // Passive receipt check only. A waiting incident must never open a tab,
    // navigate to an older conversation, or steal focus from a newer Pinned
    // chat. If the target is not the current tab, defer until it is current.
    const tabs=await this.call("playwright.browser_tabs",{action:"list"});
    const current=tabs.split(/\r?\n/).find(line=>line.includes("(current)"));
    if(!current || !current.includes("]("+chatUrl+")"))return undefined;
    const reportJS=REPORT_JS.replace("INCIDENT_IDENTIFIER",incident.id);
    const view=await this.observe(reportJS);
    if (!view.url.startsWith(chatUrl) || view.assistantRunning) return undefined;
    const body=view.assistantText||"";
    const handoff=parseRepairHandoff(body,incident.id);
    if(handoff)return handoff;
    // Prior incidents may have received the old blocked marker. Accept the
    // negative result only; a legacy RESOLVED can NEVER bypass watcher UIA.
    const escaped=incident.id.replace(/[^a-f0-9]/g,"");
    if(new RegExp("AUTO_RECOVERY_RESULT incident="+escaped+
      " status=(BLOCKED|MANUAL_ACTION_REQUIRED)(?:\\s|$)").test(body))
      return {kind:"blocked" as const,status:body.includes("status=MANUAL_ACTION_REQUIRED")
        ? "MANUAL_ACTION_REQUIRED" as const : "BLOCKED" as const};
    return undefined;
  }
}


