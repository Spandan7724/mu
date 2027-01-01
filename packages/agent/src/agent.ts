import { randomUUID } from "node:crypto";
import {
  type AssistantMessage,
  addUsage,
  type Credential,
  defaultModelRef,
  findModel,
  getProvider,
  type ModelInfo,
  type PromptSection,
  type Provider,
  type StreamOpts,
  supportedThinkingLevels,
  type ThinkingLevel,
  thinkingLevelForModel,
  type Usage,
  zeroUsage,
} from "@mu-agent/ai";
import { MAX_TURN_RETRIES, sleep, turnRetryDelayMs } from "@mu-agent/ai/internal";
import {
  type AgentContext,
  type AgentEvent,
  type AgentMessage,
  type AnyTool,
  type CheckpointDiffFile,
  type CheckpointEntry,
  CheckpointHistory,
  type CheckpointProvider,
  CompactionError,
  type CompactionTrigger,
  type CustomMessage,
  compact as compactContext,
  customMessage,
  type EventSink,
  type ExtensionHost,
  estimateTextTokens,
  estimateTokens,
  type Interruption,
  isContextTooLongResult,
  type LoopConfig,
  MemorySessionStore,
  microcompact,
  type PermissionReply,
  type PermissionRequest,
  type PermissionRule,
  type ProfileRuntime,
  runLoop,
  SESSION_VERSION,
  type SessionStore,
  SessionTree,
  shouldCompact,
  type TreeEntry,
  type TurnInfo,
  type UserContent,
  type UserMessage,
  userMessage,
} from "@mu-agent/core";
import {
  AUTO_COMPACT_THRESHOLD,
  applyCompaction,
  contextState,
  DEFAULT_KEEP_RECENT_TOKENS,
  MICROCOMPACT_THRESHOLD,
  permissionOutcome,
  SUPERSEDE_WITHIN_TURNS,
} from "@mu-agent/core/internal";
import type { z } from "zod";
import { type Budget, type BudgetBreach, checkBudget, totalTokens } from "./budget.ts";
import {
  attachedUsageLines,
  type CostReport,
  contextBreakdown,
  EXTERNAL_USAGE_TYPE,
  type ExternalUsageData,
  isExternalUsageData,
  UsageLedger,
  type UsageLine,
} from "./cost-report.ts";
import { createPermissionGate } from "./permission-gate.ts";
import { appendCompactionBoundary, mappedReplacements } from "./session-replacements.ts";
import {
  STRUCTURED_OUTPUT_REMINDERS,
  STRUCTURED_OUTPUT_TOOL,
  StructuredOutputError,
  structuredOutputPrompt,
  structuredOutputReminder,
  structuredOutputTool,
} from "./structured-output.ts";
import { TurnChanges } from "./turn-changes.ts";
import { resolveWebSearchBackend } from "./web-search.ts";

const DEFAULT_PERMISSIONS: PermissionRule[] = [{ permission: "*", pattern: "*", action: "allow" }];

const DEFAULT_SYSTEM_PROMPT =
  "You are a capable and direct assistant. Use the tools available to you to complete the user's task. Be concise: answer what was asked without padding. When a task is done, say so plainly.";

// Which agent a system prompt is built for: the main conversation or a subagent.
export type PromptAgent = "main" | "task" | "counsel" | "recall";

export interface SystemPromptContext {
  modelRef: string;
  agent: PromptAgent;
}

// Derives the prompt actually sent from the one mu would send. Called once per model
// and agent, and the result is reused, so the prompt stays stable for provider caching.
export type SystemPromptBuilder = (
  defaults: PromptSection[],
  context: SystemPromptContext,
) => PromptSection[];

export type HaltReason = "done" | "aborted" | "error" | "maxTurns" | "maxCostUsd" | "maxTokens";

export interface AgentOptions {
  model?: string | ModelInfo;
  provider?: Provider;
  // Text or sections replace the default prompt; a function derives the prompt from it,
  // for the main agent and every subagent.
  systemPrompt?: string | PromptSection[] | SystemPromptBuilder;
  // The default prompt for a model (a profile's per-model variants).
  promptFor?: (modelRef: string, model: ModelInfo) => PromptSection[];
  promptAgent?: PromptAgent;
  tools?: AnyTool[];
  permissions?: PermissionRule[];
  // Library default is DENY: an unattended process must never hang on a prompt.
  onPermission?: (request: PermissionRequest) => Promise<PermissionReply>;
  budget?: Budget;
  session?: SessionStore;
  sessionId?: string;
  // Stored in the session header so every surface can identify and reconstruct
  // the profile-specific conversation environment.
  sessionProfile?: string;
  sessionEnvironment?: Record<string, string>;
  thinkingLevel?: ThinkingLevel;
  // How long the provider may stay silent before the request is made again; 0 waits without end.
  idleTimeoutMs?: number;
  // How long a reply may keep coming before it counts as runaway and is asked for again; none
  // unless set.
  replyTimeoutMs?: number;
  apiKey?: string;
  // Resolved for the active provider before every model request. Returning
  // undefined preserves that provider's explicit/env API-key fallback.
  getCredentials?: (provider: string) => Promise<Credential | undefined>;
  // Typed context messages seeded once at the start of a session (profiles use
  // this for environment + project instructions — never a system-prompt edit).
  initialMessages?: AgentMessage[];
  // Domain-neutral refresh seam for profile-owned context. Returned messages
  // are persisted before the next run, including after session resume.
  refreshContext?: (
    messages: AgentMessage[],
    context: { sessionId: string },
  ) => Promise<AgentMessage[]> | AgentMessage[];
  // Compaction (M7). Auto-compaction runs when the context crosses the
  // threshold; the profile supplies what its domain must not lose.
  carryoverExtractor?: (messages: AgentMessage[]) => unknown;
  autoCompact?: boolean;
  compactThreshold?: number;
  // Transient images expire after three subsequent model responses by default.
  imageRetentionTurns?: number;
  // Estimated image allowance; defaults to 10% of the model window.
  imageBudgetTokens?: number;
  // Snapshot/restore backing for /undo and /redo (profiles supply it).
  checkpointProvider?: CheckpointProvider;
  // Why there is no checkpointProvider here, reported by undo and redo.
  checkpointUnavailable?: string;
  // Why the checkpointProvider records only part of what can change here.
  checkpointNotice?: string;
  // Session-owned resources supplied by a profile (background processes,
  // browser sessions, etc.). The Agent owns their event and cleanup lifecycle.
  runtime?: ProfileRuntime;
  // Extensions registered on this host observe events and may block/modify
  // tool calls, results and the pre-LLM context.
  extensions?: ExtensionHost;
  // Every run sees only these tools, extension tools included.
  toolNames?: string[];
  // False skips context extensions add (catalogs, `$skill` bodies); input hooks may
  // still rewrite or consume the prompt.
  extensionContext?: boolean;
  // Names the /cost context group for a profile's own custom message types.
  contextLabel?: (customType: string) => string | undefined;
}

export interface RunResult {
  text: string;
  messages: AgentMessage[];
  usage: Usage;
  reason: HaltReason;
  sessionId: string;
  // The provider's explanation when reason is "error".
  error?: string;
}

export interface CheckpointActionData {
  kind: "checkpoint";
  action: "undo" | "redo";
  files: CheckpointDiffFile[];
  turnCount?: number;
  messageCount: number;
  prompt?: string;
}

export interface CheckpointActionResult {
  ok: boolean;
  message: string;
  data?: CheckpointActionData;
}

export interface ForkPoint {
  id: string;
  prompt: string;
}

export interface ForkResult {
  ok: boolean;
  message: string;
  sessionId?: string;
  sourceSessionId?: string;
  // The prompt the fork stopped before, for the surface to offer again.
  prompt?: string;
}

export interface UndoPoint {
  steps: number;
  prompt: string;
  messageCount: number;
}

export interface ManualCompactionResult {
  status: "completed" | "queued" | "failed" | "cancelled" | "noop";
  message: string;
  tokensBefore?: number;
  tokensAfter?: number;
  tokensFreed?: number;
  toolResultsCleared?: number;
  summaryEntryId?: string;
}

export interface AgentRunOptions<T = unknown> {
  output?: z.ZodType<T>;
  model?: string | ModelInfo;
  allowedTools?: string[];
  // Delivered to the model just before the prompt, without becoming the user's words.
  context?: CustomMessage[];
}

export interface ChildAgentOptions {
  initialMessages?: AgentMessage[];
  model?: ModelInfo;
  thinkingLevel?: ThinkingLevel;
  systemPrompt: string;
  promptAgent?: Exclude<PromptAgent, "main">;
  tools: AnyTool[];
  permissions?: PermissionRule[];
  budget?: Budget;
  // History-only children must not run profile context loaders or inherit
  // instructions that direct them to external resources.
  inheritContext?: boolean;
  // Replaces the inherited context refresh (a profile's per-child context).
  refreshContext?: AgentOptions["refreshContext"];
  // Names the child in the permission requests it raises through the parent; read
  // per request, since a child moved to the background gains a name mid-run.
  permissionLabel?: string | (() => string | undefined);
}

export interface BackgroundWork {
  label: string;
  // Settles once the work's result has been delivered or recorded.
  done: Promise<unknown>;
  stop: (reason: "user" | "session") => void;
}

// Completed workers can take another message but cannot be stopped.
export interface ChildControl {
  send: (text: string) => boolean;
  stop?: () => void;
}

// More unchanged lines than a file has: its diff then holds all of them.
const WHOLE_FILE_CONTEXT = 1_000_000_000;

function userInput(input: string | UserContent[]): UserMessage {
  return typeof input === "string"
    ? userMessage(input)
    : { role: "user", content: input, timestamp: Date.now() };
}

// Newest first, so the message a surface shows as newest is the one matched.
function queuedUserIndex(queue: readonly AgentMessage[], text: string): number {
  for (let index = queue.length - 1; index >= 0; index--) {
    const message = queue[index];
    if (message?.role !== "user") continue;
    const queuedText = message.content
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("");
    if (queuedText === text) return index;
  }
  return -1;
}

function resolveModel(model: AgentOptions["model"], extensions?: ExtensionHost): ModelInfo {
  if (model && typeof model !== "string") return model;
  const ref = model ?? defaultModelRef();
  const found = extensions?.findModel(ref) ?? findModel(ref);
  if (!found) throw new Error(`Unknown model: ${ref}. Pass a ModelInfo to use a custom model.`);
  return found;
}

function replacesPrompt(options: AgentOptions): boolean {
  return typeof options.systemPrompt === "string" || Array.isArray(options.systemPrompt);
}

// The prompt before tool rules and a builder apply: a fixed replacement, else the
// model's default.
function profilePrompt(options: AgentOptions, model: ModelInfo): PromptSection[] {
  const custom = options.systemPrompt;
  if (typeof custom === "string") return [{ text: custom }];
  if (Array.isArray(custom)) return [...custom];
  return (
    options.promptFor?.(`${model.provider}/${model.id}`, model) ?? [{ text: DEFAULT_SYSTEM_PROMPT }]
  );
}

function toolGuidelines(tools: readonly AnyTool[]): string | undefined {
  const rules = new Set<string>();
  for (const tool of tools)
    for (const rule of tool.promptGuidelines ?? []) if (rule.trim()) rules.add(rule.trim());
  if (rules.size === 0) return undefined;
  return `Tool guidelines:\n${[...rules].map((rule) => `- ${rule}`).join("\n")}`;
}

// A replacement is the caller's whole prompt; otherwise the offered tools' rules follow
// the default, so a tool that is not offered brings none.
function basePrompt(options: AgentOptions, model: ModelInfo, guidelines: string | undefined) {
  const sections = profilePrompt(options, model);
  if (guidelines && !replacesPrompt(options)) sections.push({ text: guidelines });
  return sections;
}

function buildSystemPrompt(
  options: AgentOptions,
  model: ModelInfo,
  guidelines: string | undefined,
): PromptSection[] {
  const base = basePrompt(options, model, guidelines);
  if (typeof options.systemPrompt !== "function") return base;
  const modelRef = `${model.provider}/${model.id}`;
  const built = options.systemPrompt(base, { modelRef, agent: options.promptAgent ?? "main" });
  if (!Array.isArray(built)) throw new Error("systemPrompt function must return PromptSection[]");
  return built;
}

function lastText(messages: AgentMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.role !== "assistant") continue;
    const text = message.content
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("");
    if (text.trim().length > 0) return text;
  }
  return "";
}

function lastError(messages: AgentMessage[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.role === "assistant" && message.stopReason === "error") {
      return message.errorMessage ?? "the provider returned an error";
    }
  }
  return undefined;
}

function promptText(message: AgentMessage): string {
  return message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
}

function hasImage(message: AgentMessage): boolean {
  return (
    message.role !== "assistant" &&
    typeof message.content !== "string" &&
    message.content.some((block) => block.type === "image")
  );
}

