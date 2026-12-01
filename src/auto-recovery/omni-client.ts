import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";

export const DESKTOP_ALLOWLIST = [
  "desktop.list_windows",
  "desktop.session_status",
  "desktop.batch_execute",
  "desktop.write_stdin",
] as const;
export type AllowedDesktopTool = typeof DESKTOP_ALLOWLIST[number];
export interface DesktopToolExecutor {
  call(name:AllowedDesktopTool,args:Record<string,unknown>):Promise<string>;
  close():Promise<void>;
}

function privateEnvFile(): Record<string, string> {
  const path = process.env.CODEX_AUTO_RECOVERY_OMNI_ENV ||
    "F:\\Source Projects\\Omni-MCP\\.env";
  let content = "";
  try { content = readFileSync(path, "utf8"); }
  catch { return {}; }
  const entries: Record<string, string> = {};
  for (const line of content.split(/\r?\n/)) {
    const match = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line.trim());
    if (!match) continue;
    const value = match[2]!.trim();
    entries[match[1]!] = value.startsWith('"') && value.endsWith('"')
      ? value.slice(1, -1) : value;
  }
  return entries;
}
async function connectOmniAllowlist<TName extends string>(
  allowed:readonly TName[],
):Promise<{call(name:TName,args:Record<string,unknown>):Promise<string>;close():Promise<void>}> {
  const config = privateEnvFile();
  const token = process.env.OMNI_GATEWAY_TOKEN || config.OMNI_GATEWAY_TOKEN;
  const port = Number(process.env.CODEX_AUTO_RECOVERY_OMNI_PORT || config.OMNI_PORT || 8787);
  if (!token || token.length < 32 || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Omni Gateway local bearer token or port unavailable. Check the private Omni-MCP .env.");
  }
  const transport = new StreamableHTTPClientTransport(
    new URL("http://127.0.0.1:" + port + "/mcp"),
    { requestInit: { headers: {
      authorization: "Bearer " + token,
      "x-omni-allowed-tools": allowed.join(","),
    } } },
  );
  const client = new Client({ name: "codex-recovery-local-dispatcher", version: "1.0.0" },
    { capabilities: {} });
  try {
    await client.connect(transport);
    const listed = new Set<string>();
    let cursor: string | undefined;
    do {
      const result = await client.listTools(cursor ? { cursor } : undefined);
      for (const tool of result.tools) listed.add(tool.name);
      cursor = result.nextCursor;
    } while (cursor);
    for (const name of allowed) {
      if (!listed.has(name)) throw new Error("Authorized Omni Gateway missing tool: " + name);
    }
  } catch (error) {
    await client.close().catch(() => {});
    throw error;
  }
  return {
    async call(name, args) {
      if (!(allowed as readonly string[]).includes(name))
        throw new Error("Disallowed MCP tool: " + name);
      const response = CallToolResultSchema.parse(await client.callTool({ name, arguments: args }, undefined,
        { timeout: name.startsWith("desktop.") ? 60_000 : 20_000 }));
      const body = response.content?.filter(item => item.type === "text")
        .map(item => item.text).join("\n") || "";
      if (response.isError || body.includes("### Error\n")) {
        // Never print page or MCP error bodies: they may include private URLs/data.
        throw new Error("Omni MCP action failed: " + name);
      }
      return body;
    },
    async close() { await client.close(); },
  };
}

export async function connectOmniDesktop():Promise<DesktopToolExecutor>{
  return connectOmniAllowlist(DESKTOP_ALLOWLIST);
}



export const PLAYWRIGHT_ALLOWLIST = [
  "playwright.browser_tabs",
  "playwright.browser_navigate",
  "playwright.browser_evaluate",
  "playwright.browser_press_key",
  "playwright.browser_type",
  "playwright.browser_click",
] as const;
export type AllowedPlaywrightTool = typeof PLAYWRIGHT_ALLOWLIST[number];
export interface ToolExecutor {
  call(name: AllowedPlaywrightTool, args: Record<string, unknown>): Promise<string>;
  close(): Promise<void>;
}
export async function connectOmniPlaywright():Promise<ToolExecutor>{
  return connectOmniAllowlist(PLAYWRIGHT_ALLOWLIST);
}
/** Tools return Markdown envelopes, not always raw JSON. */
export function structuredToolResult<T=unknown>(text:string):T {
  const match=/(?:^|\n)### Result\s*\n([\s\S]*?)(?=\n### (?:Ran|Page|Open|Events|Snapshot|Result)\b|$)/.exec(text);
  const raw=(match?.[1]||text).trim();
  try{return JSON.parse(raw) as T;}
  catch{throw new Error("Playwright MCP did not return verifiable structured observation");}
}
