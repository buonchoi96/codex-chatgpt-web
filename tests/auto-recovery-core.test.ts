import { expect, test } from "bun:test";
import {
  selectRecoveryChat, parseRolloutIncident, parseLauncherIncident,
  parseBrowserTurnIncident, incidentPrompt,
} from "../src/auto-recovery/core";

const url = (id: number) => "https://chatgpt.com/c/" +
  String(id).padStart(8, "0") + "-aabb-ccdd-eeff-001122334455";

test("Pinned project conversation always wins over a higher unpinned ID", () => {
  const chat = selectRecoveryChat([
    { title: "codex-chatgpt-web #88", href: url(88), pinned: false },
    { title: "codex-chatgpt-web #02", href: url(2), pinned: true },
    { title: "codex-chatgpt-web #09", href: url(9), pinned: true },
  ]);
  expect(chat?.number).toBe(9);
  expect(chat?.pinned).toBe(true);
});
test("Highest numeric project ID wins without Pinned, not lexicographic order", () => {
  const chat = selectRecoveryChat([
    { title: "codex-chatgpt-web #9", href: url(9), pinned: false },
    { title: "codex-chatgpt-web #10…message snippet", href: url(10) + "?src=history_search", pinned: false },
    { title: "codex-chatgpt-web #001", href: url(1), pinned: false },
  ]);
  expect(chat?.number).toBe(10);
  expect(chat?.url).toBe(url(10));
});
test("Rejects untrusted text and redirects even when title matches", () => {
  const x = selectRecoveryChat([
    { title: "codex-chatgpt-web #100", href: "https://evil.example/c/12345678-aabb-ccdd-eeff-001122334455", pinned: true },
    { title: "codex-chatgpt-web #12suffix", href: url(12), pinned: true },
    { title: "codex-chatgpt-web #11", href: "javascript:alert(1)", pinned: false },
  ]);
  expect(x).toBeUndefined();
});
test("Rollout only flags a failed terminal task and stores no private error text", () => {
  const p = "E:\\Codex\\sessions\\2026\\11\\17\\rollout-2026-11-17T01-44-29-01a1e5ac-c9d0-7030-888c-41ab26601a09.jsonl";
  const ok = parseRolloutIncident(JSON.stringify({
    type: "event_msg", payload: { type: "task_complete", turn_id: "turn-13",
      error: { message: "sensitive information", codex_error_info: { type: "http2_protocol_error" } } },
  }), p);
  expect(ok?.source).toBe("codex-rollout");
  expect(ok?.sessionId).toBe("01a1e5ac-c9d0-7030-888c-41ab26601a09");
  expect(ok?.code).toBe("http2_protocol_error");
  expect(incidentPrompt(ok!)).not.toContain("sensitive information");
  expect(parseRolloutIncident(JSON.stringify({
    type: "event_msg", payload: { type: "task_complete", error: null },
  }), p)).toBeUndefined();
  expect(parseRolloutIncident(JSON.stringify({
    type: "event_msg", payload: { type: "turn_aborted", error: { message: "aborted" } },
  }), p)).toBeUndefined();
});
test("Launcher and browser-turn classify terminal failures only", () => {
  const path = "launcher.jsonl";
  const source = JSON.stringify({
    at: "2026-11-17T00:00:00Z",
    event: "browser.turn_ended", detail: { status: "failed", traceId: "0123456789ab" },
  });
  expect(parseLauncherIncident(source,path)?.traceId).toBe("0123456789ab");
  expect(parseLauncherIncident(source.replace('"failed"','"aborted"'),path)).toBeUndefined();
  expect(parseBrowserTurnIncident({
    checkpoint: "turn-failed", traceId: "0123456789ab",
    error: "Private user content", capturedAt: "2026-11-17T00:00:00Z",
  },"trace/12-turn-failed.json")?.traceId).toBe("0123456789ab");
  expect(parseBrowserTurnIncident({checkpoint:"turn-completed",traceId:"abc",error:"str"},"s")).toBeUndefined();
});