function createSessionId(): string {
  return `s${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
}

// What one run's hooks share: the request it sends and what it has learned so far.
interface RunState {
  model: ModelInfo;
  provider: Provider;
  tools: AnyTool[];
  // Estimated tokens of the system prompt and tool definitions.
  requestOverhead: number;
  streamOpts: StreamOpts;
  emit: (event: AgentEvent) => void;
  // A model chosen for this run alone: its usage says nothing about later runs.
  ownModel: boolean;
  contextUsage: { usage: Usage; estimatedTokensAtUsage: number } | undefined;
  budgetHalt: HaltReason | undefined;
}

// A resolver may wait on a lock or the network without end; aborting the run must still end it.
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new DOMException("Aborted", "AbortError"));
    if (signal.aborted) abort();
    signal.addEventListener("abort", abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

export class Agent {
  private readonly options: AgentOptions;
  private readonly systemPrompts = new Map<string, PromptSection[]>();
  private model: ModelInfo;
  private provider: Provider;
  private readonly store: SessionStore;
  // Ids a caller chose for a session started here, until the store is known not
  // to hold another conversation under them.
  private readonly unverifiedIds = new Set<string>();
  private tree: SessionTree;
  private _sessionId: string;
  private controller = new AbortController();
  private steering: AgentMessage[] = [];
  private readonly inputWaiters = new Set<() => void>();
  private followUps: AgentMessage[] = [];
  // Background news for the model. During a run it joins the context before the
  // next model call; after a user abort it waits for the user's next message.
  private notices: AgentMessage[] = [];
  private noticesHeld = false;
  private heldPublished = 0;
  private totals: Usage = zeroUsage();
  // Same spend as `totals`, split by source and model; every change to one changes both.
  private ledger = new UsageLedger();
  private compactRequested = false;
  private compactRequestedFocus: string | undefined;
  private queuedManualCompactionFocus: string | undefined;
  private manualCompactionQueued = false;
  private compacting = false;
  private compactorOverride: { model: ModelInfo; provider: Provider } | undefined;
  private lastContextPercent = 0;
  private lastContextTokens = 0;
  private lastContextUsage: { usage: Usage; estimatedTokensAtUsage: number } | undefined;
  private readonly checkpoints = new CheckpointHistory();
  private recoveryAttempted = false;
  // Models whose provider rejected a request with images although the catalog
  // says they read them. A refusal counts once a retry without images succeeds.
  private readonly imageRefusals = new Set<string>();
  private imageProbe: string | undefined;
  // Transient-error retries of the current turn; reset once a turn completes.
  private turnRetries = 0;
  private reactiveRecoveryPending = false;
  private pendingCheckpoint: { beforeEntryId: string | null; beforeRef: string } | undefined;
  // Profile-runtime tasks still running; they may change state outside any tool call.
  private readonly runningTasks = new Set<string>();
  private readonly backgroundCalls = new Map<string, AbortController>();
  private readonly childControls = new Map<string, ChildControl>();
  private currentThinking: ThinkingLevel;
  // What the caller selected, before reconciling it with the model's levels.
  private requestedThinking: ThinkingLevel | undefined;
  private readonly thinkingNotices = new Set<string>();
  private running = false;
  private stopping = false;
  private activeEmit: ((event: AgentEvent) => void) | undefined;
  private activeExecution: Promise<unknown> | undefined;
  private autonomousScheduled = false;
  private readonly subscribers = new Set<EventSink>();
  private readonly subscriberQueues = new Map<EventSink, Promise<void>>();
  private readonly idleWaiters = new Set<() => void>();
  private shutdownPromise: Promise<void> | undefined;
  private sessionStarted = false;
  private permissionRules: PermissionRule[];
  private parentAgent: Agent | undefined;
  // A child created without its own rules follows the parent's current rules,
  // so a live permission-mode change also governs work already delegated.
  private inheritsPermissions = false;
  private readonly children = new Set<Agent>();
  private readonly background = new Map<BackgroundWork, Promise<void>>();

  constructor(options: AgentOptions = {}) {
    this.options = options;
    this.permissionRules = [...(options.permissions ?? DEFAULT_PERMISSIONS)];
    this.model = resolveModel(options.model, options.extensions);
    this.requestedThinking = options.thinkingLevel;
    this.currentThinking = thinkingLevelForModel(this.model, options.thinkingLevel);
    this.provider = this.providerFor(this.model);
    this.store = options.session ?? new MemorySessionStore();
    this._sessionId = options.sessionId ?? createSessionId();
    if (options.sessionId) this.unverifiedIds.add(options.sessionId);
    this.tree = new SessionTree({
      type: "session",
      version: SESSION_VERSION,
      id: this._sessionId,
      createdAt: new Date().toISOString(),
      profile: options.sessionProfile ?? "default",
      environment: { ...(options.sessionEnvironment ?? {}) },
    });
    options.runtime?.attach({
      emit: (event) => this.emitTaskEvent(event),
      followUp: (message) => this.followUp(message),
      notify: (message) => this.notify(message),
      record: (message) =>
        this.trackBackground({
          label: "record",
          done: this.recordMessage(message),
          stop: () => {},
        }),
    });
  }

  get sessionId(): string {
    return this._sessionId;
  }

  get checkpointUnavailable(): string | undefined {
    return this.options.checkpointProvider ? undefined : this.options.checkpointUnavailable;
  }

  get checkpointNotice(): string | undefined {
    return this.options.checkpointProvider ? this.options.checkpointNotice : undefined;
  }

  get usage(): Usage {
    return this.totals;
  }

  get session(): SessionTree {
    return this.tree;
  }

  get sessionStore(): SessionStore {
    return this.store;
  }

  // A session started here under a caller's id must not replace one the store
  // already holds under that id: the stored conversation would be lost.
  private async persist(sessionId: string, tree: SessionTree): Promise<void> {
    if (this.unverifiedIds.has(sessionId)) {
      const stored = await this.store.load(sessionId);
      if (stored?.all().some((entry) => entry.type !== "session" && !tree.get(entry.id))) {
        throw new Error(
          `Session ${sessionId} already exists in this store. To continue it, load it with store.load(id) and pass it to agent.resume(tree); to start a new session, use another id.`,
        );
      }
      this.unverifiedIds.delete(sessionId);
    }
    await this.store.save(sessionId, tree);
  }

  get modelRef(): string {
    return `${this.model.provider}/${this.model.id}`;
  }

  // The system prompt sent with this model and these tools, after any custom prompt applies.
  systemPromptFor(
    model: ModelInfo = this.model,
    tools: readonly AnyTool[] = this.tools,
  ): PromptSection[] {
    const guidelines = toolGuidelines(tools);
    const key = `${model.provider}/${model.id}\n${guidelines ?? ""}`;
    let sections = this.systemPrompts.get(key);
    if (!sections) {
      sections = buildSystemPrompt(this.options, model, guidelines);
      this.systemPrompts.set(key, sections);
    }
    return sections.map((section) => ({ ...section }));
  }

  get modelInfo(): ModelInfo {
    return this.model;
  }

  // Whether the current model is sent images, after any refusal it has shown.
  get acceptsImages(): boolean {
    return this.withoutRefusedImages(this.model).modalities.includes("image");
  }

  get contextWindow(): number {
    return this.model.contextWindow;
  }

  get thinking(): ThinkingLevel {
    return this.currentThinking;
  }

  get thinkingLevels(): ThinkingLevel[] {
    return supportedThinkingLevels(this.model);
  }

  get isRunning(): boolean {
    return this.running;
  }

  get isCompacting(): boolean {
    return this.compacting;
  }

  get isStopping(): boolean {
    return this.stopping;
  }

  get permissions(): PermissionRule[] {
    return [...this.effectivePermissionRules()];
  }

  get waitingOnUser(): { reason: string; done: Promise<void> } | undefined {
    return this.stopping ? undefined : this.options.runtime?.waitingOnUser?.();
  }

  get backgroundWork(): string[] {
    return [...this.background.keys()].map((work) => work.label);
  }

  get tools(): AnyTool[] {
    const tools = [
      ...(this.options.tools ?? []),
      ...(this.options.extensions ? [...this.options.extensions.tools.values()] : []),
    ];
    const names = this.options.toolNames;
    return names ? tools.filter((tool) => names.includes(tool.name)) : tools;
  }

  availableModel(ref: string): ModelInfo | undefined {
    return this.options.extensions?.findModel(ref) ?? findModel(ref);
  }

  createChild(options: ChildAgentOptions): Agent {
    const model = options.model ?? this.model;
    const parentBudget = this.options.budget;
    const childBudget: Budget = { ...options.budget };
    if (parentBudget?.maxCostUsd !== undefined) {
      childBudget.maxCostUsd = Math.min(
        childBudget.maxCostUsd ?? Number.POSITIVE_INFINITY,
        Math.max(0, parentBudget.maxCostUsd - (this.totals.costUsd ?? 0)),
      );
    }
    if (parentBudget?.maxTokens !== undefined) {
      childBudget.maxTokens = Math.min(
        childBudget.maxTokens ?? Number.POSITIVE_INFINITY,
        Math.max(0, parentBudget.maxTokens - totalTokens(this.totals)),
      );
    }
    const hasChildBudget = Object.values(childBudget).some((value) => value !== undefined);
    const parentOptions = this.options;
    const child = new Agent({
      model,
      provider: this.providerFor(model),
      // The parent's default without its tool rules: the child's own tools bring theirs.
      // Under a parent replacement the child's prompt is a replacement too.
      ...(options.inheritContext !== false && replacesPrompt(parentOptions)
        ? { systemPrompt: [...profilePrompt(parentOptions, model), { text: options.systemPrompt }] }
        : {
            promptFor: (_modelRef: string, childModel: ModelInfo) => [
              ...(options.inheritContext === false ? [] : profilePrompt(parentOptions, childModel)),
              { text: options.systemPrompt },
            ],
          }),
      ...(typeof parentOptions.systemPrompt === "function"
        ? { systemPrompt: parentOptions.systemPrompt }
        : {}),
      promptAgent: options.promptAgent ?? "task",
      tools: options.tools,
      ...(this.options.imageRetentionTurns !== undefined
        ? { imageRetentionTurns: this.options.imageRetentionTurns }
        : {}),
      ...(this.options.imageBudgetTokens !== undefined
        ? { imageBudgetTokens: this.options.imageBudgetTokens }
        : {}),
      permissions: options.permissions ?? this.permissions,
      onPermission: (request) => {
        const label =
          typeof options.permissionLabel === "function"
            ? options.permissionLabel()
            : options.permissionLabel;
        return this.resolveChildPermission(
          label ? { ...request, description: `${label} · ${request.description}` } : request,
        );
      },
      ...(hasChildBudget ? { budget: childBudget } : {}),
      session: new MemorySessionStore(),
      ...(options.initialMessages ? { initialMessages: options.initialMessages } : {}),
      ...(this.options.sessionProfile ? { sessionProfile: this.options.sessionProfile } : {}),
      ...(this.options.sessionEnvironment
        ? { sessionEnvironment: this.options.sessionEnvironment }
        : {}),
      thinkingLevel: options.thinkingLevel ?? this.currentThinking,
      ...(this.options.apiKey ? { apiKey: this.options.apiKey } : {}),
      ...this.patience(),
      ...(this.options.getCredentials ? { getCredentials: this.options.getCredentials } : {}),
      ...(options.refreshContext
        ? { refreshContext: options.refreshContext }
        : options.inheritContext !== false && this.options.refreshContext
          ? { refreshContext: this.options.refreshContext }
          : {}),
    });
    child.parentAgent = this;
    child.inheritsPermissions = options.permissions === undefined;
    this.children.add(child);
    return child;
  }

  setPermissions(rules: PermissionRule[]): void {
    this.permissionRules = [...rules];
    this.inheritsPermissions = false;
  }

  addPermissionRule(rule: PermissionRule): void {
    if (this.inheritsPermissions) this.setPermissions(this.effectivePermissionRules());
    this.permissionRules.push(rule);
  }

  // Provider usage incurred on this Agent's behalf outside its own model turns
  // and tool results, such as a background child that finished between runs.
  chargeUsage(usage: Usage, lines?: UsageLine[]): void {
    this.totals = addUsage(this.totals, usage);
    for (const line of lines ?? [{ source: "other", model: this.modelRef, usage, turns: 0 }])
      this.ledger.add(line);
    this.claimChildUsage(usage);
    this.publishEvent({
      type: "usage_updated",
      sessionTotals: this.totals,
      contextTokens: this.lastContextTokens,
      contextPercent: this.lastContextPercent,
    });
  }

  // Session-owned work that outlives the tool call that started it. Changing
  // or stopping the session stops it; shutdown waits for it to finish.
  trackBackground(work: BackgroundWork): void {
    if (this.stopping) {
      work.stop("session");
      return;
    }
    const done = work.done.then(
      () => undefined,
      () => undefined,
    );
    this.background.set(work, done);
    void done.finally(() => {
      this.background.delete(work);
      this.resolveIdleIfDone();
    });
  }

  // A user's request to stop one piece of work: tracked background work by label,
  // a running child by any id it registered, or a runtime task by id.
  stopBackgroundWork(label: string): boolean {
    for (const work of this.background.keys()) {
      if (work.label !== label) continue;
      work.stop("user");
      return true;
    }
    const child = this.childControls.get(label);
    if (child?.stop) {
      child.stop();
      return true;
    }
    if (!this.runningTasks.has(label)) return false;
    return this.options.runtime?.stopTask?.(label) ?? false;
  }

  // Makes a child reachable by each of `ids` until the returned function runs.
  registerChildControl(ids: readonly string[], control: ChildControl): () => void {
    for (const id of ids) this.childControls.set(id, control);
    return () => {
      for (const id of ids) {
        if (this.childControls.get(id) === control) this.childControls.delete(id);
      }
    };
  }

  // A message to a running child, or a new turn for a completed worker.
  messageChild(id: string, text: string): boolean {
    return !this.stopping && !!text.trim() && (this.childControls.get(id)?.send(text) ?? false);
  }

  // Idle with no background work left: what a one-shot caller waits for before
  // exiting so that background results are delivered rather than abandoned.
  async waitForSettled(): Promise<void> {
    for (;;) {
      await this.waitForIdle();
      if (this.background.size === 0) return;
      await Promise.race(this.background.values());
    }
  }

  // Appends a custom message at the session head once no run owns the
  // transcript, for results that arrive after the session stopped taking turns.
  async recordMessage(message: CustomMessage): Promise<void> {
    while (this.activeExecution) await this.activeExecution.catch(() => {});
    this.tree.appendMessage(message);
    await this.persist(this._sessionId, this.tree);
  }

  // Spend made for this session by an agent that keeps no transcript of its own
  // here (a side conversation). Counted at once; saved, outside the model's context,
  // once no run is writing the session. A session switched away from gets the
  // record in its stored copy.
  async recordExternalUsage(data: ExternalUsageData): Promise<void> {
    const sessionId = this._sessionId;
    this.chargeUsage(data.usage, [data]);
    while (this.activeExecution) await this.activeExecution.catch(() => {});
    const entry = { type: "custom" as const, customType: EXTERNAL_USAGE_TYPE, data };
    if (this._sessionId === sessionId) {
      this.tree.append(entry);
      // A session with no conversation yet is saved with its first run, not as an empty file.
      if (this.tree.messagesAt().length > 0) await this.persist(sessionId, this.tree);
      return;
    }
    const tree = await this.store.load(sessionId);
    if (!tree) return;
    tree.append(entry);
    await this.persist(sessionId, tree);
  }

  costReport(): CostReport {
    const threshold = this.options.compactThreshold ?? AUTO_COMPACT_THRESHOLD;
    return {
      kind: "cost",
      totals: this.totals,
      lines: this.ledger.list(),
      context: contextBreakdown({
        systemPrompt: this.systemPromptFor(this.model),
        tools: this.tools.map(({ name, description, inputSchema }) => ({
          name,
          description,
          inputSchema,
        })),
        messages: this.tree.messagesAt(),
        compactions: this.tree.activePath().filter((entry) => entry.type === "compaction").length,
        tokens: this.lastContextTokens,
        window: this.model.contextWindow,
        reported: this.lastContextUsage !== undefined,
        autoCompactAt: threshold,
        ...(this.options.contextLabel ? { label: this.options.contextLabel } : {}),
      }),
    };
  }

  // Switching model also switches provider — they travel together.
  setModel(ref: string | ModelInfo): void {
    const previous = { model: this.model, provider: this.provider };
    const next = resolveModel(ref, this.options.extensions);
    const visible = this.tree.messagesAt();
    if (
      visible.length > 0 &&
      estimateTokens(visible) >=
        next.contextWindow * (this.options.compactThreshold ?? AUTO_COMPACT_THRESHOLD)
    ) {
      this.compactRequested = true;
      this.compactorOverride = previous;
    }
    this.model = next;
    this.provider = this.providerFor(next);
    const nextThinking = thinkingLevelForModel(next, this.currentThinking);
    const thinkingChanged = nextThinking !== this.currentThinking;
    this.currentThinking = nextThinking;
    // Usage reported by the previous model cannot be reconciled against the new
    // window, so accounting falls back to an estimate rather than to zero.
    this.lastContextUsage = undefined;
    this.refreshContextAccounting();
    this.tree.append({
      type: "settings-change",
      model: this.modelRef,
      ...(thinkingChanged ? { thinkingLevel: nextThinking } : {}),
    });
    this.options.extensions?.emitLifecycle({ type: "model_select", model: this.modelRef });
  }

  // Adopts newer catalog metadata for the current model (context window, output
  // limit, thinking levels) once discovery replaces what the session started
  // from. It is the same model, so nothing is recorded in the session.
  refreshModelInfo(): boolean {
    if (this.model === this.options.model) return false;
    const found = this.options.extensions?.findModel(this.modelRef) ?? findModel(this.modelRef);
    if (!found || JSON.stringify(found) === JSON.stringify(this.model)) return false;
    this.model = found;
    this.provider = this.providerFor(found);
    // The level asked for may have fallen back only because the older metadata lacked it.
    const nextThinking = thinkingLevelForModel(
      found,
      this.requestedThinking ?? this.currentThinking,
    );
    if (nextThinking !== this.currentThinking) {
      this.currentThinking = nextThinking;
      this.tree.append({ type: "settings-change", thinkingLevel: nextThinking });
    }
    this.refreshContextAccounting();
    return true;
  }

  setThinking(level: ThinkingLevel): void {
    this.requestedThinking = level;
    const next = thinkingLevelForModel(this.model, level);
    if (next === this.currentThinking) return;
    this.currentThinking = next;
    this.tree.append({ type: "settings-change", thinkingLevel: next });
  }

  // Adopts a previously stored session so the next run continues it rather
  // than starting a fresh transcript.
  resume(tree: SessionTree): void {
    if (this.running) throw new Error("Cannot resume a session while a run is active.");
    this.stopBackground();
    let candidate: SessionTree;
    try {
      candidate = SessionTree.fromJsonl(tree.toJsonl());
    } catch (error) {
      throw new Error("Cannot resume an invalid or unsupported session.", { cause: error });
    }
    const header = candidate.header;
    if (!header || header.version !== SESSION_VERSION) {
      throw new Error("Cannot resume an invalid or unsupported session.");
    }
    this.tree = candidate;
    this._sessionId = header.id;
    this.unverifiedIds.delete(header.id);
    // Rebuild cumulative usage from the whole tree rather than starting over
    // at zero — every assistant turn and past compaction call, on any branch
    // (including abandoned forks), was real spend whether or not the current
    // process saw it happen. Entries are stored once and shared by reference
    // across branches, so summing all() can't double-count a shared ancestor.
    let restoredTotals = zeroUsage();
    this.ledger.clear();
    const callModels = new Map<string, string>();
    const restore = (usage: Usage, lines: UsageLine[]) => {
      restoredTotals = addUsage(restoredTotals, usage);
      for (const line of lines) this.ledger.add(line);
    };
    // A fork's copied prefix was paid for by the session it came from.
    const inheritedThrough = header.forkedFrom?.entryId;
    let inherited = typeof inheritedThrough === "string" && candidate.has(inheritedThrough);
    for (const entry of candidate.all()) {
      if (inherited) {
        if (entry.type !== "session" && entry.id === inheritedThrough) inherited = false;
        continue;
      }
      if (entry.type === "message" && entry.message.role === "assistant") {
        const message = entry.message;
        for (const block of message.content)
          if (block.type === "toolCall") callModels.set(block.id, message.model);
        restore(message.usage, [
          {
            source: "main",
            model: message.model,
            usage: message.usage,
            turns: message.stopReason === "error" ? 0 : 1,
          },
        ]);
      } else if (
        entry.type === "message" &&
        entry.message.role === "toolResult" &&
        entry.message.usage
      ) {
        const message = entry.message;
        const usage = entry.message.usage;
        const model = callModels.get(message.toolCallId) ?? this.modelRef;
        restore(usage, attachedUsageLines(usage, message.details, model));
      } else if (
        entry.type === "message" &&
        entry.message.role === "custom" &&
        entry.message.usage
      ) {
        const message = entry.message;
        const usage = entry.message.usage;
        const lines = attachedUsageLines(usage, message.details, this.modelRef);
        restore(
          usage,
          lines.map((line) => (line.source === "tools" ? { ...line, source: "other" } : line)),
        );
      } else if (entry.type === "compaction" && entry.usage) {
        const model = entry.compactorModel ?? entry.model ?? this.modelRef;
        restore(entry.usage, [{ source: "compaction", model, usage: entry.usage, turns: 0 }]);
      } else if (entry.type === "compaction-attempt") {
        restore(entry.usage, [
          { source: "compaction", model: entry.compactorModel, usage: entry.usage, turns: 0 },
        ]);
      } else if (
        entry.type === "custom" &&
        entry.customType === EXTERNAL_USAGE_TYPE &&
        isExternalUsageData(entry.data)
      ) {
        restore(entry.data.usage, [entry.data]);
      }
    }
    this.totals = restoredTotals;
    this.lastContextUsage = undefined;
    this.compactRequested = false;
    this.compactRequestedFocus = undefined;
    this.queuedManualCompactionFocus = undefined;
    this.manualCompactionQueued = false;
    this.compacting = false;
    this.compactorOverride = undefined;
    this.recoveryAttempted = false;
    this.turnRetries = 0;
    this.reactiveRecoveryPending = false;
    this.childControls.clear();
    this.steering = [];
    this.followUps = [];
    this.notices = [];
    this.noticesHeld = false;
    this.publishHeld();
    this.pendingCheckpoint = undefined;
    this.sessionStarted = false;
    this.controller = new AbortController();
    this.model = resolveModel(this.options.model, this.options.extensions);
    this.provider = this.providerFor(this.model);
    this.currentThinking = thinkingLevelForModel(this.model, this.options.thinkingLevel);
    for (const entry of candidate.activePath()) {
      if (entry.type !== "settings-change") continue;
      if (entry.model) {
        try {
          this.model = resolveModel(entry.model, this.options.extensions);
          this.provider = this.providerFor(this.model);
        } catch {
          // A removed catalog model must not make an otherwise valid session
          // impossible to resume; retain the last valid setting.
        }
      }
      if (typeof entry.thinkingLevel === "string" && entry.thinkingLevel.length > 0) {
        this.currentThinking = entry.thinkingLevel;
      }
    }
    this.requestedThinking = this.currentThinking;
    this.currentThinking = thinkingLevelForModel(this.model, this.currentThinking);
    this.rebuildCheckpointHistory();
    this.refreshContextAccounting();
  }

  // Starts an independent conversation while keeping this Agent's configured
  // tools, permissions, model, thinking level, runtime, and subscribers.
  newSession(requestedId?: string): void {
    if (this.running) throw new Error("Cannot start a new session while a run is active.");
    this.stopBackground();
    const sessionId = requestedId ?? createSessionId();
    if (requestedId) this.unverifiedIds.add(requestedId);
    this._sessionId = sessionId;
    this.tree = new SessionTree({
      type: "session",
      version: SESSION_VERSION,
      id: sessionId,
      createdAt: new Date().toISOString(),
      profile: this.options.sessionProfile ?? "default",
      environment: { ...(this.options.sessionEnvironment ?? {}) },
    });
    this.tree.append({
      type: "settings-change",
      model: this.modelRef,
      thinkingLevel: this.currentThinking,
    });
    this.totals = zeroUsage();
    this.ledger.clear();
    this.lastContextUsage = undefined;
    this.compactRequested = false;
    this.compactRequestedFocus = undefined;
    this.queuedManualCompactionFocus = undefined;
    this.manualCompactionQueued = false;
    this.compacting = false;
    this.compactorOverride = undefined;
    this.recoveryAttempted = false;
    this.turnRetries = 0;
    this.reactiveRecoveryPending = false;
    this.childControls.clear();
    this.steering = [];
    this.followUps = [];
    this.notices = [];
    this.noticesHeld = false;
    this.publishHeld();
    this.pendingCheckpoint = undefined;
    this.checkpoints.restore([]);
    this.sessionStarted = false;
    this.controller = new AbortController();
    this.refreshContextAccounting();
  }

  // Only passive waits opt in. Never interrupt the other tools in a batch.
  onPendingInput(wake: () => void): () => void {
    this.inputWaiters.add(wake);
    this.wakeInputWaiters();
    return () => this.inputWaiters.delete(wake);
  }

  private wakeInputWaiters(): void {
    if (!this.inputWaiters.size) return;
    if (!this.steering.length) {
      const index = this.followUps.findIndex((message) => message.role === "user");
      if (index === -1) return;
      this.steering.push(...this.followUps.splice(index, 1));
    }
    for (const wake of this.inputWaiters) wake();
  }

  // Steer a run that is already in flight; delivered before the next LLM call.
  send(message: string | UserContent[]): void {
    this.steering.push(userInput(message));
    this.wakeInputWaiters();
  }

  // Wake a run that would otherwise stop (also how background work resumes it).
  // A string is the user's own words; a message lets a caller wake the run with
  // context the user never typed.
  followUp(message: string | UserContent[] | CustomMessage): void {
    if (this.stopping) return;
    const custom = typeof message !== "string" && !Array.isArray(message);
    if (!custom) this.releaseHeld();
    this.followUps.push(custom ? message : userInput(message));
    if (!custom) this.wakeInputWaiters();
    if (!this.running) this.scheduleAutonomousRun();
  }

  // Tells the model something happened outside its run, such as background work
  // finishing. A running agent sees it before its next model call without losing
  // the tool calls it has planned; an idle one wakes. After the user aborts a run,
  // it waits for the user's next message instead of starting a run they stopped.
  notify(message: CustomMessage, ...related: CustomMessage[]): void {
    if (this.stopping) return;
    if (this.running || this.noticesHeld) this.notices.push(message);
    else this.followUp(message);
    this.notices.push(...related);
    this.publishHeld();
  }

  // Tells subscribers how many results wait for the user's next message, when that changes.
  private publishHeld(): void {
    const count = this.noticesHeld && !this.running ? this.notices.length : 0;
    if (count === this.heldPublished) return;
    this.heldPublished = count;
    this.publishEvent({ type: "notices_held", count });
  }

  private releaseHeld(): void {
    this.noticesHeld = false;
    this.publishHeld();
  }

  // Withdraws a queued follow-up or notice by identity before the loop delivers it.
  withdrawFollowUp(message: AgentMessage): boolean {
    for (const queue of [this.followUps, this.notices]) {
      const index = queue.indexOf(message);
      if (index === -1) continue;
      queue.splice(index, 1);
      this.publishHeld();
      this.resolveIdleIfDone();
      return true;
    }
    return false;
  }

  // Removes a specific message while it is still waiting in an agent queue.
  // Surfaces use this to restore pending input to an editor without retracting
  // a message that the loop has already begun delivering.
  removeQueuedMessage(kind: "steer" | "follow-up", text: string): boolean {
    const queue = kind === "steer" ? this.steering : this.followUps;
    const index = queuedUserIndex(queue, text);
    if (index === -1) return false;
    queue.splice(index, 1);
    this.resolveIdleIfDone();
    return true;
  }

  // Moves a queued follow-up into the running turn, as if it had been sent with send().
  // Fails while nothing is running or compacting: the follow-up is then already next.
  sendQueuedNow(text: string): boolean {
    if (!this.running || this.compacting) return false;
    const index = queuedUserIndex(this.followUps, text);
    const message = index === -1 ? undefined : this.followUps[index];
    if (!message) return false;
    this.followUps.splice(index, 1);
    this.steering.push(message);
    this.wakeInputWaiters();
    return true;
  }

  // Profile runtimes forward background-task events here. Active streams see
  // them immediately; persistent subscribers also see them while the Agent is
  // idle, rather than receiving a stale event on some later user turn.
  emitTaskEvent(event: AgentEvent): void {
    if (event.type === "task_started") this.runningTasks.add(event.taskId);
    if (event.type === "task_exited") this.runningTasks.delete(event.taskId);
    this.publishEvent(event);
  }

  subscribe(listener: EventSink): () => void {
    this.subscribers.add(listener);
    return () => {
      this.subscribers.delete(listener);
      this.subscriberQueues.delete(listener);
    };
  }

  resize(cols: number, rows: number): void {
    if (cols > 0 && rows > 0) this.options.runtime?.resize?.(cols, rows);
  }

  waitForIdle(): Promise<void> {
    if (
      !this.running &&
      !this.autonomousScheduled &&
      !this.manualCompactionQueued &&
      this.followUps.length === 0
    ) {
      return Promise.resolve();
    }
    return new Promise((resolve) => this.idleWaiters.add(resolve));
  }

  // Synchronous half of shutdown so signal handlers can stop owned resources
  // before re-raising the signal. shutdown() awaits their actual exits.
  stop(): void {
    if (this.stopping) return;
    this.stopping = true;
    this.followUps = [];
    this.manualCompactionQueued = false;
    this.queuedManualCompactionFocus = undefined;
    this.stopBackground();
    try {
      this.options.runtime?.stop?.();
    } catch {
      // Still abort the active model request even if resource signaling fails.
    }
    this.controller.abort({ by: "host", via: "stop" } satisfies Interruption);
    this.resolveIdleIfDone();
  }

  shutdown(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.stop();
    this.shutdownPromise = (async () => {
      await this.activeExecution?.catch(() => {});
      await Promise.all(this.background.values());
      this.options.extensions?.emitLifecycle({
        type: "session_shutdown",
        sessionId: this._sessionId,
      });
      await Promise.allSettled([
        Promise.resolve().then(() => this.options.runtime?.shutdown?.()),
        Promise.resolve().then(() => this.options.extensions?.shutdown()),
      ]);
      this.resolveIdleIfDone();
    })();
    return this.shutdownPromise;
  }

  // The interruption travels as the signal's reason, so the run records who stopped it.
  abort(interruption: Interruption = { by: "host" }): void {
    if (this.running) this.noticesHeld = true;
    this.controller.abort(interruption);
  }

  // Running calls that can move to the background, by tool-call id.
  get backgroundableCalls(): string[] {
    return [...this.backgroundCalls.keys()];
  }

  // Asks each running backgroundable call (all of them without ids) to hand its work
  // to the background; their calls return at once. Returns the ids asked.
  backgroundToolCalls(ids?: readonly string[]): string[] {
    const asked: string[] = [];
    for (const [id, controller] of this.backgroundCalls) {
      if (ids && !ids.includes(id)) continue;
      if (controller.signal.aborted) continue;
      controller.abort();
      asked.push(id);
    }
    return asked;
  }

  // Requests compaction before the next LLM call. Kept for SDK callers that
  // deliberately want deferred compaction; interactive /compact uses
  // compactNow() so the command has immediate, inspectable semantics.
  requestCompaction(focus?: string): void {
    this.compactRequested = true;
    this.compactRequestedFocus = focus?.trim() || undefined;
  }

  // Runs /compact as a real standalone operation. If a normal turn owns the
  // agent, queue it behind that turn so compaction never races session writes
  // or treats user input as summarizer steering.
  compactNow(focus?: string): Promise<ManualCompactionResult> {
    const normalizedFocus = focus?.trim() || undefined;
    if (this.stopping) {
      return Promise.resolve({
        status: "failed",
        message: "Compaction is unavailable after stop.",
      });
    }
    if (this.running) {
      this.manualCompactionQueued = true;
      this.queuedManualCompactionFocus = normalizedFocus;
      return Promise.resolve({
        status: "queued",
        message: "Compaction queued — it will run after the current turn.",
      });
    }

    this.running = true;
    this.compacting = true;
    this.controller = new AbortController();
    const publish = (event: AgentEvent) => {
      this.publishToSubscribers(event);
      if (event.type === "agent_start" && !this.sessionStarted) {
        this.sessionStarted = true;
        this.options.extensions?.emitLifecycle({
          type: "session_start",
          sessionId: this._sessionId,
        });
      }
      this.options.extensions?.emit(event);
    };
    this.activeEmit = publish;
    const execution = this.executeManualCompaction(normalizedFocus, publish).finally(() => {
      this.running = false;
      this.compacting = false;
      this.activeEmit = undefined;
      this.activeExecution = undefined;
      this.releaseNotices();
      if (this.manualCompactionQueued && !this.stopping) this.scheduleManualCompaction();
      else if (this.followUps.length > 0 && !this.stopping) this.scheduleAutonomousRun();
      this.resolveIdleIfDone();
    });
    this.activeExecution = execution;
    return execution;
  }

  // News that arrived too late for the run that just ended wakes the next one,
  // unless the user stopped that run.
  private releaseNotices(): void {
    if (this.noticesHeld) this.publishHeld();
    if (this.noticesHeld || this.stopping || this.followUps.length > 0) return;
    const next = this.notices.shift();
    if (next) this.followUps.push(next);
  }

  private async executeManualCompaction(
    focus: string | undefined,
    emit: (event: AgentEvent) => void,
  ): Promise<ManualCompactionResult> {
    emit({ type: "agent_start" });
    const original = this.tree.messagesAt();
    const tokensBefore = contextState(
      this.model,
      original,
      this.lastContextUsage?.usage,
      this.lastContextUsage?.estimatedTokensAtUsage,
    ).tokens;
    emit({
      type: "compaction_start",
      layer: 2,
      trigger: "manual",
      contextTokensBefore: tokensBefore,
    });

    const micro = microcompact(original, {
      imageRetentionTurns: this.options.imageRetentionTurns ?? 3,
      imageBudgetTokens:
        this.options.imageBudgetTokens ?? Math.floor(this.model.contextWindow * 0.1),
      targetTokens: Math.floor(
        this.model.contextWindow * (this.options.compactThreshold ?? AUTO_COMPACT_THRESHOLD) * 0.8,
      ),
    });
    let working = original;
    let replacements: { entryId: string; message: AgentMessage }[] = [];
    if (micro.evicted > 0) {
      emit({
        type: "compaction_update",
        layer: 2,
        stage: "clearing-tool-output",
        toolResultsCleared: micro.evicted,
      });
      const mapped = mappedReplacements(this.tree, original, micro.messages);
      if (mapped) {
        replacements = mapped;
        working = micro.messages;
      }
    }

    const compactor = this.compactorOverride ?? { model: this.model, provider: this.provider };
    this.compactorOverride = undefined;
    emit({ type: "compaction_update", layer: 2, stage: "summarizing" });
    let compactionUsage: Usage | undefined;
    let usageRecorded = false;
    try {
      const result = await this.summarize(working, {
        compactor,
        model: this.model,
        contextTokens: this.compactionContextTokens(this.model),
        streamOpts: {
          sessionId: this._sessionId,
          ...(this.options.apiKey ? { apiKey: this.options.apiKey } : {}),
          ...this.patience(),
        },
        focus,
        layer: 2,
        emit,
      });
      compactionUsage = result.usage;
      if (result.summary.length === 0) {
        const tokensAfter = estimateTokens(original);
        emit({
          type: "compaction_end",
          layer: 2,
          trigger: "manual",
          status: "noop",
          tokensFreed: 0,
          contextTokensBefore: tokensBefore,
          contextTokensAfter: tokensAfter,
        });
        emit({ type: "agent_end", messages: original, reason: "done" });
        return {
          status: "noop",
          message: "Context is already compact enough — no changes made.",
          tokensBefore,
          tokensAfter,
          tokensFreed: 0,
        };
      }

      emit({ type: "compaction_update", layer: 2, stage: "installing" });
      const compacted = applyCompaction(result);
      const refreshed =
        (await this.options.refreshContext?.(compacted, {
          sessionId: this._sessionId,
        })) ?? [];
      if (this.options.extensions && this.options.extensionContext !== false) {
        refreshed.push(
          ...(await this.options.extensions.runContextProviders([...compacted, ...refreshed], {
            sessionId: this._sessionId,
          })),
        );
      }
      const tokensAfterSummary = estimateTokens([...compacted, ...refreshed]);
      const candidateTree = this.tree.clone();
      // Cleanup ran on a copy the tree does not hold, so a cleaned message is
      // found through the original at its position.
      const installed = appendCompactionBoundary(candidateTree, result, {
        entryIdOf: (message) => {
          const index = working.indexOf(message);
          return this.tree.entryIdForMessage(index < 0 ? message : (original[index] ?? message));
        },
        earlier: replacements,
        recordCleared: true,
        summaryTimestamp: compacted[0]?.timestamp,
        trigger: "manual",
        contextTokensBefore: tokensBefore,
        contextTokensAfter: tokensAfterSummary,
        model: this.modelRef,
        compactorModel: `${compactor.model.provider}/${compactor.model.id}`,
      });
      const boundary = installed.boundary;
      replacements = installed.replacements;

      for (const message of refreshed) candidateTree.appendMessage(message);
      const visible = candidateTree.messagesAt();
      const tokensAfter = estimateTokens(visible);
      const tokensFreed = Math.max(0, tokensBefore - tokensAfter);
      await this.persist(this._sessionId, candidateTree);
      this.tree = candidateTree;
      this.totals = addUsage(this.totals, result.usage);
      this.ledger.add({
        source: "compaction",
        model: `${compactor.model.provider}/${compactor.model.id}`,
        usage: result.usage,
        turns: 0,
      });
      usageRecorded = true;
      this.lastContextUsage = undefined;
      this.lastContextPercent =
        this.model.contextWindow > 0 ? tokensAfter / this.model.contextWindow : 0;
      this.lastContextTokens = tokensAfter;
      emit({
        type: "usage_updated",
        sessionTotals: this.totals,
        contextTokens: tokensAfter,
        contextPercent: this.lastContextPercent,
      });
      emit({
        type: "compaction_end",
        layer: 2,
        trigger: "manual",
        status: "completed",
        tokensFreed,
        summaryEntryId: boundary.id,
        contextTokensBefore: tokensBefore,
        contextTokensAfter: tokensAfter,
        toolResultsCleared: replacements.length,
        keptTokens: estimateTokens(result.keptMessages),
      });
      emit({ type: "agent_end", messages: visible, reason: "done" });
      return {
        status: "completed",
        message: `Context compacted: ${tokensBefore.toLocaleString()} → ${tokensAfter.toLocaleString()} tokens (${tokensFreed.toLocaleString()} freed).`,
        tokensBefore,
        tokensAfter,
        tokensFreed,
        toolResultsCleared: replacements.length,
        summaryEntryId: boundary.id,
      };
    } catch (error) {
      const failedUsage =
        compactionUsage ?? (error instanceof CompactionError ? error.usage : undefined);
      if (failedUsage && !usageRecorded) {
        this.appendCompactionAttempt("manual", this.model, compactor.model, failedUsage);
        await this.persist(this._sessionId, this.tree).catch(() => {});
        this.totals = addUsage(this.totals, failedUsage);
        this.ledger.add({
          source: "compaction",
          model: `${compactor.model.provider}/${compactor.model.id}`,
          usage: failedUsage,
          turns: 0,
        });
        emit({
          type: "usage_updated",
          sessionTotals: this.totals,
          contextTokens: tokensBefore,
          contextPercent:
            this.model.contextWindow > 0 ? tokensBefore / this.model.contextWindow : 0,
        });
      }
      const cancelled = this.controller.signal.aborted;
      const message = cancelled
        ? "Compaction cancelled — original conversation preserved."
        : `Compaction failed: ${error instanceof Error ? error.message : String(error)} Original conversation preserved.`;
      emit({
        type: "compaction_end",
        layer: 2,
        trigger: "manual",
        status: cancelled ? "cancelled" : "failed",
        tokensFreed: 0,
        contextTokensBefore: tokensBefore,
        contextTokensAfter: tokensBefore,
        errorMessage: message,
      });
      emit({ type: "agent_end", messages: original, reason: cancelled ? "aborted" : "done" });
      return {
        status: cancelled ? "cancelled" : "failed",
        message,
        tokensBefore,
        tokensAfter: tokensBefore,
        tokensFreed: 0,
      };
    }
  }

  get checkpointHistory(): CheckpointHistory {
    return this.checkpoints;
  }

  undoPoints(): UndoPoint[] {
    return this.checkpoints
      .state()
      .done.toReversed()
      .map((step, index) => {
        const details = this.checkpointDetails(step);
        return {
          steps: index + 1,
          prompt: details.prompt ?? "",
          messageCount: details.messageCount,
        };
      });
  }

  // Undo restores the workspace AND rewinds the conversation together — either
  // alone would leave the session lying about its own state.
  async undo(turnCount = 1): Promise<CheckpointActionResult> {
    if (this.running) return { ok: false, message: "Cannot undo while a run is active." };
    const busy = this.backgroundBlocker("undo");
    if (busy) return { ok: false, message: busy };
    const provider = this.options.checkpointProvider;
    if (!provider) {
      return {
        ok: false,
        message: this.options.checkpointUnavailable ?? "This profile does not support undo.",
      };
    }
    if (!Number.isInteger(turnCount) || turnCount < 1) {
      return { ok: false, message: "Undo count must be a positive whole number." };
    }
    const state = this.checkpoints.state();
    if (state.done.length === 0) return { ok: false, message: "Nothing to undo." };
    if (turnCount > state.done.length) {
      return {
        ok: false,
        message: `Only ${state.done.length} prompt${state.done.length === 1 ? "" : "s"} can be undone.`,
      };
    }
    const selected = state.done.slice(-turnCount);
    const step = selected[0] as CheckpointEntry;
    if (!this.tree.has(step.beforeEntryId)) {
      return { ok: false, message: "Could not undo: the conversation checkpoint is missing." };
    }

    // Declared coverage records a resource only in turns that change it, so
    // each one is restored from the earliest selected turn that does.
    const declared = provider.coverage === "declared";
    const filesByPath = new Map<string, CheckpointDiffFile>();
    const sources = new Map<string, CheckpointDiffFile[]>();
    try {
      for (const selectedStep of selected) {
        const source = declared ? selectedStep.beforeRef : step.beforeRef;
        for (const file of await provider.diff(selectedStep.beforeRef, selectedStep.afterRef)) {
          const existing = filesByPath.get(file.path);
          if (existing) {
            existing.added += file.added;
            existing.removed += file.removed;
            existing.hunks.push(...file.hunks);
          } else {
            const merged = { ...file, hunks: [...file.hunks] };
            filesByPath.set(file.path, merged);
            const group = sources.get(source);
            if (group) group.push(merged);
            else sources.set(source, [merged]);
          }
        }
      }
    } catch (error) {
      return {
        ok: false,
        message: `Could not undo: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    const files = [...filesByPath.values()];

    let rollbackRef: string | undefined;
    try {
      rollbackRef = await this.captureCurrent(
        provider,
        (selected.at(-1) as CheckpointEntry).afterRef,
        files,
        turnCount === 1 ? "before undo of last turn" : `before undo of ${turnCount} turns`,
      );
    } catch (error) {
      return {
        ok: false,
        message: `Could not undo: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    if (!rollbackRef)
      return { ok: false, message: "Could not undo: failed to capture current state." };

    try {
      for (const [source, sourceFiles] of sources) {
        await this.restoreCheckpointResources(provider, source, sourceFiles);
      }
    } catch (error) {
      const rollbackError = await this.restoreCheckpointResources(provider, rollbackRef, files)
        .then(() => undefined)
        .catch((cause: unknown) => cause);
      return {
        ok: false,
        message: `Could not undo: ${error instanceof Error ? error.message : String(error)}${
          rollbackError
            ? `; rollback failed: ${
                rollbackError instanceof Error ? rollbackError.message : String(rollbackError)
              }`
            : ""
        }`,
      };
    }

    const current = this.tree;
    const candidate = current.clone();
    candidate.fork(step.beforeEntryId);
    const nextDone = state.done.slice(0, -turnCount);
    const newlyUndone = selected
      .toReversed()
      .map((entry, index) => (index === 0 ? { ...entry, redoRef: rollbackRef } : entry));
    const nextUndone = [...state.undone, ...newlyUndone];
    this.appendCheckpointCursor(candidate, nextDone, nextUndone);

    try {
      await this.persist(this._sessionId, candidate);
    } catch (error) {
      await this.restoreCheckpointResources(provider, rollbackRef, files).catch(() => {});
      await this.persist(this._sessionId, current).catch(() => {});
      return {
        ok: false,
        message: `Could not undo: ${error instanceof Error ? error.message : String(error)}`,
      };
    }

    const details = selected.map((entry) => this.checkpointDetails(entry));
    const prompt = details[0]?.prompt;
    this.checkpoints.restore(nextDone, nextUndone);
    this.tree = candidate;
    this.refreshContextAccounting();
    return {
      ok: true,
      message: turnCount === 1 ? "Undid the last turn." : `Undid the last ${turnCount} turns.`,
      data: {
        kind: "checkpoint",
        action: "undo",
        files,
        turnCount,
        messageCount: details.reduce((total, detail) => total + detail.messageCount, 0),
        ...(prompt !== undefined ? { prompt } : {}),
      },
    };
  }

  async redo(): Promise<CheckpointActionResult> {
    if (this.running) return { ok: false, message: "Cannot redo while a run is active." };
    const busy = this.backgroundBlocker("redo");
    if (busy) return { ok: false, message: busy };
    const provider = this.options.checkpointProvider;
    if (!provider) {
      return {
        ok: false,
        message: this.options.checkpointUnavailable ?? "This profile does not support redo.",
      };
    }
    const step = this.checkpoints.peekRedo();
    if (!step) return { ok: false, message: "Nothing to redo." };
    if (!this.tree.has(step.id)) {
      return { ok: false, message: "Could not redo: the conversation checkpoint is missing." };
    }

    let files: CheckpointDiffFile[];
    try {
      files = await provider.diff(step.beforeRef, step.afterRef);
    } catch (error) {
      return {
        ok: false,
        message: `Could not redo: ${error instanceof Error ? error.message : String(error)}`,
      };
    }

    let rollbackRef: string | undefined;
    try {
      rollbackRef = await this.captureCurrent(
        provider,
        step.afterRef,
        files,
        "before redo of last turn",
      );
    } catch (error) {
      return {
        ok: false,
        message: `Could not redo: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    if (!rollbackRef)
      return { ok: false, message: "Could not redo: failed to capture current state." };

    try {
      await this.restoreCheckpointResources(provider, step.redoRef ?? step.afterRef, files);
    } catch (error) {
      const rollbackError = await this.restoreCheckpointResources(provider, rollbackRef, files)
        .then(() => undefined)
        .catch((cause: unknown) => cause);
      return {
        ok: false,
        message: `Could not redo: ${error instanceof Error ? error.message : String(error)}${
          rollbackError
            ? `; rollback failed: ${
                rollbackError instanceof Error ? rollbackError.message : String(rollbackError)
              }`
            : ""
        }`,
      };
    }

    const current = this.tree;
    const candidate = current.clone();
    candidate.fork(step.id);
    const state = this.checkpoints.state();
    const { redoRef: _redoRef, ...redone } = step;
    const nextDone = [...state.done, redone];
    const nextUndone = state.undone.slice(0, -1);
    this.appendCheckpointCursor(candidate, nextDone, nextUndone);

    try {
      await this.persist(this._sessionId, candidate);
    } catch (error) {
      await this.restoreCheckpointResources(provider, rollbackRef, files).catch(() => {});
      await this.persist(this._sessionId, current).catch(() => {});
      return {
        ok: false,
        message: `Could not redo: ${error instanceof Error ? error.message : String(error)}`,
      };
    }

    const details = this.checkpointDetails(step);
    this.checkpoints.restore(nextDone, nextUndone);
    this.tree = candidate;
    this.refreshContextAccounting();
    return {
      ok: true,
      message: "Redid the turn.",
      data: {
        kind: "checkpoint",
        action: "redo",
        files,
        turnCount: 1,
        messageCount: details.messageCount,
      },
    };
  }

  // Aggregate diff for the session: first checkpoint → now. With declared
  // coverage, each resource from before the first turn that changed it to
  // after the last one.
  async sessionDiff(): Promise<Awaited<ReturnType<CheckpointProvider["diff"]>>> {
    const provider = this.options.checkpointProvider;
    const first = this.checkpoints.first();
    if (!provider || !first) return [];
    if (provider.coverage !== "declared") return provider.diff(first.beforeRef);
    const spans = new Map<string, { from: string; to: string }>();
    for (const step of this.checkpoints.all()) {
      for (const file of await provider.diff(step.beforeRef, step.afterRef)) {
        spans.set(file.path, {
          from: spans.get(file.path)?.from ?? step.beforeRef,
          to: step.afterRef,
        });
      }
    }
    const pairs = new Map<string, { from: string; to: string; paths: Set<string> }>();
    for (const [path, { from, to }] of spans) {
      const key = `${from}\0${to}`;
      const pair = pairs.get(key) ?? { from, to, paths: new Set<string>() };
      pair.paths.add(path);
      pairs.set(key, pair);
    }
    const files: CheckpointDiffFile[] = [];
    for (const { from, to, paths } of pairs.values()) {
      files.push(...(await provider.diff(from, to)).filter((file) => paths.has(file.path)));
    }
    return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  }

  // What changed since the newest prompt: the one running now, or the last that ran.
  async lastTurnDiff(): Promise<CheckpointDiffFile[]> {
    const provider = this.options.checkpointProvider;
    const span = this.lastTurnSpan();
    return provider && span ? provider.diff(span.from, span.to) : [];
  }

  private lastTurnSpan(): { from: string; to?: string } | undefined {
    if (this.pendingCheckpoint) return { from: this.pendingCheckpoint.beforeRef };
    const last = this.checkpoints.last();
    if (!last) return undefined;
    // Declared coverage knows the turn's own changes only up to its end.
    return this.options.checkpointProvider?.coverage === "declared"
      ? { from: last.beforeRef, to: last.afterRef }
      : { from: last.beforeRef };
  }

  // One changed file's diff with every unchanged line kept, so the file reads whole.
  async changedFile(
    path: string,
    since: "session" | "last-turn" = "session",
  ): Promise<CheckpointDiffFile | undefined> {
    const provider = this.options.checkpointProvider;
    const first = this.checkpoints.first();
    if (!provider) return undefined;
    let span = since === "last-turn" ? this.lastTurnSpan() : undefined;
    if (since === "session" && first) {
      span = { from: first.beforeRef };
      if (provider.coverage === "declared") {
        const own: CheckpointEntry[] = [];
        for (const step of this.checkpoints.all()) {
          const files = await provider.diff(step.beforeRef, step.afterRef, { resources: [path] });
          if (files.some((file) => file.path === path)) own.push(step);
        }
        const [begin, end] = [own[0], own.at(-1)];
        if (!begin || !end) return undefined;
        span = { from: begin.beforeRef, to: end.afterRef };
      }
    }
    if (!span) return undefined;
    const files = await provider.diff(span.from, span.to, {
      resources: [path],
      context: WHOLE_FILE_CONTEXT,
    });
    return files.find((file) => file.path === path);
  }

  // Puts one changed file back as it was before this session first changed it, leaving
  // the conversation and other files alone. The conversation gets a note so the model
  // knows its earlier edits to the file are gone. Returns why it could not, if so.
  async revertFile(path: string): Promise<string | undefined> {
    const provider = this.options.checkpointProvider;
    const first = this.checkpoints.first();
    if (!provider || !first) return "Nothing has changed in this session.";
    if (!provider.restoreResources) return "This checkpoint store cannot restore one file.";
    if (this.isRunning) return "Cannot revert a file during a run.";
    if (!(await this.sessionDiff()).some((file) => file.path === path))
      return `${path} has no changes from this session.`;
    let from = provider.coverage === "declared" ? undefined : first.beforeRef;
    if (!from) {
      for (const step of this.checkpoints.all()) {
        const files = await provider.diff(step.beforeRef, step.afterRef);
        if (files.some((file) => file.path === path)) {
          from = step.beforeRef;
          break;
        }
      }
    }
    if (!from) return `${path} has no changes from this session.`;
    await provider.restoreResources(from, [path]);
    await this.recordMessage(
      customMessage(
        "file_reverted",
        `The user reverted ${path} to how it was before this session. Edits made to it earlier in this conversation are no longer on disk.`,
      ),
    );
    return undefined;
  }

  // The user prompts on the active branch, newest first; a fork starts before one.
  forkPoints(): ForkPoint[] {
    const points: ForkPoint[] = [];
    for (const entry of this.tree.activePath()) {
      if (entry.type !== "message" || entry.message.role !== "user") continue;
      points.push({ id: entry.id, prompt: promptText(entry.message) });
    }
    return points.reverse();
  }

  // Writes a new session holding this conversation up to the fork point and
  // leaves this one untouched. Without an entry it copies the whole branch;
  // with one it stops before that prompt and returns the prompt's text.
  async createFork(beforeEntryId?: string): Promise<ForkResult> {
    if (this.running) return { ok: false, message: "Cannot fork while a run is active." };
    const busy = this.backgroundBlocker("fork");
    if (busy) return { ok: false, message: busy };
    const active = this.tree.activePath();
    let path = active;
    let prompt: string | undefined;
    if (beforeEntryId !== undefined) {
      const index = active.findIndex((entry) => entry.id === beforeEntryId);
      const entry = active[index];
      if (!entry || entry.type !== "message" || entry.message.role !== "user") {
        return {
          ok: false,
          message: `Could not fork: ${beforeEntryId} is not a prompt on the current branch.`,
        };
      }
      path = active.slice(0, index);
      prompt = promptText(entry.message);
    } else if (!active.some((entry) => entry.type === "message" && entry.message.role === "user")) {
      return { ok: false, message: "Nothing to fork yet." };
    }

    const header = this.tree.header;
    const copied: TreeEntry[] = [];
    for (const entry of path) {
      // Undo history stays with the original: undoing in the fork must not
      // restore files the original session's turns depend on.
      if (entry.type === "checkpoint") continue;
      if (entry.type === "custom" && entry.customType === "checkpoint-cursor") continue;
      const copy = structuredClone(entry);
      if (copy.type === "message") delete copy.checkpointRef;
      copy.parentId = copied.at(-1)?.id ?? null;
      copied.push(copy);
    }
    const sessionId = createSessionId();
    const fork = new SessionTree({
      type: "session",
      version: SESSION_VERSION,
      id: sessionId,
      createdAt: new Date().toISOString(),
      profile: header?.profile ?? this.options.sessionProfile ?? "default",
      environment: { ...(header?.environment ?? this.options.sessionEnvironment ?? {}) },
      forkedFrom: { sessionId: this._sessionId, entryId: copied.at(-1)?.id ?? null },
    });
    for (const entry of copied) fork.push(entry);
    fork.append({
      type: "settings-change",
      model: this.modelRef,
      thinkingLevel: this.currentThinking,
    });
    try {
      await this.persist(this._sessionId, this.tree);
      await this.persist(sessionId, fork);
    } catch (error) {
      return {
        ok: false,
        message: `Could not fork: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    return {
      ok: true,
      message: `Forked into ${sessionId}.`,
      sessionId,
      sourceSessionId: this._sessionId,
      ...(prompt !== undefined ? { prompt } : {}),
    };
  }

  // createFork, then continues in the new session.
  async fork(beforeEntryId?: string): Promise<ForkResult> {
    const result = await this.createFork(beforeEntryId);
    if (!result.ok || !result.sessionId) return result;
    const tree = await this.store.load(result.sessionId);
    if (!tree) return { ok: false, message: `Could not fork: ${result.sessionId} was not saved.` };
    this.resume(tree);
    return result;
  }

  get contextPercent(): number {
    return this.lastContextPercent;
  }

  get contextTokens(): number {
    return this.lastContextTokens;
  }

  async run<T>(
    prompt: string | UserContent[],
    opts: AgentRunOptions<T> & { output: z.ZodType<T> },
  ): Promise<RunResult & { output: T }>;
  async run(prompt: string | UserContent[], opts?: AgentRunOptions): Promise<RunResult>;
  async run<T>(
    prompt: string | UserContent[],
    opts?: AgentRunOptions<T>,
  ): Promise<RunResult | (RunResult & { output: T })> {
    this.releaseHeld();
    return this.execute(prompt, opts, () => {});
  }

  // Streams events as they happen; the returned iterable also exposes result().
  stream(
    prompt: string | UserContent[],
    opts?: AgentRunOptions,
  ): AsyncIterable<AgentEvent> & { result(): Promise<RunResult> } {
    const queue: AgentEvent[] = [];
    const waiters: ((value: IteratorResult<AgentEvent>) => void)[] = [];
    let done = false;

    const push = (event: AgentEvent) => {
      const waiter = waiters.shift();
      if (waiter) waiter({ value: event, done: false });
      else queue.push(event);
    };

    this.releaseHeld();
    const finished = this.execute(prompt, opts, push).finally(() => {
      done = true;
      while (waiters.length > 0) {
        waiters.shift()?.({ value: undefined as never, done: true });
      }
    });
    // The run may fail while the caller still handles earlier events. result() reports it; until
    // then it must not count as unhandled, which ends the process.
    finished.catch(() => {});

    return {
      async *[Symbol.asyncIterator]() {
        for (;;) {
          if (queue.length > 0) {
            yield queue.shift() as AgentEvent;
            continue;
          }
          if (done) return;
          const next = await new Promise<IteratorResult<AgentEvent>>((resolve) =>
            waiters.push(resolve),
          );
          if (next.done) return;
          yield next.value;
        }
      },
      result: () => finished,
    };
  }

  // Only this capture is cancellable: the after-turn capture must still run for
  // an aborted turn, or its partial changes could not be undone.
  private async beginCheckpoint(beforeEntryId: string | null, signal: AbortSignal): Promise<void> {
    const provider = this.options.checkpointProvider;
    this.pendingCheckpoint = undefined;
    if (!provider) return;
    try {
      // Declared coverage records each resource just before it first changes,
      // on top of the latest checkpoint.
      const ref =
        provider.coverage === "declared"
          ? await provider.snapshotResources?.(undefined, [], "before user turn")
          : await provider.snapshot("before user turn", signal);
      if (ref) {
        this.pendingCheckpoint = {
          beforeEntryId,
          beforeRef: ref,
        };
      }
    } catch {}
  }

  private async finishCheckpoint(changes: TurnChanges): Promise<void> {
    const pending = this.pendingCheckpoint;
    const provider = this.options.checkpointProvider;
    this.pendingCheckpoint = undefined;
    if (!pending || !provider) return;

    await changes.capture;
    const declared = provider.coverage === "declared";
    // Without undeclared changes or background work, the turn changed at most
    // the resources its tools named. Declared coverage cannot record the rest.
    const known =
      declared || (!changes.unknown && this.runningTasks.size === 0 && this.background.size === 0);
    const resources = [...changes.resources].filter(
      (resource) => !changes.uncaptured.has(resource),
    );
    let afterRef: string | undefined;
    if (known && resources.length === 0) afterRef = pending.beforeRef;
    else if (known && provider.snapshotResources) {
      afterRef = await provider
        .snapshotResources(pending.beforeRef, resources, "after user turn")
        .catch(() => undefined);
    }
    if (!declared) afterRef ??= await provider.snapshot("after user turn").catch(() => undefined);
    if (!afterRef) return;
    const entry = this.tree.append({
      type: "checkpoint",
      beforeEntryId: pending.beforeEntryId,
      checkpointRef: pending.beforeRef,
      checkpointAfterRef: afterRef,
      label: "turn",
    });
    const checkpoint = {
      id: entry.id,
      beforeEntryId: pending.beforeEntryId,
      beforeRef: pending.beforeRef,
      afterRef,
      label: "turn",
    };
    this.checkpoints.record(checkpoint);
    const state = this.checkpoints.state();
    this.appendCheckpointCursor(this.tree, state.done, state.undone);
  }

  private appendCheckpointCursor(
    tree: SessionTree,
    done: CheckpointEntry[],
    undone: CheckpointEntry[],
  ): void {
    const encode = (entry: CheckpointEntry) => ({
      id: entry.id,
      ...(entry.redoRef ? { redoRef: entry.redoRef } : {}),
    });
    tree.append({
      type: "custom",
      customType: "checkpoint-cursor",
      data: {
        done: done.map(encode),
        undone: undone.map(encode),
      },
    });
  }

  // The exact current state of `files`, for redo and rollback. Declared
  // coverage records only those; a full snapshot records everything.
  private async captureCurrent(
    provider: CheckpointProvider,
    baseRef: string,
    files: CheckpointDiffFile[],
    label: string,
  ): Promise<string | undefined> {
    if (provider.coverage !== "declared") return provider.snapshot(label);
    return provider.snapshotResources?.(
      baseRef,
      files.map((file) => file.path),
      label,
    );
  }

  private async restoreCheckpointResources(
    provider: CheckpointProvider,
    ref: string,
    files: CheckpointDiffFile[],
  ): Promise<void> {
    if (files.length === 0) return;
    const resources = files.map((file) => file.path);
    if (provider.restoreResources) {
      await provider.restoreResources(ref, resources);
      return;
    }
    await provider.restore(ref);
  }

  private checkpointDetails(step: CheckpointEntry): {
    messageCount: number;
    prompt?: string;
  } {
    const path = this.tree.pathTo(step.id);
    const boundary = step.beforeEntryId
      ? path.findIndex((entry) => entry.id === step.beforeEntryId)
      : -1;
    const entries = path.slice(boundary + 1);
    const firstUser = entries.find(
      (entry) => entry.type === "message" && entry.message.role === "user",
    );
    const prompt =
      firstUser?.type === "message"
        ? firstUser.message.content
            .filter((block) => block.type === "text")
            .map((block) => block.text)
            .join("\n")
        : undefined;
    return {
      messageCount: entries.filter((entry) => entry.type === "message").length,
      ...(prompt !== undefined ? { prompt } : {}),
    };
  }

  private rebuildCheckpointHistory(): void {
    const all = new Map<string, CheckpointEntry>();
    for (const entry of this.tree.all()) {
      if (entry.type !== "checkpoint") continue;
      all.set(entry.id, {
        id: entry.id,
        beforeEntryId: entry.beforeEntryId,
        beforeRef: entry.checkpointRef,
        afterRef: entry.checkpointAfterRef,
        ...(entry.label ? { label: entry.label } : {}),
      });
    }

    const active = this.tree.activePath();
    const cursorIndex = active.findLastIndex(
      (entry) => entry.type === "custom" && entry.customType === "checkpoint-cursor",
    );
    const cursor = cursorIndex === -1 ? undefined : active[cursorIndex];
    if (cursor?.type === "custom") {
      const data = cursor.data as { done?: unknown; undone?: unknown };
      const resolve = (value: unknown): CheckpointEntry[] =>
        Array.isArray(value)
          ? value
              .map((item) => {
                const id =
                  typeof item === "string"
                    ? item
                    : typeof item === "object" &&
                        item !== null &&
                        typeof (item as { id?: unknown }).id === "string"
                      ? (item as { id: string }).id
                      : undefined;
                const entry = id ? all.get(id) : undefined;
                if (!entry) return undefined;
                const redoRef =
                  typeof item === "object" &&
                  item !== null &&
                  typeof (item as { redoRef?: unknown }).redoRef === "string"
                    ? (item as { redoRef: string }).redoRef
                    : undefined;
                return { ...entry, ...(redoRef ? { redoRef } : {}) };
              })
              .filter((entry): entry is CheckpointEntry => entry !== undefined)
          : [];
      const done = resolve(data.done);
      let undone = resolve(data.undone);
      for (const entry of active.slice(cursorIndex + 1)) {
        if (entry.type !== "checkpoint") continue;
        const checkpoint = all.get(entry.id);
        if (checkpoint) done.push(checkpoint);
        undone = [];
      }
      this.checkpoints.restore(done, undone);
      return;
    }

    this.checkpoints.restore(
      active
        .filter((entry) => entry.type === "checkpoint")
        .map((entry) => all.get(entry.id))
        .filter((entry): entry is CheckpointEntry => entry !== undefined),
    );
  }

  private execute<T>(
    prompt: string | UserContent[] | AgentMessage,
    opts: AgentRunOptions<T> | undefined,
    emit: (event: AgentEvent) => void,
  ): Promise<RunResult & { output?: T }> {
    if (this.stopping) {
      return Promise.reject(new Error("Agent has been stopped."));
    }
    if (this.running) {
      return Promise.reject(new Error("Agent already has an active run; use send() to steer it."));
    }
    this.running = true;
    // The loop ends before the after-turn checkpoint and session save, so its
    // agent_end waits until the run is truly over: whoever reacts to it (undo,
    // /diff, a new prompt) must find the agent idle and the turn recorded.
    let heldEnd: AgentEvent | undefined;
    const publish = (event: AgentEvent) => {
      if (event.type === "agent_end" && this.running) {
        heldEnd = event;
        return;
      }
      emit(event);
      this.publishToSubscribers(event);
      if (event.type === "agent_start" && !this.sessionStarted) {
        this.sessionStarted = true;
        this.options.extensions?.emitLifecycle({
          type: "session_start",
          sessionId: this._sessionId,
        });
      }
      this.options.extensions?.emit(event);
    };
    this.activeEmit = publish;
    const execution = this.executeRun(prompt, opts, publish).finally(() => {
      this.running = false;
      this.activeEmit = undefined;
      this.activeExecution = undefined;
      if (heldEnd) publish(heldEnd);
      this.releaseNotices();
      if (this.manualCompactionQueued && !this.stopping) this.scheduleManualCompaction();
      else if (this.followUps.length > 0 && !this.stopping) this.scheduleAutonomousRun();
      this.resolveIdleIfDone();
    });
    this.activeExecution = execution;
    return execution;
  }

  private async executeRun<T>(
    prompt: string | UserContent[] | AgentMessage,
    opts: AgentRunOptions<T> | undefined,
    emit: (event: AgentEvent) => void,
  ): Promise<RunResult & { output?: T }> {
    this.controller = new AbortController();
    // Reactive recovery is "retry once per overflow", not once per Agent: a
    // long session must still be able to recover hours later.
    this.recoveryAttempted = false;
    this.turnRetries = 0;
    this.reactiveRecoveryPending = false;
    this.settleImageProbe(false);

    const host = this.options.extensions;
    let effectivePrompt = prompt;
    const promptContext = [...(opts?.context ?? [])];
    if (typeof prompt === "string" && host) {
      host.emitLifecycle({ type: "input", text: prompt });
      const directive = await host.runInputHooks(prompt);
      if (directive?.consume) {
        if (opts?.output) {
          throw new Error(
            "Structured output is unavailable because an extension consumed the input.",
          );
        }
        const events: AgentEvent[] = [
          { type: "agent_start" },
          { type: "agent_end", messages: [], reason: "done" },
        ];
        for (const event of events) emit(event);
        return {
          text: "",
          messages: [],
          usage: this.totals,
          reason: "done",
          sessionId: this._sessionId,
        };
      }
      if (directive?.text !== undefined) effectivePrompt = directive.text;
      if (directive?.context && this.options.extensionContext !== false)
        promptContext.push(...directive.context);
    }

    const promptMessage: AgentMessage =
      typeof effectivePrompt === "string"
        ? userMessage(effectivePrompt)
        : Array.isArray(effectivePrompt)
          ? { role: "user", content: effectivePrompt, timestamp: Date.now() }
          : effectivePrompt;

    let captured: T | undefined;
    let reminders = 0;
    let tools: AnyTool[] = this.tools;
    const runModel = this.withoutRefusedImages(
      opts?.model ? resolveModel(opts.model, this.options.extensions) : this.model,
    );
    const runProvider = opts?.model ? this.providerFor(runModel) : this.provider;
    const webSearch = resolveWebSearchBackend(runProvider);
    if (opts?.allowedTools) {
      const available = new Set(tools.map((tool) => tool.name));
      if (webSearch.kind === "hosted") available.add("web_search");
      const unknown = opts.allowedTools.filter((name) => !available.has(name));
      if (unknown.length > 0) {
        throw new Error(
          `Unknown allowed tool${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")}`,
        );
      }
      const allowed = new Set(opts.allowedTools);
      tools = tools.filter((tool) => allowed.has(tool.name));
    }
    const runThinking = thinkingLevelForModel(runModel, this.currentThinking);
    const requestedThinking = this.requestedThinking;
    const runModelRef = `${runModel.provider}/${runModel.id}`;
    const noticeKey = `${runModelRef} ${requestedThinking}`;
    const thinkingNotice: AgentEvent | undefined =
      requestedThinking !== undefined &&
      requestedThinking !== runThinking &&
      !this.thinkingNotices.has(noticeKey)
        ? {
            type: "thinking_adjusted",
            model: runModelRef,
            requested: requestedThinking,
            level: runThinking,
            ...(runModel.inferred ? { inferredModel: true } : {}),
          }
        : undefined;
    if (thinkingNotice) this.thinkingNotices.add(noticeKey);
    if (opts?.model) this.lastContextUsage = undefined;
    const systemPrompt = this.systemPromptFor(runModel, tools);

    if (opts?.output) {
      tools.push(
        structuredOutputTool(opts.output, (value) => {
          captured = value as T;
        }),
      );
      systemPrompt.push({ text: structuredOutputPrompt(), dynamic: true });
    }

    const seeded = this.tree.messagesAt();
    const initial =
      seeded.length === 0 && this.options.initialMessages ? this.options.initialMessages : [];
    for (const message of initial) this.tree.appendMessage(message);
    const refreshed =
      (await this.options.refreshContext?.([...seeded, ...initial], {
        sessionId: this._sessionId,
      })) ?? [];
    if (host && this.options.extensionContext !== false) {
      refreshed.push(
        ...(await host.runContextProviders([...seeded, ...initial, ...refreshed], {
          sessionId: this._sessionId,
        })),
      );
    }
    for (const message of refreshed) this.tree.appendMessage(message);

    const context: AgentContext = {
      systemPrompt,
      messages: [...seeded, ...initial, ...refreshed],
      ...(tools.length > 0 ? { tools } : {}),
      ...(webSearch.kind === "hosted" &&
      (!opts?.allowedTools || opts.allowedTools.includes("web_search")) &&
      (!this.options.toolNames || this.options.toolNames.includes("web_search"))
        ? { hostedTools: [webSearch.tool] }
        : {}),
    };
    // Nothing changes state before a tool runs, so the capture overlaps the
    // provider request and only tool calls wait for it.
    const checkpointReady = this.beginCheckpoint(this.tree.head, this.controller.signal);

    const credentialResolver = this.options.getCredentials;
    const { signal } = this.controller;
    const run: RunState = {
      model: runModel,
      provider: runProvider,
      tools,
      requestOverhead:
        estimateTextTokens(JSON.stringify(systemPrompt)) +
        estimateTextTokens(
          JSON.stringify(
            tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
          ),
        ),
      streamOpts: {
        sessionId: this._sessionId,
        ...(this.options.apiKey ? { apiKey: this.options.apiKey } : {}),
        ...this.patience(),
        ...(credentialResolver
          ? { getCredentials: () => untilAborted(credentialResolver(runModel.provider), signal) }
          : {}),
      },
      emit,
      ownModel: opts?.model !== undefined,
      contextUsage: opts?.model ? undefined : this.lastContextUsage,
      budgetHalt: undefined,
    };

    const turnChanges = new TurnChanges(
      this.options.checkpointProvider,
      () => this.pendingCheckpoint,
    );
    const gateToolCall = createPermissionGate({
      tools,
      rules: () => this.effectivePermissionRules(),
      host,
      onPermission: this.options.onPermission,
      signal: this.controller.signal,
      emit,
      // The structured-output tool is internal plumbing, never gated.
      exempt: [STRUCTURED_OUTPUT_TOOL],
      ready: checkpointReady,
    });

    let checkAssignment = false;
    const config: LoopConfig = {
      provider: runProvider,
      model: runModel,
      streamOpts: run.streamOpts,
      thinkingLevel: runThinking,
      ...(this.options.budget?.maxTurns !== undefined
        ? { maxTurns: this.options.budget.maxTurns }
        : {}),
      backgroundCalls: this.backgroundCalls,
      getSteeringMessages: () => {
        const pending = this.steering;
        this.steering = [];
        if (pending.length && this.options.promptAgent === "task") checkAssignment = true;
        return pending;
      },
      // An aborted loop returns before delivering, so notices stay queued for later.
      getNotices: () => (this.controller.signal.aborted ? [] : this.notices.splice(0)),
      getFollowUpMessages: () => {
        const next = this.followUps.shift();
        if (next) return [next];
        if (checkAssignment && !this.stopping) {
          checkAssignment = false;
          if (!/^blocked:/i.test(lastText(this.tree.messagesAt()).trim())) {
            return [
              customMessage(
                "assignment_check",
                "If your last reply only answered a message, continue the outstanding assignment with any corrections applied. Otherwise return your final handoff. Respect any request to stop; do not repeat completed work or retry a blocker.",
              ),
            ];
          }
        }
        // Ending with prose instead of the tool would throw away the whole run.
        if (
          opts?.output &&
          captured === undefined &&
          !this.stopping &&
          reminders < STRUCTURED_OUTPUT_REMINDERS
        ) {
          reminders++;
          return [structuredOutputReminder()];
        }
        return [];
      },
      beforeToolCall: async (info) => {
        checkAssignment = false;
        const directive = await gateToolCall(info);
        if (!directive?.block && info.toolCall.name !== STRUCTURED_OUTPUT_TOOL) {
          await turnChanges.record(
            tools.find((candidate) => candidate.name === info.toolCall.name),
            directive?.rewrittenArgs ?? info.args,
          );
        }
        return directive;
      },
      prepareContext: (messages) => this.prepareRunContext(run, messages),
      ...(host
        ? {
            transformContext: (messages: AgentMessage[]) => host.runContextHooks(messages),
          }
        : {}),
      ...(host
        ? {
            afterToolCall: async (info) => {
              const directive = await host.runToolResultHooks({
                toolName: info.toolCall.name,
                toolCallId: info.toolCall.id,
                result: info.result,
                isError: info.isError,
              });
              if (!directive) return undefined;
              return {
                ...info.result,
                ...(directive.content ? { content: directive.content } : {}),
                ...(directive.isError !== undefined ? { isError: directive.isError } : {}),
              };
            },
          }
        : {}),
      recoverFromError: (message, request) => this.recoverRunError(run, message, request),
      shouldStopAfterTurn: (turn) => this.finishRunTurn(run, turn),
    };

    const result = await (async () => {
      try {
        return await runLoop(
          [...promptContext, promptMessage],
          context,
          config,
          async (event) => {
            emit(event);
            if (event.type === "agent_start" && thinkingNotice) emit(thinkingNotice);
            if (event.type === "message_end") this.tree.appendMessage(event.message);
            // The initiating prompt is durable before the provider is called,
            // and each complete assistant/tool turn is durable before another
            // turn starts. An interrupted provider or tool call is deliberately
            // not replayed: recovery resumes from this last committed boundary.
            if (
              (event.type === "message_end" && event.message === promptMessage) ||
              event.type === "turn_end"
            ) {
              await this.persist(this._sessionId, this.tree);
            }
          },
          this.controller.signal,
        );
      } finally {
        await checkpointReady;
        await this.finishCheckpoint(turnChanges);
      }
    })();

    await this.persist(this._sessionId, this.tree);

    const reason: HaltReason =
      run.budgetHalt ?? (result.reason === "budget" ? "maxCostUsd" : (result.reason as HaltReason));

    const runResult: RunResult = {
      text: lastText(result.messages),
      messages: result.messages,
      usage: this.totals,
      reason,
      sessionId: this._sessionId,
    };
    const error = reason === "error" ? lastError(result.messages) : undefined;
    if (error) runResult.error = error;

    if (!opts?.output) return runResult;
    if (captured === undefined) {
      // Better to fail loudly than to hand back an undefined typed as T.
      const why =
        reason === "done"
          ? `the model ended without calling ${STRUCTURED_OUTPUT_TOOL} after ${reminders} reminder${reminders === 1 ? "" : "s"}`
          : `run ended: ${reason}${error ? ` — ${error}` : ""}`;
      throw new StructuredOutputError(
        `Structured output was requested but the model never produced a valid one (${why}).`,
        runResult,
      );
    }
    return { ...runResult, output: captured };
  }

  private runContextState(run: RunState, messages: AgentMessage[]) {
    const state = contextState(
      run.model,
      messages,
      run.contextUsage?.usage,
      run.contextUsage?.estimatedTokensAtUsage,
    );
    const tokens = Math.max(state.tokens, estimateTokens(messages) + run.requestOverhead);
    return { ...state, tokens, percent: state.limit > 0 ? tokens / state.limit : 0 };
  }

  private recordRunUsage(
    run: RunState,
    usage: Usage,
    line: Omit<UsageLine, "usage">,
    messages: AgentMessage[],
    requestMessages?: AgentMessage[],
  ): HaltReason | undefined {
    this.totals = addUsage(this.totals, usage);
    this.ledger.add({ ...line, usage });
    if (requestMessages) {
      run.contextUsage = {
        usage,
        estimatedTokensAtUsage: estimateTokens(requestMessages),
      };
      if (!run.ownModel) this.lastContextUsage = run.contextUsage;
    }
    const state = this.runContextState(run, messages);
    this.lastContextPercent = state.percent;
    this.lastContextTokens = state.tokens;
    run.emit({
      type: "usage_updated",
      sessionTotals: this.totals,
      contextTokens: state.tokens,
      contextPercent: state.percent,
    });
    const breach = this.budgetBreach();
    if (breach) run.budgetHalt = breach;
    return breach;
  }

  // Runs before every model request: cheap cleanup, then full compaction when
  // it is due, then the output allowance the remaining window leaves.
  private async prepareRunContext(
    run: RunState,
    messages: AgentMessage[],
  ): Promise<{ messages: AgentMessage[]; stop: boolean }> {
    const prepared = (next: AgentMessage[], stop = false) => {
      run.streamOpts.maxTokens = Math.max(
        1,
        Math.min(
          run.model.maxOutput,
          Math.floor(run.model.contextWindow * 0.95 - this.runContextState(run, next).tokens),
        ),
      );
      return { messages: next, stop };
    };
    const state = this.runContextState(run, messages);
    this.lastContextPercent = state.percent;
    this.lastContextTokens = state.tokens;

    const auto = this.options.autoCompact !== false;

    // Cheap cleanup preserves unique evidence for the handoff. Image expiry
    // runs even below the text-pressure threshold.
    let working = messages;
    if (auto && !this.compactRequested) {
      const micro = microcompact(working, {
        imagesOnly: state.percent < MICROCOMPACT_THRESHOLD,
        ...(state.percent < MICROCOMPACT_THRESHOLD
          ? { supersedeWithinTurns: SUPERSEDE_WITHIN_TURNS }
          : {}),
        imageRetentionTurns: this.options.imageRetentionTurns ?? 3,
        imageBudgetTokens:
          this.options.imageBudgetTokens ?? Math.floor(run.model.contextWindow * 0.1),
        targetTokens: Math.floor(
          run.model.contextWindow * (this.options.compactThreshold ?? AUTO_COMPACT_THRESHOLD) * 0.8,
        ),
      });
      if (micro.evicted > 0) {
        const changed = mappedReplacements(this.tree, working, micro.messages);
        if (changed) {
          run.emit({ type: "compaction_start", layer: 1 });
          this.tree.append({
            type: "microcompaction",
            replacements: changed,
          });
          working = micro.messages;
          run.contextUsage = undefined;
          this.lastContextUsage = undefined;
          const microState = this.runContextState(run, working);
          this.lastContextPercent = microState.percent;
          this.lastContextTokens = microState.tokens;
          run.emit({ type: "compaction_end", layer: 1, tokensFreed: micro.tokensFreed });
        }
      }
    }

    const after = this.runContextState(run, working);
    const due =
      this.compactRequested ||
      (auto &&
        shouldCompact(
          after,
          Math.min(
            this.options.compactThreshold ?? AUTO_COMPACT_THRESHOLD,
            1 -
              Math.min(run.model.maxOutput, run.model.contextWindow * 0.2) /
                run.model.contextWindow,
          ),
        ));
    if (!due) return prepared(working);

    const trigger: CompactionTrigger = this.reactiveRecoveryPending
      ? "overflow"
      : this.compactorOverride
        ? "model-change"
        : this.compactRequested
          ? "manual"
          : "threshold";
    const focus = this.compactRequestedFocus;
    const compactor = this.compactorOverride ?? { model: run.model, provider: run.provider };
    this.compactRequested = false;
    this.compactRequestedFocus = undefined;
    this.compactorOverride = undefined;
    const layer = this.reactiveRecoveryPending ? 3 : 2;
    if (layer === 2)
      run.emit({
        type: "compaction_start",
        layer,
        trigger,
        contextTokensBefore: after.tokens,
      });
    let compactionUsage: Usage | undefined;
    let usageRecorded = false;
    try {
      run.emit({ type: "compaction_update", layer, stage: "summarizing" });
      const result = await this.summarize(working, {
        compactor,
        model: run.model,
        contextTokens: this.compactionContextTokens(run.model, run.tools, run.requestOverhead),
        streamOpts: run.streamOpts,
        focus,
        layer,
        emit: run.emit,
      });
      compactionUsage = result.usage;
      let compacted = applyCompaction(result);
      let summaryEntryId: string | undefined;

      // Record the boundary only when its exact tail can be anchored to
      // an ancestor entry. Otherwise retain the complete context.
      if (result.summary.length > 0) {
        const candidateTree = this.tree.clone();
        const { boundary } = appendCompactionBoundary(candidateTree, result, {
          entryIdOf: (message) => this.tree.entryIdForMessage(message),
          summaryTimestamp: compacted[0]?.timestamp,
          trigger,
          contextTokensBefore: after.tokens,
          contextTokensAfter: estimateTokens(compacted),
          model: `${run.model.provider}/${run.model.id}`,
          compactorModel: `${compactor.model.provider}/${compactor.model.id}`,
        });
        this.tree = candidateTree;
        compacted = candidateTree.messagesAt();
        summaryEntryId = boundary.id;
      }

      run.contextUsage = undefined;
      this.lastContextUsage = undefined;
      this.recordRunUsage(
        run,
        result.usage,
        {
          source: "compaction",
          model: `${compactor.model.provider}/${compactor.model.id}`,
          turns: 0,
        },
        compacted,
      );
      usageRecorded = true;
      run.emit({
        type: "compaction_end",
        layer,
        tokensFreed: result.tokensFreed,
        trigger,
        status: result.summary.length > 0 ? "completed" : "noop",
        contextTokensBefore: after.tokens,
        contextTokensAfter: this.runContextState(run, compacted).tokens,
        keptTokens: estimateTokens(result.keptMessages),
        ...(summaryEntryId ? { summaryEntryId } : {}),
      });
      this.reactiveRecoveryPending = false;
      return prepared(compacted, run.budgetHalt !== undefined);
    } catch (error) {
      const failedUsage =
        compactionUsage ?? (error instanceof CompactionError ? error.usage : undefined);
      if (failedUsage && !usageRecorded) {
        this.appendCompactionAttempt(trigger, run.model, compactor.model, failedUsage);
        this.recordRunUsage(
          run,
          failedUsage,
          {
            source: "compaction",
            model: `${compactor.model.provider}/${compactor.model.id}`,
            turns: 0,
          },
          working,
        );
      }
      // A failed summarization must not take the run down: carry on
      // uncompacted and let the provider surface any context error.
      run.emit({
        type: "compaction_end",
        layer,
        tokensFreed: 0,
        trigger,
        status: this.controller.signal.aborted ? "cancelled" : "failed",
        contextTokensBefore: after.tokens,
        contextTokensAfter: after.tokens,
        errorMessage:
          error instanceof Error ? error.message : "Compaction failed for an unknown reason",
      });
      this.reactiveRecoveryPending = false;
      return prepared(working, run.budgetHalt !== undefined);
    }
  }

  // Layer 3 — reactive recovery. The provider rejected the request for
  // being too long: compact, then let the loop try once more rather than
  // ending the run. Exactly one attempt, so a real failure still surfaces.
  private async recoverRunError(
    run: RunState,
    message: AssistantMessage,
    request: { model: ModelInfo; messages: AgentMessage[] },
  ): Promise<boolean | { model: ModelInfo }> {
    // A failed reply is billed for what it sent, so asking again spends the budget too.
    if (Object.values(message.usage).some((count) => count > 0)) {
      const line = { source: "main" as const, model: message.model, turns: 0 };
      if (this.recordRunUsage(run, message.usage, line, request.messages)) return false;
    }
    if (message.errorKind === "bad_request") {
      // The retry without images failed too, so images were not the cause.
      if (this.imageProbe) {
        this.settleImageProbe(false);
        return false;
      }
      if (request.model.modalities.includes("image") && request.messages.some(hasImage)) {
        const ref = `${request.model.provider}/${request.model.id}`;
        this.imageRefusals.add(ref);
        this.imageProbe = ref;
        run.emit({
          type: "provider_retry",
          attempt: 1,
          maxAttempts: 1,
          delayMs: 0,
          errorMessage: `${ref} rejected a request with an image; trying again without images`,
        });
        return { model: this.withoutRefusedImages(request.model) };
      }
    }
    if (isContextTooLongResult(message)) {
      if (this.recoveryAttempted) return false;
      this.recoveryAttempted = true;
      this.compactRequested = true;
      this.reactiveRecoveryPending = true;
      run.emit({ type: "compaction_start", layer: 3, trigger: "overflow" });
      return true;
    }
    // Transient failures (overload, rate limit, dropped or stalled stream)
    // re-run the turn from the last committed state after the server's wait.
    const delayMs = turnRetryDelayMs(message, this.turnRetries);
    if (delayMs === undefined) return false;
    this.turnRetries++;
    run.emit({
      type: "provider_retry",
      attempt: this.turnRetries,
      maxAttempts: MAX_TURN_RETRIES,
      delayMs,
      errorMessage: message.errorMessage ?? "the provider returned an error",
    });
    await sleep(delayMs, this.controller.signal).catch(() => {});
    return true;
  }

  private patience(): Pick<StreamOpts, "idleTimeoutMs" | "replyTimeoutMs"> {
    const { idleTimeoutMs, replyTimeoutMs } = this.options;
    return {
      ...(idleTimeoutMs !== undefined ? { idleTimeoutMs } : {}),
      ...(replyTimeoutMs !== undefined ? { replyTimeoutMs } : {}),
    };
  }

  private withoutRefusedImages(model: ModelInfo): ModelInfo {
    if (!this.imageRefusals.has(`${model.provider}/${model.id}`)) return model;
    return { ...model, modalities: model.modalities.filter((modality) => modality !== "image") };
  }

  private settleImageProbe(confirmed: boolean): void {
    if (this.imageProbe && !confirmed) this.imageRefusals.delete(this.imageProbe);
    this.imageProbe = undefined;
  }

  private finishRunTurn(run: RunState, turn: TurnInfo): boolean {
    this.settleImageProbe(true);
    this.recoveryAttempted = false;
    this.turnRetries = 0;
    for (const result of turn.toolResults) {
      if (!result.usage) continue;
      this.totals = addUsage(this.totals, result.usage);
      for (const line of attachedUsageLines(result.usage, result.details, turn.message.model))
        this.ledger.add(line);
      this.claimChildUsage(result.usage);
    }
    // A finished child whose usage no result carried has nothing left to count.
    for (const child of this.children) if (!child.running) this.children.delete(child);
    const breach = this.recordRunUsage(
      run,
      turn.message.usage,
      {
        source: "main",
        model: turn.message.model,
        turns: turn.message.stopReason === "error" ? 0 : 1,
      },
      turn.context.messages,
      turn.requestMessages,
    );
    return breach !== undefined;
  }

  // One summarizer call, shared by /compact and the automatic layers.
  private summarize(
    working: AgentMessage[],
    request: {
      compactor: { model: ModelInfo; provider: Provider };
      // The model whose window the result must fit.
      model: ModelInfo;
      contextTokens: number;
      streamOpts: StreamOpts;
      focus: string | undefined;
      layer: 2 | 3;
      emit: (event: AgentEvent) => void;
    },
  ) {
    const { compactor, layer, emit } = request;
    const credentialResolver = this.options.getCredentials;
    const { signal } = this.controller;
    return compactContext(working, {
      provider: compactor.provider,
      model: compactor.model,
      contextTokens: request.contextTokens,
      canContinue: (usage) => !this.budgetBreach(addUsage(this.totals, usage)),
      keepRecentTokens: Math.min(
        DEFAULT_KEEP_RECENT_TOKENS,
        Math.max(2, Math.floor(request.model.contextWindow * 0.2)),
      ),
      streamOpts: {
        ...request.streamOpts,
        ...(credentialResolver
          ? {
              getCredentials: () =>
                untilAborted(credentialResolver(compactor.model.provider), signal),
            }
          : {}),
      },
      ...(this.options.carryoverExtractor
        ? { carryoverExtractor: this.options.carryoverExtractor }
        : {}),
      ...(request.focus ? { customInstructions: request.focus } : {}),
      signal: this.controller.signal,
      onProgress: (progress) =>
        emit({ type: "compaction_update", layer, stage: "summarizing", progress }),
    });
  }

  // A paid summarizer call that installed nothing still belongs to the session's spend.
  private appendCompactionAttempt(
    trigger: CompactionTrigger,
    model: ModelInfo,
    compactor: ModelInfo,
    usage: Usage,
  ): void {
    this.tree.append({
      type: "compaction-attempt",
      status: this.controller.signal.aborted ? "cancelled" : "failed",
      trigger,
      model: `${model.provider}/${model.id}`,
      compactorModel: `${compactor.provider}/${compactor.id}`,
      timestamp: Date.now(),
      usage,
    });
  }

  private compactionContextTokens(
    model: ModelInfo,
    tools = this.tools,
    requestOverhead?: number,
  ): number {
    const overhead =
      requestOverhead ??
      estimateTextTokens(JSON.stringify(this.systemPromptFor(this.model, tools))) +
        estimateTextTokens(
          JSON.stringify(
            tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
          ),
        );
    const response = Math.min(model.maxOutput, Math.floor(model.contextWindow * 0.2));
    return Math.max(0, Math.floor(model.contextWindow * 0.7) - overhead - response);
  }

  private providerFor(model: ModelInfo): Provider {
    return (
      this.options.provider ??
      this.options.extensions?.providers.get(model.provider) ??
      getProvider(model.provider)
    );
  }

  // Background work edits the workspace on its own schedule, so a checkpoint
  // pair cannot attribute its changes to a turn; branch moves wait for it.
  private backgroundBlocker(action: string): string | undefined {
    const labels = this.backgroundWork;
    if (labels.length === 0) return undefined;
    return `Cannot ${action} while background work is running (${labels.join(", ")}). Stop it or wait for it to finish.`;
  }

  private effectivePermissionRules(): PermissionRule[] {
    return this.inheritsPermissions && this.parentAgent
      ? this.parentAgent.effectivePermissionRules()
      : this.permissionRules;
  }

  private stopBackground(): void {
    for (const work of this.background.keys()) {
      try {
        work.stop("session");
      } catch {
        // One failing stop must not keep the others running.
      }
    }
  }

  // Children spend from the same budget, so concurrent children cannot each
  // consume the whole remainder that existed when they were created. A child
  // counts until its usage reaches these totals through a result or a charge.
  private combinedUsage(own: Usage = this.totals): Usage {
    let total = own;
    for (const child of this.children) total = addUsage(total, child.combinedUsage());
    return total;
  }

  private claimChildUsage(usage: Usage): void {
    for (const child of this.children) {
      if (!child.running && child.totals === usage) this.children.delete(child);
    }
  }

  private budgetBreach(own: Usage = this.totals): BudgetBreach | undefined {
    const combined = this.combinedUsage(own);
    return (
      checkBudget(this.options.budget, combined) ??
      this.parentAgent?.budgetBreachWithChild(this, combined)
    );
  }

  private budgetBreachWithChild(child: Agent, childUsage: Usage): BudgetBreach | undefined {
    let total = addUsage(this.totals, childUsage);
    for (const other of this.children) {
      if (other !== child) total = addUsage(total, other.combinedUsage());
    }
    return (
      checkBudget(this.options.budget, total) ??
      this.parentAgent?.budgetBreachWithChild(this, total)
    );
  }

  private async resolveChildPermission(request: PermissionRequest): Promise<PermissionReply> {
    this.publishEvent({ type: "permission_asked", request });
    const reply = this.options.onPermission
      ? await this.options.onPermission(request).catch(() => "deny" as const)
      : "deny";
    this.publishEvent({
      type: "permission_resolved",
      requestId: request.id,
      outcome: permissionOutcome(reply).outcome,
    });
    return reply;
  }

  private publishEvent(event: AgentEvent): void {
    if (this.activeEmit) {
      this.activeEmit(event);
      return;
    }
    this.publishToSubscribers(event);
    this.options.extensions?.emit(event);
  }

  // Active context belongs to the transcript, not to this process's activity.
  // Resuming, starting over, or moving to another window must republish it
  // instead of leaving consumers on a stale figure until the next request.
  private refreshContextAccounting(): void {
    const messages = this.tree.messagesAt();
    const state = contextState(
      this.model,
      messages,
      this.lastContextUsage?.usage,
      this.lastContextUsage?.estimatedTokensAtUsage,
    );
    // Like a run's own estimate, an unreported context counts the prompt and tools.
    const overhead =
      messages.length === 0
        ? 0
        : estimateTextTokens(JSON.stringify(this.systemPromptFor(this.model))) +
          estimateTextTokens(
            JSON.stringify(
              this.tools.map(({ name, description, inputSchema }) => ({
                name,
                description,
                inputSchema,
              })),
            ),
          );
    const tokens = Math.max(state.tokens, estimateTokens(messages) + overhead);
    const percent = state.limit > 0 ? tokens / state.limit : 0;
    this.lastContextPercent = percent;
    this.lastContextTokens = tokens;
    this.publishEvent({
      type: "usage_updated",
      sessionTotals: this.totals,
      contextTokens: tokens,
      contextPercent: percent,
    });
  }

  private publishToSubscribers(event: AgentEvent): void {
    for (const listener of this.subscribers) {
      const prior = this.subscriberQueues.get(listener) ?? Promise.resolve();
      const next = prior
        .then(() => listener(event))
        .catch(() => {
          // Observers must never be able to break an agent run.
        });
      this.subscriberQueues.set(listener, next);
      void next.finally(() => {
        if (this.subscriberQueues.get(listener) === next && !this.subscribers.has(listener)) {
          this.subscriberQueues.delete(listener);
        }
      });
    }
  }

  private scheduleAutonomousRun(): void {
    if (this.running || this.autonomousScheduled || this.stopping || this.followUps.length === 0) {
      return;
    }
    this.autonomousScheduled = true;
    queueMicrotask(() => {
      this.autonomousScheduled = false;
      if (this.running || this.stopping) {
        this.resolveIdleIfDone();
        return;
      }
      // The queued message goes through whole: a follow-up may be custom
      // context rather than a user turn, and rebuilding it from content alone
      // would silently promote it to one.
      const message = this.followUps.shift();
      if (!message) {
        this.resolveIdleIfDone();
        return;
      }
      void this.execute(message, undefined, () => {}).catch(() => {});
    });
  }

  private scheduleManualCompaction(): void {
    if (this.running || this.autonomousScheduled || this.stopping || !this.manualCompactionQueued) {
      return;
    }
    const focus = this.queuedManualCompactionFocus;
    this.manualCompactionQueued = false;
    this.queuedManualCompactionFocus = undefined;
    this.autonomousScheduled = true;
    queueMicrotask(() => {
      this.autonomousScheduled = false;
      if (this.running || this.stopping) {
        this.resolveIdleIfDone();
        return;
      }
      void this.compactNow(focus).catch(() => {});
    });
  }

  private resolveIdleIfDone(): void {
    if (
      this.running ||
      this.autonomousScheduled ||
      this.manualCompactionQueued ||
      this.followUps.length > 0
    )
      return;
    for (const resolve of this.idleWaiters) resolve();
    this.idleWaiters.clear();
  }
}
