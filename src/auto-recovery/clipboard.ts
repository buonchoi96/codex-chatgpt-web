import { spawnSync } from "node:child_process";

/**
 * Windows clipboard bridge. Payload is sent via stdin, never the process
 * command line or MCP log. Restore only when our own temporary text is still
 * there; never overwrite a newer user clipboard selection.
 */
export type PasteDriver = (text: string, pressPaste: () => Promise<void>) => Promise<void>;

const READ_SCRIPT = [
  "$ErrorActionPreference='Stop'",
  "Add-Type -AssemblyName System.Windows.Forms",
  "if([System.Windows.Forms.Clipboard]::ContainsImage() -or [System.Windows.Forms.Clipboard]::ContainsFileDropList() -or [System.Windows.Forms.Clipboard]::ContainsAudio()){throw 'Non-text clipboard cannot be preserved'}",
  "$value=[System.Windows.Forms.Clipboard]::GetText()",
  "[System.Console]::Write([Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($value)))",
].join("; ");
const WRITE_SCRIPT = [
  "$ErrorActionPreference='Stop'",
  "Add-Type -AssemblyName System.Windows.Forms",
  "$reader=[System.IO.StreamReader]::new([System.Console]::OpenStandardInput(), [System.Text.Encoding]::UTF8)",
  "$value=$reader.ReadToEnd()",
  "if($value.Length -eq 0){[System.Windows.Forms.Clipboard]::Clear()}else{[System.Windows.Forms.Clipboard]::SetText($value)}",
].join("; ");

function runPowerShell(script: string, input = ""): string {
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  const proc = spawnSync("powershell.exe", [
    "-NoLogo","-NoProfile","-NonInteractive","-STA","-EncodedCommand",encoded,
  ], {
    encoding: "utf8", input, timeout: 8_000,
    windowsHide: true, maxBuffer: 96 * 1024,
  });
  if (proc.error || proc.status !== 0) throw new Error("Windows clipboard operation unavailable");
  return (proc.stdout || "").trim();
}
const read = () => Buffer.from(runPowerShell(READ_SCRIPT), "base64").toString("utf8");
const write = (value: string) => { runPowerShell(WRITE_SCRIPT, value); };

export const windowsClipboardPaste: PasteDriver = async (text, pressPaste) => {
  if (process.platform !== "win32") throw new Error("Clipboard paste requires Windows");
  if (!text) throw new Error("Refusing empty clipboard prompt");
  const original = read(); // Keep only in memory, never print/store it.
  write(text);
  try {
    if (read() !== text) throw new Error("Clipboard was changed before paste; refusing to inject");
    await pressPaste(); // Playwright browser_press_key ControlOrMeta+V exactly once.
  } finally {
    // Prevent clobbering anything the user copied while the paste was running.
    try { if (read() === text) write(original); }
    catch { /* never mask the original failure or a newer clipboard change */ }
  }
};

