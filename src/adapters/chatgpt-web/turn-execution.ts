import { createHash } from "node:crypto";
import type { AdapterEvent, CodexParsedRequest } from "../../types";
import type { BrokerToolRequest } from "./turn-broker";
import { ChatGptWebAdapterError, ChatGptSteeringObserverSuperseded, chatGptBrowserTabClosedError, chatGptTurnSupersededError } from "./adapter-error";
import {
  chatGptTurnUserRevisionHistory,
  extractChatGptCompactionSourceRevision,
  extractChatGptTurnIdentity,
  extractChatGptTurnUserRevision,
} from "./environment";
import { MAX_CHATGPT_BROWSER_TABS } from "./concurrency";
import type { ChatGptExternalTurnProgress } from "./turn-progress";

function awaitWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    // Keep the underlying retirement promise observed even when the caller arrived after abort;
    // another owner may still depend on its eventual settlement and rejection must not become an
    // unhandled process-level error.
    void promise.catch(() => {});
    return Promise.reject(new DOMException("ChatGPT web turn aborted", "AbortError"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new DOMException("ChatGPT web turn aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      value => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      error => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export type ChatGptBrowserOutcome =
  | { type: "final"; answer: string }
  | { type: "error"; error: Error };

export interface ChatGptTraceEvent {
  kind: "reasoning" | "commentary";
  text: string;
  continuation?: boolean;
}

interface TraceWaiter {
  resolve: () => void;
  reject: (error: Error) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

export class ChatGptTraceFeed {
  private readonly queued: ChatGptTraceEvent[] = [];
  private readonly waiters = new Set<TraceWaiter>();
  private readonly progressObservers = new Set<() => void>();

  observeProgress(observer: () => void): () => void {
    this.progressObservers.add(observer);
    return () => { this.progressObservers.delete(observer); };
  }

  recordProgress(): void {
    for (const observer of this.progressObservers) observer();
  }

  push(event: ChatGptTraceEvent): void {
    const normalized = event.continuation ? event.text : event.text.trim();
    if (!normalized) return;
    this.recordProgress();
    const normalizedEvent = { ...event, text: normalized };
    this.queued.push(normalizedEvent);
    const waiter = this.waiters.values().next().value as TraceWaiter | undefined;
    if (!waiter) return;
    this.waiters.delete(waiter);
    if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener("abort", waiter.onAbort);
    waiter.resolve();
  }

  drain(): ChatGptTraceEvent[] {
    return this.queued.splice(0);
  }

  wait(signal?: AbortSignal): Promise<void> {
    if (this.queued.length > 0) return Promise.resolve();
    if (signal?.aborted) return Promise.reject(new DOMException("trace wait aborted", "AbortError"));
    return new Promise<void>((resolveWait, rejectWait) => {
      const waiter: TraceWaiter = { resolve: resolveWait, reject: rejectWait, ...(signal ? { signal } : {}) };
      if (signal) {
        waiter.onAbort = () => {
          this.waiters.delete(waiter);
          rejectWait(new DOMException("trace wait aborted", "AbortError"));
        };
        signal.addEventListener("abort", waiter.onAbort, { once: true });
      }
      this.waiters.add(waiter);
    });
  }
}

interface TextWaiter {
  resolve: () => void;
  reject: (error: Error) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

/** Append-only browser Markdown feed. Waiters are notifications; `drain` owns consumption. */
export class ChatGptTextFeed {
  private readonly queued: string[] = [];
  private readonly waiters = new Set<TextWaiter>();
  private text = "";

  push(delta: string): void {
    if (!delta) return;
    this.text += delta;
    this.queued.push(delta);
    const waiter = this.waiters.values().next().value as TextWaiter | undefined;
    if (!waiter) return;
    this.waiters.delete(waiter);
    if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener("abort", waiter.onAbort);
    waiter.resolve();
  }

  drain(): string[] {
    return this.queued.splice(0);
  }

  value(): string {
    return this.text;
  }

  wait(signal?: AbortSignal): Promise<void> {
    if (this.queued.length > 0) return Promise.resolve();
    if (signal?.aborted) return Promise.reject(new DOMException("text wait aborted", "AbortError"));
    return new Promise<void>((resolveWait, rejectWait) => {
      const waiter: TextWaiter = { resolve: resolveWait, reject: rejectWait, ...(signal ? { signal } : {}) };
      if (signal) {
        waiter.onAbort = () => {
          this.waiters.delete(waiter);
          rejectWait(new DOMException("text wait aborted", "AbortError"));
        };
        signal.addEventListener("abort", waiter.onAbort, { once: true });
      }
      this.waiters.add(waiter);
    });
  }
}

interface ChatGptTurnRuntimeBase {
  browser: Promise<string>;
  /** Physical helper/Playwright settlement, including the launcher end/release acknowledgement. */
  physicalSettlement: Promise<void>;
  trace: ChatGptTraceFeed;
  text: ChatGptTextFeed;
  usageInput?: CodexParsedRequest;
  conversationKey?: string;
  releaseRetainedConversation?: () => Promise<void>;
  /** Idempotently retire the turn-bound MCP capability after browser and observer settlement. */
  retireCapability?: () => void | Promise<void>;
  submission?: { phase: "prepared" | "send_activated" | "accepted" };
  /** Canonical queued revisions share this journal instead of retiring pending receipts. */
  enqueueSteering?:(incoming:CodexParsedRequest,signal?:AbortSignal)=>boolean|Promise<boolean>;
  activateSteering?:()=>void;
  /** Present only when the visible ChatGPT tab is driven manually through the Codex Zero Risk MCP contract. */
  manualControl?: { surfaceNonce: string };
  cancel: (reason?: Error) => void;
}

export type ChatGptTurnRuntime =
  | (ChatGptTurnRuntimeBase & {
    mode: "tools";
    token: Promise<string>;
    externalProgress: ChatGptExternalTurnProgress;
  })
  | (ChatGptTurnRuntimeBase & { mode: "read-only" });

function executionKey(parsed: CodexParsedRequest, payload: unknown): string {
  return createHash("sha256").update(JSON.stringify({
    modelId: parsed.modelId,
    reasoning: parsed.options.reasoning,
    payload,
  })).digest("hex");
}

function missingReplayIdentity(message:string):ChatGptWebAdapterError {
  return new ChatGptWebAdapterError(message+' Supply an authentic Codex turn before retrying.',
    {status:400,errorType:'invalid_request_error',code:'REPLAY_PROVENANCE_UNVERIFIED',retryable:false});
}

function compactionInputRevision(parsed: CodexParsedRequest): unknown[] {
  const body = parsed._rawBody;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new Error("ChatGPT web compaction requires the complete native Codex request body");
  }
  const input = (body as { input?: unknown }).input;
  if (!Array.isArray(input)) {
    throw new Error("ChatGPT web compaction requires the complete native Codex input history");
  }
  return input;
}

export function chatGptTurnExecutionKey(parsed: CodexParsedRequest): string {
  const identity = extractChatGptTurnIdentity(parsed);
  if (!identity.turnId) throw missingReplayIdentity("ChatGPT web requires native Codex turn_id metadata for browser-session replay");
  return executionKey(parsed, {
    threadId: identity.threadId,
    turnId: identity.turnId,
    purpose: parsed._compactionRequest ? "compaction" : "response",
    revision: parsed._compactionRequest
      ? compactionInputRevision(parsed)
      : extractChatGptTurnUserRevision(parsed),
    ...(!parsed._compactionRequest ? { instructionId: chatGptTurnUserRevisionHistory(parsed).at(-1)?.itemId } : {}),
  });
}

export interface ChatGptInstructionLineage {
  current: string;
  predecessors: ReadonlySet<string>;
}

export function chatGptInstructionLineage(parsed: CodexParsedRequest): ChatGptInstructionLineage {
  const revisions = chatGptTurnUserRevisionHistory(parsed).map(revision => createHash("sha256")
    .update(JSON.stringify([revision.itemId ?? null, revision.content])).digest("hex"));
  const current = revisions.pop();
  if (!current) throw new ChatGptWebAdapterError('ChatGPT web requires a canonical user instruction; supply an authentic Codex instruction or an acknowledged native compaction checkpoint.',
    {status:400,errorType:'invalid_request_error',code:'CURRENT_TURN_USER_REVISION_MISSING',retryable:false});
  return { current, predecessors: new Set(revisions) };
}

/** Exact canonical Responses request identity inside one long-lived browser execution. */
export function chatGptTurnRoundKey(parsed: CodexParsedRequest): string {
  const identity = extractChatGptTurnIdentity(parsed);
  if (!identity.turnId) throw missingReplayIdentity("ChatGPT web requires native Codex turn_id metadata for round replay");
  const body = parsed._rawBody;
  if (!body || typeof body !== "object" || Array.isArray(body)
    || !Array.isArray((body as { input?: unknown }).input)) {
    throw missingReplayIdentity("ChatGPT web requires the complete native Codex input for round replay");
  }
  return executionKey(parsed, {
    threadId: identity.threadId,
    turnId: identity.turnId,
    purpose: parsed._compactionRequest ? "compaction" : "response",
    input: (body as { input: unknown[] }).input,
  });
}

/** Stable identity for limiting automatic retries of one native Codex turn. */
export function chatGptTurnRetryKey(parsed: CodexParsedRequest): string {
  const identity = extractChatGptTurnIdentity(parsed);
  if (!identity.turnId) throw missingReplayIdentity("ChatGPT web requires native Codex turn_id metadata for browser-turn retry budgeting");
  return createHash("sha256").update(JSON.stringify({
    threadId: identity.threadId,
    turnId: identity.turnId,
    purpose: parsed._compactionRequest ? "compaction" : "response",
  })).digest("hex");
}

/** One native Codex thread may own at most one live ChatGPT browser surface. */
export function chatGptThreadOwnershipKey(parsed: CodexParsedRequest): string {
  const identity = extractChatGptTurnIdentity(parsed);
  const owner = identity.threadId
    ? { kind: "thread", id: identity.threadId }
    : identity.promptCacheKey
      ? { kind: "prompt_cache", id: identity.promptCacheKey }
      : identity.turnId
        ? { kind: "turn", id: identity.turnId }
        : undefined;
  if (!owner) throw missingReplayIdentity("ChatGPT web requires native Codex turn identity metadata for browser ownership");
  return createHash("sha256").update(JSON.stringify(owner)).digest("hex");
}

/** Locate the browser response that a native mid-turn compaction replaces. */
export function chatGptCompactionSourceExecutionKey(parsed: CodexParsedRequest): string {
  const identity = extractChatGptTurnIdentity(parsed);
  if (!identity.turnId) throw missingReplayIdentity("ChatGPT web requires native Codex turn_id metadata for browser-session replay");
  const source = extractChatGptCompactionSourceRevision(parsed);
  return executionKey(parsed, {
    threadId: identity.threadId,
    turnId: source.turnId ?? identity.turnId,
    purpose: "response",
    revision: source.content,
    instructionId: source.itemId,
  });
}

export class ChatGptTurnSession {
  supersededError?: Error;
  readonly createdAt = Date.now();
  private lastTouchedAt = this.createdAt;
  readonly browserOutcome: Promise<ChatGptBrowserOutcome>;
  readonly physicalSettlement: Promise<void>;
  private readonly outstandingById = new Map<string, BrokerToolRequest>();
  private readonly deliveredResultIds = new Set<string>();
  private outstandingReasoning: string[] = [];
  private finalReasoning: string[] = [];
  private outstandingPrelude: AdapterEvent[] = [];
  private finalPrelude: AdapterEvent[] = [];
  private settledBrowserOutcome?: ChatGptBrowserOutcome;
  private settledPhysical = false;
  private attachedConversationKey: string | undefined;
  private tail: Promise<void> = Promise.resolve();
  private capabilityRetirementScheduled = false;
  private currentExecution?:string;
  private readonly observerControllers=new Map<string,AbortController>();
  private readonly rounds = new Map<string, {
    events: AdapterEvent[];
    reasoning: string[];
    completed: boolean;
    failure?: Error;
  }>();

  constructor(
    readonly runtime: ChatGptTurnRuntime,
    readonly traceId?: string,
    readonly ownerKey?: string,
    public nativeTurnId?: string,
    readonly nativeThreadId?: string,
    public instruction?: string,
  ) {
    this.attachedConversationKey = runtime.conversationKey;
    this.physicalSettlement = runtime.physicalSettlement.then(
      () => { this.settledPhysical = true; },
      error => {
        this.settledPhysical = true;
        throw error;
      },
    );
    this.browserOutcome = runtime.browser
      .then(answer => ({ type: "final", answer }) as ChatGptBrowserOutcome)
      .catch(error => ({ type: "error", error: error instanceof Error ? error : new Error(String(error)) }) as ChatGptBrowserOutcome)
      .then(outcome => {
      this.settledBrowserOutcome = outcome;
      const error = outcome.type === "error" && outcome.error instanceof ChatGptWebAdapterError
        ? outcome.error : undefined;
      console.info(`[chatgpt-web] browser_settled ${JSON.stringify({
        traceId: this.traceId,
        outcome: outcome.type,
        compaction: runtime.usageInput?._compactionRequest === true,
        ...(!runtime.usageInput?._compactionRequest ? { submission: runtime.submission?.phase ?? "unknown" } : {}),
        ...(error ? { code: error.code, retryable: error.retryable } : {}),
      })}`);
      return outcome;
    });
  }

  runExclusive<T>(task: () => Promise<T>): Promise<T> {
    this.touch();
    const run = this.tail.then(task);
    this.tail = run.then(() => undefined, () => undefined);
    this.scheduleCapabilityRetirement();
    return run;
  }
  adoptExecution(key:string):void {
    this.currentExecution=key;
    for(const [previous,controller] of this.observerControllers)if(previous!==key)controller.abort(new ChatGptSteeringObserverSuperseded());
  }
  observerSignal(key:string):AbortSignal {
    this.currentExecution??=key;
    let controller=this.observerControllers.get(key);
    if(!controller){controller=new AbortController();this.observerControllers.set(key,controller);}
    if(this.currentExecution!==key)controller.abort(new ChatGptSteeringObserverSuperseded());
    return controller.signal;
  }

  touch(): void {
    this.lastTouchedAt = Date.now();
  }

  lastUsedAt(): number {
    return this.lastTouchedAt;
  }

  outstanding(): BrokerToolRequest[] {
    return [...this.outstandingById.values()];
  }

  settledOutcome(): ChatGptBrowserOutcome | undefined {
    return this.settledBrowserOutcome;
  }

  conversationKey(): string | undefined {
    return this.attachedConversationKey;
  }

  detachConversation(conversationKey: string): boolean {
    if (this.attachedConversationKey !== conversationKey) return false;
    this.attachedConversationKey = undefined;
    return true;
  }

  isActive(): boolean {
    return this.settledBrowserOutcome === undefined;
  }

  /** The client-visible browser result can settle before launcher/helper cleanup does. */
  isPhysicallySettled(): boolean {
    return this.settledPhysical;
  }

  setOutstanding(requests: BrokerToolRequest[], reasoning: string[] = [], prelude: AdapterEvent[] = []): void {
    if (this.outstandingById.size > 0) throw new Error("cannot emit a new ChatGPT tool batch while the previous batch is unresolved");
    for (const request of requests) {
      if (this.deliveredResultIds.has(request.callId) || this.outstandingById.has(request.callId)) {
        throw new Error(`duplicate ChatGPT bridge tool call id: ${request.callId}`);
      }
      this.outstandingById.set(request.callId, request);
    }
    this.outstandingReasoning = [...reasoning];
    this.outstandingPrelude = [...prelude];
  }

  hasOutstanding(callId: string): boolean {
    return this.outstandingById.has(callId);
  }

  markResultDelivered(callId: string): void {
    if (!this.outstandingById.delete(callId)) throw new Error(`ChatGPT bridge tool result does not match an outstanding call: ${callId}`);
    this.deliveredResultIds.add(callId);
    if (this.outstandingById.size === 0) {
      this.outstandingReasoning = [];
      this.outstandingPrelude = [];
    }
  }

  reasoningForOutstandingReplay(): string[] {
    return [...this.outstandingReasoning];
  }

  eventsForOutstandingReplay(): AdapterEvent[] {
    return [...this.outstandingPrelude];
  }

  setFinalReasoning(reasoning: string[]): void {
    this.finalReasoning = [...reasoning];
  }

  reasoningForFinalReplay(): string[] {
    return [...this.finalReasoning];
  }

  setFinalEvents(events: AdapterEvent[]): void {
    this.finalPrelude = [...events];
  }

  eventsForFinalReplay(): AdapterEvent[] {
    return [...this.finalPrelude];
  }

  roundEvents(key: string): AdapterEvent[] {
    return [...this.round(key).events];
  }

  roundReasoning(key: string): string[] {
    return [...this.round(key).reasoning];
  }

  appendRoundEvent(key: string, event: AdapterEvent): void {
    this.appendRoundEvents(key, [event]);
  }

  appendRoundEvents(key: string, events: readonly AdapterEvent[]): void {
    if (events.length === 0) return;
    const round = this.round(key);
    if (round.completed) throw new Error("cannot append to a completed ChatGPT native round");
    round.events.push(...events);
  }

  appendRoundReasoning(key: string, values: readonly string[]): void {
    if (values.length === 0) return;
    const round = this.round(key);
    if (round.completed) throw new Error("cannot append reasoning to a completed ChatGPT native round");
    round.reasoning.push(...values);
  }

  completeRound(key: string): void {
    this.round(key).completed = true;
  }

  failRound(key: string, error: Error): void {
    const round = this.round(key);
    round.failure = error;
    round.completed = true;
  }

  roundCompleted(key: string): boolean {
    return this.rounds.get(key)?.completed === true;
  }

  roundFailure(key: string): Error | undefined {
    return this.rounds.get(key)?.failure;
  }

  roundHasTerminalEvent(key: string): boolean {
    return this.rounds.get(key)?.events.some(event => event.type === "done" || event.type === "error") === true;
  }

  cancel(reason?: Error): void {
    this.runtime.cancel(reason);
  }

  private scheduleCapabilityRetirement(): void {
    if (this.capabilityRetirementScheduled || !this.runtime.retireCapability) return;
    this.capabilityRetirementScheduled = true;
    // Register only after the first observer entered `runExclusive`. This ensures an immediately
    // completed mocked/real browser cannot revoke its token ahead of the browser-outcome branch.
    // At physical settlement, read the current tail so every tool-result/reconnect observer that
    // was already admitted finishes before the capability is retired.
    void this.physicalSettlement
      .then(() => this.tail)
      .then(() => this.runtime.retireCapability!())
      .catch(error => {
        console.error(
          `[chatgpt-web] failed to retire settled turn capability: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
  }

  private round(key: string) {
    let round = this.rounds.get(key);
    if (round) return round;
    round = { events: [], reasoning: [], completed: false };
    this.rounds.set(key, round);
    while (this.rounds.size > 512) {
      const oldestCompleted = [...this.rounds].find(([, candidate]) => candidate.completed);
      if (!oldestCompleted) {
        throw new Error("ChatGPT native round journal is full (512 unfinished rounds)");
      }
      this.rounds.delete(oldestCompleted[0]);
    }
    return round;
  }
}

export class ChatGptTurnSessions {
  private readonly entries = new Map<string, ChatGptTurnSession>();
  private readonly conversationHeads = new Map<string, ChatGptTurnSession>();
  private readonly retirements = new Map<string, Promise<void>>();
  private readonly ownerRetirements = new Map<string, Promise<void>>();
  private readonly conversationRetirements = new Map<string, Promise<void>>();
  private readonly physicalRetirements=new WeakMap<ChatGptTurnSession,Promise<void>>();
  private readonly steeringAdmissions = new Map<string, Promise<void>>();
  private readonly steeringReservations = new Set<string>();
  // A launcher cancel-all must retire the native execution, not just discard
  // its in-memory browser handle. Codex /goal can replay that same HTTP turn
  // after Stop; reopening it could duplicate browser sends and tool actions.
  // Keys contain no raw instruction data and are bounded independently.
  private readonly launcherCancelledKeys = new Map<string, { error: Error; at: number }>();
  private readonly launcherCancellationTtlMs = 24 * 60 * 60_000;
  private readonly launcherCancellationMaxKeys = 512;

  private launcherCancelledError(key: string): Error | undefined {
    const record = this.launcherCancelledKeys.get(key);
    if (!record) return undefined;
    if (Date.now() - record.at > this.launcherCancellationTtlMs) {
      this.launcherCancelledKeys.delete(key);
      return undefined;
    }
    return record.error;
  }

  private rememberLauncherCancellation(key: string, reason: Error): void {
    this.launcherCancelledKeys.delete(key);
    this.launcherCancelledKeys.set(key, { error: new ChatGptWebAdapterError(
      "This native Codex turn was cancelled by the launcher. Submit a new turn to continue; a cancelled request cannot be replayed.",
      { status: 499, errorType: "client_closed_request", code: "client_cancelled",
        retryable: false, cause: reason },
    ), at: Date.now() });
    while (this.launcherCancelledKeys.size > this.launcherCancellationMaxKeys) {
      this.launcherCancelledKeys.delete(this.launcherCancelledKeys.keys().next().value!);
    }
  }

  constructor(
    private readonly ttlMs = 30 * 60_000,
    private readonly maxEntries = 256,
  ) {}

  getOrCreate(
    key: string,
    start: () => ChatGptTurnRuntime,
    traceId?: string,
    ownerKey?: string,
    nativeTurnId?: string,
    nativeThreadId?: string,
    instruction?: string,
  ): ChatGptTurnSession {
    this.prune();
    const cancelled = this.launcherCancelledError(key);
    if (cancelled) throw cancelled;
    const existing = this.entries.get(key);
    if (existing) {
      if (existing.supersededError) throw existing.supersededError;
      existing.touch();
      return existing;
    }
    const active = [...new Set(this.entries.values())].filter(session => session.isActive()).length;
    if (active >= MAX_CHATGPT_BROWSER_TABS) {
      throw new Error(
        `ChatGPT Web supports at most ${MAX_CHATGPT_BROWSER_TABS} simultaneous browser turns; close or finish a browser tab before starting another`,
      );
    }
    if (this.entries.size + this.steeringReservations.size >= this.maxEntries) throw new Error(`ChatGPT web session registry is full (${this.maxEntries} entries)`);
    const session = new ChatGptTurnSession(start(), traceId, ownerKey, nativeTurnId, nativeThreadId, instruction);
    this.entries.set(key, session);
    const conversationKey = session.conversationKey();
    if (conversationKey) this.conversationHeads.set(conversationKey, session);
    return session;
  }

  private canReattachNativeToolResult(
    session: ChatGptTurnSession,
    nativeTurnId: string | undefined,
    nativeThreadId: string | undefined,
    instruction: ChatGptInstructionLineage | undefined,
    incoming: CodexParsedRequest | undefined,
  ): boolean {
    if (!session.isActive() || !nativeTurnId || !nativeThreadId || !incoming
      || session.nativeTurnId !== nativeTurnId
      || session.nativeThreadId !== nativeThreadId) return false;
    // A canonical new instruction can legitimately contain the preceding
    // call's result. It must still supersede/steer the old turn.
    if (instruction && session.instruction
      && instruction.current !== session.instruction
      && instruction.predecessors.has(session.instruction)) return false;
    const trustedSource=session.runtime.usageInput?._autoCompactSourceInstruction;
    if (trustedSource && instruction
      && instruction.current !== trustedSource
      && instruction.current !== session.instruction) return false;
    const calls = session.outstanding();
    if (calls.length === 0) return false;
    const results = incoming.context.messages.filter(message => message.role === "toolResult");
    return calls.every(call => results.filter(result => result.toolCallId === call.callId).length === 1);
  }

  private reattachNativeToolResult(key: string, session: ChatGptTurnSession, reason: string): ChatGptTurnSession {
    if (!this.entries.has(key) && this.entries.size + this.steeringReservations.size >= this.maxEntries)
      throw new Error("ChatGPT native tool-result alias journal is full");
    // No new tool invocation or browser Send: this only reattaches the
    // verified native result observer to its original physical turn.
    session.adoptExecution(key);
    this.entries.set(key, session);
    session.touch();
    console.info("[chatgpt-web] native_tool_result_reattached " + JSON.stringify({
      traceId: session.traceId ?? "unknown",
      pendingTools: session.outstanding().length,
      reason,
    }));
    return session;
  }

  async getOrCreateAfterOwnerRetirement(
    key: string,
    ownerKey: string,
    start: () => ChatGptTurnRuntime,
    traceId?: string,
    signal?: AbortSignal,
    nativeTurnId?: string,
    nativeThreadId?: string,
    instruction?: ChatGptInstructionLineage,
    steeringInput?:CodexParsedRequest,
  ): Promise<ChatGptTurnSession> {
    for (;;) {
      if (signal?.aborted) throw new DOMException("ChatGPT web turn aborted", "AbortError");
      const cancelled = this.launcherCancelledError(key);
      if (cancelled) throw cancelled;
      const existing = this.entries.get(key);
      if (existing) {
        if (existing.supersededError) throw existing.supersededError;
        // The original (uncompacted) Codex key may still point at a
        // deterministic pre-Send canonical-budget error. The adapter retries
        // after local auto-compaction under a different key, then emits a
        // real native command. When its result arrives, do not replay that
        // obsolete pre-Send error and retire the active compacted broker.
        const stalePreSend = existing.runtime.submission?.phase === "prepared"
          && existing.settledOutcome()?.type === "error";
        if (stalePreSend) {
          const compactedOwner = [...this.entries].find(([otherKey, session]) =>
            otherKey !== key && session !== existing && session.ownerKey === ownerKey
            && this.canReattachNativeToolResult(session, nativeTurnId, nativeThreadId,
              instruction, steeringInput));
          if (compactedOwner) {
            return this.reattachNativeToolResult(key, compactedOwner[1],
              "stale_pre_send_compaction_key");
          }
        }
        existing.touch();
        return existing;
      }
      const pending = this.retirements.get(key) ?? this.ownerRetirements.get(ownerKey) ?? this.steeringAdmissions.get(ownerKey);
      if (pending) {
        await awaitWithAbort(pending, signal);
        continue;
      }
      const activeOwner = [...this.entries].find(([ownedKey, session]) => (
        ownedKey !== key && session.ownerKey === ownerKey && !session.isPhysicallySettled()
      ));
      if (activeOwner) {
        const [ownedKey, ownedSession] = activeOwner;
        // A completed native command can return on a different logical
        // key after same-turn auto-compaction. Strong native identity plus
        // the exact pending call IDs authorizes reattachment, not re-execution.
        if (this.canReattachNativeToolResult(ownedSession, nativeTurnId,
          nativeThreadId, instruction, steeringInput)) {
          return this.reattachNativeToolResult(key, ownedSession,
            "same_native_turn_compaction_revision");
        }
        if (ownedSession.isActive() && instruction && ownedSession.instruction
          && instruction.current !== ownedSession.instruction) {
          if (!instruction.predecessors.has(ownedSession.instruction)) throw chatGptTurnSupersededError();
          if (steeringInput && ownedSession.runtime.enqueueSteering) {
            if (this.entries.size + this.steeringReservations.size >= this.maxEntries)
              throw new Error('ChatGPT steering alias journal is full');
            this.steeringReservations.add(key);
            const admission = Promise.resolve().then(() => ownedSession.runtime.enqueueSteering!(steeringInput, signal))
              .then(admitted => {
                if (!admitted) return false;
                // Keep the alias with its committed queue revision if the HTTP observer
                // disconnects at this boundary; a reconnect must retain the admitted delta.
                ownedSession.instruction=instruction.current;ownedSession.nativeTurnId=nativeTurnId;
                ownedSession.adoptExecution(key);
                this.entries.set(key,ownedSession);ownedSession.touch();return true;
              });
            const settlement = admission.then(() => undefined, () => undefined).finally(() => {
              this.steeringReservations.delete(key);
              if (this.steeringAdmissions.get(ownerKey) === settlement) this.steeringAdmissions.delete(ownerKey);
            });
            this.steeringAdmissions.set(ownerKey, settlement);
            if (await awaitWithAbort(admission, signal)) return ownedSession;
          }
          // Native steering can return the old tool result and a new instruction in one request.
          // Waiting for the old browser here deadlocks before that result can be consumed. Retire
          // its capability and rebuild from the complete canonical history, including that result.
          // Keep the old entry terminal so a delayed replay cannot restart superseded work.
          const reason = chatGptTurnSupersededError();
          ownedSession.supersededError = reason;
          this.forgetConversationHead(ownedSession);
          await awaitWithAbort(this.beginRetirement(ownedKey, ownedSession, reason), signal);
          continue;
        }
        // A completed response may still be releasing its browser surface. Sequential work
        // waits for that cleanup; preemption requires a proven newer canonical instruction.
        await awaitWithAbort(ownedSession.physicalSettlement, signal);
        continue;
      }
      if (signal?.aborted) throw new DOMException("ChatGPT web turn aborted", "AbortError");
      return this.getOrCreate(key, start, traceId, ownerKey, nativeTurnId, nativeThreadId, instruction?.current);
    }
  }

  /** Only an accepted native Web Send from the exact same turn can restore a missing compact source. */
  acceptedSourceForNativeTurn(
    threadId: string,
    turnId: string,
    modelId: string,
    reasoning: CodexParsedRequest["options"]["reasoning"],
  ): ReturnType<typeof extractChatGptCompactionSourceRevision> | undefined {
    const candidates = [...new Set(this.entries.values())].filter(session => {
      const input = session.runtime.usageInput;
      return session.nativeThreadId === threadId
        && session.nativeTurnId === turnId
        && session.runtime.submission?.phase === "accepted"
        && input?.modelId === modelId
        && input.options.reasoning === reasoning
        && !input._compactionRequest;
    });
    let resolved: ReturnType<typeof extractChatGptCompactionSourceRevision> | undefined;
    for (const candidate of candidates) {
      const input = candidate.runtime.usageInput!;
      let revision: ReturnType<typeof extractChatGptCompactionSourceRevision>;
      try {
        revision = extractChatGptCompactionSourceRevision({ ...input, _compactionRequest: true });
      } catch {
        continue;
      }
      const original = extractChatGptTurnIdentity(input);
      if (original.threadId !== threadId || original.turnId !== turnId
        || (revision.turnId && revision.turnId !== turnId)) continue;
      // Two distinct admitted revisions cannot silently substitute for each other.
      if (resolved && JSON.stringify(resolved) !== JSON.stringify(revision)) return undefined;
      resolved = revision;
    }
    return resolved ? structuredClone(resolved) : undefined;
  }

  find(key: string): ChatGptTurnSession | undefined {
    const session = this.entries.get(key);
    session?.touch();
    return session;
  }

  findConversationHead(conversationKey: string): ChatGptTurnSession | undefined {
    const session = this.conversationHeads.get(conversationKey);
    session?.touch();
    return session;
  }

  /**
   * Fallback for an exact native /compact arriving after its browser response
   * lost retained-conversation indexation (checkpoint epoch, source cleanup).
   * Native Codex has already executed the command and supplied its result IN
   * the compaction request; never allow a fresh-summary fallback to strand
   * that command behind the MCP's 90-second response deadline.
   *
   * Not a general history search: require the original owner, native task,
   * model/effort, authenticated source instruction, and every pending call ID.
   * Missing/ambiguous proof must not authorize tool delivery or a second Send.
   */
  findActiveNativeCompactionSource(
    parsed: CodexParsedRequest,
    ownerKey: string,
  ): ChatGptTurnSession | undefined {
    if (!parsed._compactionRequest) return undefined;
    const identity = extractChatGptTurnIdentity(parsed);
    if (!identity.threadId || !identity.turnId) return undefined;
    const revision = extractChatGptCompactionSourceRevision(parsed);
    const results = parsed.context.messages.filter(message => message.role === "toolResult");
    const candidates = [...new Set(this.entries.values())].filter(session => {
      if (!session.isActive() || session.ownerKey !== ownerKey
        || session.nativeThreadId !== identity.threadId
        || session.nativeTurnId !== identity.turnId
        || session.runtime.mode !== "tools") return false;
      const original = session.runtime.usageInput;
      if (!original || original._compactionRequest
        || original.modelId !== parsed.modelId
        || original.options.reasoning !== parsed.options.reasoning) return false;
      const sourceRevision = chatGptTurnUserRevisionHistory(original).at(-1);
      if (!sourceRevision || JSON.stringify(sourceRevision.content) !== JSON.stringify(revision.content)
        || (revision.itemId && sourceRevision.itemId && revision.itemId !== sourceRevision.itemId)
        // Authenticated /goal continuations can retain a source human item
        // from an earlier native turn; compare source identity to source
        // identity, not to the new task's turn_id.
        || (revision.turnId && sourceRevision.turnId && revision.turnId !== sourceRevision.turnId)) return false;
      const outstanding = session.outstanding();
      return outstanding.length > 0 && outstanding.every(call =>
        results.filter(result => result.toolCallId === call.callId).length === 1);
    });
    if (candidates.length !== 1) return undefined;
    const session = candidates[0]!;
    session.touch();
    return session;
  }

  /** Safety-only signal: a same-native-turn tool still owns the browser, but
   * the compact request has not supplied enough provenance to settle it.
   * Fallback must not start a competing browser or silently abandon the tool. */
  hasUnresolvedNativeCompactionToolOwner(
    parsed: CodexParsedRequest,
    ownerKey: string,
  ): boolean {
    if (!parsed._compactionRequest) return false;
    const identity = extractChatGptTurnIdentity(parsed);
    if (!identity.threadId || !identity.turnId) return false;
    return [...new Set(this.entries.values())].some(session =>
      session.isActive() && session.ownerKey === ownerKey
      && session.nativeThreadId === identity.threadId
      && session.nativeTurnId === identity.turnId
      && session.runtime.mode === "tools" && session.outstanding().length > 0);
  }

  /** Wait for a retained conversation epoch that has been detached but not physically released. */
  async waitForConversationRetirement(conversationKey: string, signal?: AbortSignal): Promise<void> {
    const pending = this.conversationRetirements.get(conversationKey);
    if (pending) await awaitWithAbort(pending, signal);
  }

  async retireConversationAndWait(conversationKey: string): Promise<number> {
    return this.closeConversationAndWait(conversationKey);
  }

  /**
   * Close the physical retained-chat epoch without discarding a terminal response that won the
   * compaction race before any compaction instruction reached that response. The detached logical
   * session remains addressable by its exact Responses execution key, so the post-compaction
   * native round can consume the already-committed answer instead of opening another browser turn.
   */
  async retireConversationPreservingFinalResponse(
    conversationKey: string,
    preserved: ChatGptTurnSession,
    preservedExecutionKey: string,
  ): Promise<number> {
    if (!preservedExecutionKey) throw new Error("Preserved ChatGPT response execution key is required");
    const outcome = preserved.settledOutcome();
    if (!outcome || outcome.type !== "final") {
      throw new Error("Only a settled final ChatGPT response can survive retained-conversation retirement");
    }
    return this.closeConversationAndWait(conversationKey, {
      session: preserved,
      executionKey: preservedExecutionKey,
    });
  }

  private async closeConversationAndWait(
    conversationKey: string,
    preserved?: { session: ChatGptTurnSession; executionKey: string },
  ): Promise<number> {
    const pending = this.conversationRetirements.get(conversationKey);
    if (pending) {
      await pending;
      return 0;
    }
    const matches = [...this.entries].filter(([, session]) => (
      session.conversationKey() === conversationKey
    ));
    if (matches.length === 0) return 0;
    if (preserved && !matches.some(([, session]) => session === preserved.session)) {
      throw new Error("The final ChatGPT response does not own the retained conversation being retired");
    }
    const target = preserved ? this.entries.get(preserved.executionKey) : undefined;
    if (target && target !== preserved?.session) {
      throw new Error("The compacted ChatGPT response execution key is already owned by another session");
    }
    this.conversationHeads.delete(conversationKey);
    const detached=new Set<ChatGptTurnSession>();
    for (const [key, session] of matches) {
      if (this.entries.get(key) === session
        && (session !== preserved?.session || key !== preserved.executionKey)) {
        this.entries.delete(key);
      }
      if(detached.has(session))continue;
      detached.add(session);
      if (session.isActive()) session.cancel();
      if (!session.detachConversation(conversationKey)) {
        throw new Error("ChatGPT retained-conversation ownership changed during retirement");
      }
    }
    if (preserved) this.entries.set(preserved.executionKey, preserved.session);
    const release = matches.findLast(([, session]) => (
      session.runtime.releaseRetainedConversation !== undefined
    ))?.[1].runtime.releaseRetainedConversation;
    const retirement = Promise.all(matches.map(([, session]) => session.physicalSettlement))
      .then(async () => { await release?.(); });
    this.conversationRetirements.set(conversationKey, retirement);
    try {
      await retirement;
    } finally {
      if (this.conversationRetirements.get(conversationKey) === retirement) {
        this.conversationRetirements.delete(conversationKey);
      }
    }
    return new Set(matches.map(([,session])=>session)).size;
  }

  async waitForRetirement(key: string): Promise<void> {
    await this.retirements.get(key);
  }

  async retireAndWait(key: string, signal?: AbortSignal): Promise<boolean> {
    const pending = this.retirements.get(key);
    if (pending) {
      await awaitWithAbort(pending, signal);
      return true;
    }
    const session = this.entries.get(key);
    if (!session) return false;

    this.entries.delete(key);
    this.forgetConversationHead(session);
    await awaitWithAbort(this.beginRetirement(key, session), signal);
    return true;
  }

  retire(key: string, session: ChatGptTurnSession): boolean {
    if (this.entries.get(key) !== session) return false;
    this.entries.delete(key);
    this.forgetConversationHead(session);
    this.beginRetirement(key, session);
    return true;
  }

  /** Cancel only active responses whose exact native turn ids Codex marked as interrupted. */
  retireAbortedOwnerTurns(
    ownerKey: string,
    abortedTurnIds: ReadonlySet<string>,
    keepKey: string,
  ): number {
    const matches = [...this.entries].filter(([key, session]) => (
      key !== keepKey
      && session.ownerKey === ownerKey
      && session.nativeTurnId !== undefined
      && abortedTurnIds.has(session.nativeTurnId)
      && session.isActive()
    ));
    for (const [key, session] of matches) {
      this.entries.delete(key);
      this.forgetConversationHead(session);
      this.beginRetirement(key, session);
    }
    return matches.length;
  }

  clear(): number {
    const cancelled = this.entries.size;
    for (const [key, session] of this.entries) this.beginRetirement(key, session);
    this.entries.clear();
    this.conversationHeads.clear();
    return cancelled;
  }

  /** Explicit launcher Stop-all: fail subsequent replays of these exact
   * executions instead of restarting an already cancelled /goal turn.
   * Ordinary clear() still resets test/shutdown registries without recording
   * an operator cancellation, and a new native turn key is unaffected. */
  cancelAllForLauncher(reason: Error): number {
    for (const key of this.entries.keys()) this.rememberLauncherCancellation(key, reason);
    return this.clear();
  }

  async cancelTrace(traceId: string, reason = chatGptBrowserTabClosedError()): Promise<number> {
    const cancellation = this.beginCancelTrace(traceId, reason);
    await cancellation.settlement;
    return cancellation.cancelled;
  }

  /** Revoke execution immediately; keep physical cleanup tracked independently of the UI receipt. */
  beginCancelTrace(traceId: string, reason: Error): { cancelled: number; settlement: Promise<void> } {
    const sessions = [...new Set(this.entries.values())]
      .filter(session => session.traceId === traceId && session.isActive());
    for (const session of sessions) session.cancel(reason);
    return { cancelled: sessions.length, settlement: Promise.all(sessions.map(session => session.physicalSettlement)).then(() => undefined) };
  }

  /**
   * Begin retiring only the browser execution owned by the exact native Codex turn.
   *
   * Codex runs Interrupt hooks synchronously with a short deadline. Ownership is removed and the
   * abort is delivered before this method returns; physical helper cleanup remains represented by
   * `settlement`, so replacement turns still serialize behind the real teardown without blocking
   * the hook acknowledgement itself.
   */
  cancelNativeTurn(
    threadId: string,
    turnId: string,
    reason: Error,
  ): { cancelled: number; settlement: Promise<void> } {
    const matches = [...this.entries].filter(([, session]) => (
      session.nativeThreadId === threadId
      && session.nativeTurnId === turnId
    ));
    for (const [key, session] of matches) {
      if (this.entries.get(key) !== session) continue;
      this.entries.delete(key);
      this.forgetConversationHead(session);
    }
    const settlement = Promise.all(
      matches.map(([key, session]) => this.beginRetirement(key, session, reason)),
    ).then(() => undefined);
    return { cancelled: matches.length, settlement };
  }

  cancelledError(traceId: string): Error | undefined {
    for (const session of this.entries.values()) {
      if (session.traceId !== traceId) continue;
      if (session.supersededError) return session.supersededError;
      const outcome = session.settledOutcome();
      if (outcome?.type !== "error") continue;
      if ("code" in outcome.error && outcome.error.code === "client_cancelled") return outcome.error;
    }
    return undefined;
  }

  activeCount(): number {
    this.prune();
    let active = 0;
    for (const session of new Set(this.entries.values())) if (session.isActive()) active += 1;
    return active;
  }

  private prune(): void {
    const cutoff = Date.now() - this.ttlMs;
    for (const [key, session] of this.entries) {
      if (session.isActive() || session.lastUsedAt() >= cutoff) continue;
      session.cancel();
      this.entries.delete(key);
      this.forgetConversationHead(session);
    }
  }

  private forgetConversationHead(session: ChatGptTurnSession): void {
    const conversationKey = session.conversationKey();
    if (conversationKey && this.conversationHeads.get(conversationKey) === session) {
      this.conversationHeads.delete(conversationKey);
    }
  }

  private beginRetirement(key: string, session: ChatGptTurnSession, reason?: Error): Promise<void> {
    const existing = this.retirements.get(key)??this.physicalRetirements.get(session);
    if (existing){
      this.retirements.set(key,existing);
      void existing.then(()=>{if(this.retirements.get(key)===existing)this.retirements.delete(key);});
      return existing;
    }
    const conversationKey = session.conversationKey();
    session.cancel(reason);
    const retirement = session.physicalSettlement;
    this.physicalRetirements.set(session,retirement);
    this.retirements.set(key, retirement);
    void retirement.then(() => {
      if (this.retirements.get(key) === retirement) this.retirements.delete(key);
    });
    if (session.ownerKey) {
      const previous = this.ownerRetirements.get(session.ownerKey);
      const ownerRetirement = previous
        ? Promise.all([previous, retirement]).then(() => undefined)
        : retirement;
      this.ownerRetirements.set(session.ownerKey, ownerRetirement);
      void ownerRetirement.then(() => {
        if (this.ownerRetirements.get(session.ownerKey!) === ownerRetirement) {
          this.ownerRetirements.delete(session.ownerKey!);
        }
      });
    }
    if (conversationKey) {
      const previous = this.conversationRetirements.get(conversationKey);
      const conversationRetirement = previous
        ? Promise.all([previous, retirement]).then(() => undefined)
        : retirement;
      this.conversationRetirements.set(conversationKey, conversationRetirement);
      const forgetConversationRetirement = () => {
        if (this.conversationRetirements.get(conversationKey) === conversationRetirement) {
          this.conversationRetirements.delete(conversationKey);
        }
      };
      void conversationRetirement.then(
        forgetConversationRetirement,
        forgetConversationRetirement,
      );
    }
    return retirement;
  }
}

export const chatGptTurnSessions = new ChatGptTurnSessions();

/**
 * Restore a real authenticated user message for compact-only /goal requests whose native
 * input consists of tool results and synthetic goal fragments. This never invents content.
 * The normal explicit native user message takes precedence over the retained owner.
 */
export function bindAcceptedCompactionSource(
  parsed: CodexParsedRequest,
  sessions: ChatGptTurnSessions = chatGptTurnSessions,
): boolean {
  if (!parsed._compactionRequest) return false;
  let failedProvenance: ChatGptWebAdapterError | undefined;
  try {
    extractChatGptCompactionSourceRevision(parsed);
    return true;
  } catch (error) {
    if (!(error instanceof ChatGptWebAdapterError)
      || (error.code !== "COMPACTION_SOURCE_USER_MESSAGE_MISSING"
        && error.code !== "REPLAY_PROVENANCE_UNVERIFIED")) throw error;
    if (error.code === "REPLAY_PROVENANCE_UNVERIFIED") failedProvenance = error;
  }
  const identity = extractChatGptTurnIdentity(parsed);
  if (!identity.threadId || !identity.turnId) return false;
  const accepted = sessions.acceptedSourceForNativeTurn(
    identity.threadId, identity.turnId, parsed.modelId, parsed.options.reasoning,
  );
  // Missing-source is a normal recoverable preflight; rejected native replay is
  // recoverable only when this independent accepted-send witness exists.
  if (!accepted) {
    if (failedProvenance) throw failedProvenance;
    return false;
  }
  parsed._trustedCompactionSource = {
    threadId: identity.threadId, turnId: identity.turnId,
    modelId: parsed.modelId, reasoning: parsed.options.reasoning,
    revision: accepted,
  };
  extractChatGptCompactionSourceRevision(parsed);
  console.info("[chatgpt-web] compaction_source_recovered source=accepted_native_turn");
  return true;
}
