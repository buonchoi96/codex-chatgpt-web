import { createRequire } from "node:module";
import { copyFile, mkdir, rename, stat } from "node:fs/promises";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const logging = require("../../launcher/electron/logging.cjs") as {
  exportSanitizedLogs: (args: { filePath: string; destinationPath: string }) => number;
};
type Fingerprint = string;

/**
 * Reuse the EXACT privacy-safe exporter exposed by Electron's Activity UI,
 * not an independently implemented redaction scheme. This includes .1 logs.
 * No dialog and no writes to the user's Downloads folder.
 */
export class SafeLogsManager {
  readonly directory: string;
  readonly latestPath: string;
  private lastFingerprint: Fingerprint | undefined;
  constructor(readonly launcherLog: string, autoRecoveryRoot: string) {
    this.directory = join(autoRecoveryRoot, "safe-logs");
    this.latestPath = join(this.directory, "latest.jsonl");
  }
  private async fingerprint(): Promise<Fingerprint | undefined> {
    const parts: string[] = [];
    for (const path of [this.launcherLog + ".1", this.launcherLog]) {
      try {
        const info = await stat(path);
        if (info.isFile()) parts.push(path + ":" + info.size + ":" + info.mtimeMs);
      } catch { /* one rotated source may be absent */ }
    }
    return parts.length ? parts.join("|") : undefined;
  }
  /** Refresh on any new launcher record. Safe to call once per watcher poll. */
  async refresh(force = false): Promise<{ path: string; updated: boolean; records?: number } | undefined> {
    const current = await this.fingerprint();
    if (!current) return undefined;
    if (!force && current === this.lastFingerprint) {
      return { path: this.latestPath, updated: false };
    }
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const records = logging.exportSanitizedLogs({
      filePath: this.launcherLog, destinationPath: this.latestPath,
    });
    this.lastFingerprint = current;
    return { path: this.latestPath, updated: true, records };
  }
  /** Immutable evidence snapshot for this incident, alongside the fresh latest export. */
  async snapshot(incidentId: string): Promise<{ incidentPath: string; latestPath: string }> {
    if (!/^[a-f0-9]{20}$/.test(incidentId)) throw new Error("Invalid incident ID for safe logs");
    const current = await this.refresh(true);
    if (!current) throw new Error("No launcher log is available for a safe export");
    const incidentPath = join(this.directory, incidentId + ".jsonl");
    const temp = incidentPath + "." + process.pid + ".tmp";
    await copyFile(this.latestPath, temp);
    await rename(temp, incidentPath);
    return { incidentPath, latestPath: this.latestPath };
  }
}

