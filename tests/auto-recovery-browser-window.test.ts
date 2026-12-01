import {expect,test} from "bun:test";
import {BrowserWindowGate,requiresExistingProjectTab,windowsExistingProjectWindowProbe}
  from "../src/auto-recovery/browser-window";
import type {JournalEntry} from "../src/auto-recovery/watcher";

const isGuarded=(status:JournalEntry["status"],attempts=0)=>
  requiresExistingProjectTab({status,attempts});

test("WAITING_AGENT never launches Playwright's Welcome tab when its existing browser is closed",()=>{
  let called=0;
  const gate=new BrowserWindowGate(()=>{called++;return false;});
  expect(isGuarded("WAITING_AGENT")).toBe(true);
  expect(isGuarded("SEND_ATTEMPTED")).toBe(true);
  expect(gate.canPollExistingProjectTab()).toBe(false);
  expect(called).toBe(1);
});

test("Old PREPARING retries require an existing window; fresh QUEUED incident is still dispatchable",()=>{
  expect(isGuarded("PREPARING",1)).toBe(true);
  expect(isGuarded("PREPARING",4)).toBe(true);
  expect(isGuarded("QUEUED",0)).toBe(false);
  expect(isGuarded("RESTART_PENDING",1)).toBe(false);
  expect(isGuarded("RESUME_PENDING",1)).toBe(false);
});

test("Browser ownership probe is read-only and fails closed on unavailable Windows evidence",()=>{
  expect(new BrowserWindowGate(()=>true).canPollExistingProjectTab()).toBe(true);
  expect(new BrowserWindowGate(()=>false).canPollExistingProjectTab()).toBe(false);
  expect(new BrowserWindowGate(()=>{throw new Error("WMI failed")}).canPollExistingProjectTab()).toBe(false);
  expect(typeof windowsExistingProjectWindowProbe()).toBe("boolean");
});

