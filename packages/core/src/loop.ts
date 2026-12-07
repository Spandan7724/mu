import {
  type AssistantMessage,
  EventStream,
  type HostedToolSpec,
  type LlmContext,
  type ModelInfo,
  type Provider,
  type StreamOpts,
  type ThinkingLevel,
  type ToolCallContent,
  type ToolResultContent,
  type ToolResultMessage,
} from "@mu-agent/ai";
import type { AgentEndReason, AgentEvent, EventSink, StreamDelta } from "./events.ts";
import type { AgentMessage } from "./messages.ts";
import { interruptionMessage, isInterruption, toAiMessages } from "./messages.ts";
import {
  type AnyTool,
  canBackground,
  concurrencySafe,
  errorResult,
  type ToolResult,
} from "./tools.ts";

const PARALLEL_LIMIT = 10;
const DOOM_LOOP_THRESHOLD = 3;
const CYCLE_REPEATS = 3;
const MAX_CYCLE_LENGTH = 4;
const INTERRUPTED = "the run was interrupted first.";

function acceptsImages(model: ModelInfo): boolean {
  return model.modalities.includes("image");
}

export interface AgentContext {
  systemPrompt?: LlmContext["systemPrompt"];
  messages: AgentMessage[];
  tools?: AnyTool[];
  hostedTools?: HostedToolSpec[];
}

export interface TurnInfo {
  message: AssistantMessage;
  toolResults: ToolResultMessage[];
  context: AgentContext;
  requestMessages: AgentMessage[];
  newMessages: AgentMessage[];
}

export interface BeforeToolCallInfo {
  assistantMessage: AssistantMessage;
  toolCall: ToolCallContent;
  args: Record<string, unknown>;
  context: AgentContext;
}

export interface AfterToolCallInfo extends BeforeToolCallInfo {
  result: ToolResult;
  isError: boolean;
}

export interface NextTurnDirective {
  model?: ModelInfo;
  thinkingLevel?: ThinkingLevel;
  context?: AgentContext;
}

export interface ContextPreparation {
  messages: AgentMessage[];
  stop?: boolean;
}

export interface BeforeToolCallDirective {
  block?: boolean;
  // The permission engine refused the call, as opposed to a hook blocking it.
  denied?: boolean;
  reason?: string;
  rewrittenArgs?: Record<string, unknown>;
}

export interface LoopConfig {
  provider: Provider;
  model: ModelInfo;
  streamOpts?: StreamOpts;
  thinkingLevel?: ThinkingLevel;
  maxTurns?: number;

  // Steering: polled after a turn's tool calls have all run; injected before
  // the next LLM call. It never skips planned calls (abort does).
  getSteeringMessages?: () => AgentMessage[] | Promise<AgentMessage[]>;
  // Follow-ups keep the loop alive after it would otherwise stop. Also the
  // wake-up mechanism for background work completing.
  getFollowUpMessages?: () => AgentMessage[] | Promise<AgentMessage[]>;
  // News from outside the run (background work finishing): joins the context
  // before the next LLM call, like steering.
  getNotices?: () => AgentMessage[] | Promise<AgentMessage[]>;

  // Control hooks — the loop's public API.
  beforeToolCall?: (
    info: BeforeToolCallInfo,
    signal: AbortSignal,
  ) => BeforeToolCallDirective | undefined | Promise<BeforeToolCallDirective | undefined>;
  afterToolCall?: (
    info: AfterToolCallInfo,
    signal: AbortSignal,
  ) => ToolResult | undefined | Promise<ToolResult | undefined>;
  shouldStopAfterTurn?: (turn: TurnInfo) => boolean | Promise<boolean>;
  // Called when a turn ends in a provider error. Returning true continues the
  // loop instead of ending the run — this is where reactive context recovery
  // hooks on. It runs before the loop would otherwise give up. A returned model
  // replaces the run's model for the retry and every turn after it.
  recoverFromError?: (
    message: AssistantMessage,
    request: { model: ModelInfo; messages: AgentMessage[] },
  ) => boolean | { model: ModelInfo } | Promise<boolean | { model: ModelInfo }>;
  prepareNextTurn?: (
    turn: TurnInfo,
  ) => NextTurnDirective | undefined | Promise<NextTurnDirective | undefined>;
  // Persistent context transitions, such as compaction, replace the live loop
  // state before a request. A preparation may stop the run before that request.
  prepareContext?: (
    messages: AgentMessage[],
  ) => ContextPreparation | AgentMessage[] | Promise<ContextPreparation | AgentMessage[]>;
  // Request-local transforms (redaction, extension injection) do not replace
  // the loop's transcript.
  transformContext?: (messages: AgentMessage[]) => AgentMessage[] | Promise<AgentMessage[]>;
  // Running backgroundable calls by tool-call id; aborting one asks its tool to hand
  // the work to the background and return.
  backgroundCalls?: Map<string, AbortController>;
}

export interface AgentRunResult {
  messages: AgentMessage[];
  reason: AgentEndReason;
}

export class AgentEventStream extends EventStream<AgentEvent, AgentRunResult> {
  constructor() {
    super(
      (event) => event.type === "agent_end",
      (event) =>
        event.type === "agent_end"
          ? { messages: event.messages, reason: event.reason }
          : { messages: [], reason: "error" as const },
    );
  }
}

export function runAgent(
  prompts: AgentMessage[],
  context: AgentContext,
  config: LoopConfig,
  signal?: AbortSignal,
): AgentEventStream {
  const stream = new AgentEventStream();
  void runLoop(prompts, context, config, (event) => stream.push(event), signal).finally(() => {
    stream.end();
  });
  return stream;
}

function toolCallsOf(message: AssistantMessage): ToolCallContent[] {
  return message.content.filter((block): block is ToolCallContent => block.type === "toolCall");
}

function toolCallFingerprint(call: ToolCallContent): string {
  return `${call.name}:${JSON.stringify(call.arguments)}`;
}

export async function runLoop(
  prompts: AgentMessage[],
  context: AgentContext,
  config: LoopConfig,
  emit: EventSink,
  signal?: AbortSignal,
): Promise<AgentRunResult> {
  const abort = signal ?? new AbortController().signal;
  const newMessages: AgentMessage[] = [...prompts];
  let currentContext: AgentContext = { ...context, messages: [...context.messages, ...prompts] };
  let currentConfig = config;
  let turns = 0;
  const recentCalls: string[] = [];
  const recentSteps: CycleStep[] = [];

  const finish = async (reason: AgentEndReason): Promise<AgentRunResult> => {
    if (reason !== "aborted") {
      await emit({ type: "agent_end", messages: newMessages, reason });
      return { messages: newMessages, reason };
    }
    const interruption = isInterruption(abort.reason) ? abort.reason : undefined;
    const marker = interruptionMessage(interruption);
    await emit({ type: "message_start", message: marker });
    await emit({ type: "message_end", message: marker });
    newMessages.push(marker);
    await emit({
      type: "agent_end",
      messages: newMessages,
      reason,
      ...(interruption ? { interruption } : {}),
    });
    return { messages: newMessages, reason };
  };

  await emit({ type: "agent_start" });
  for (const prompt of prompts) {
    await emit({ type: "message_start", message: prompt });
    await emit({ type: "message_end", message: prompt });
  }

  let pending: AgentMessage[] = [
    ...((await currentConfig.getSteeringMessages?.()) ?? []),
    ...((await currentConfig.getNotices?.()) ?? []),
  ];

  for (;;) {
    let hasMoreToolCalls = true;

    while (hasMoreToolCalls || pending.length > 0) {
      if (abort.aborted) return finish("aborted");
      if (currentConfig.maxTurns !== undefined && turns >= currentConfig.maxTurns) {
        return finish("maxTurns");
      }
      turns++;

      await emit({ type: "turn_start" });

      for (const message of pending) {
        await emit({ type: "message_start", message });
        await emit({ type: "message_end", message });
        currentContext.messages.push(message);
        newMessages.push(message);
      }
      pending = [];

      if (currentConfig.prepareContext) {
        const prepared = await currentConfig.prepareContext(currentContext.messages);
        const preparation = Array.isArray(prepared) ? { messages: prepared } : prepared;
        currentContext = { ...currentContext, messages: preparation.messages };
        if (preparation.stop) return finish("budget");
      }

      const request = await streamAssistant(currentContext, currentConfig, emit, abort);
      const message = request.message;
      currentContext.messages.push(message);
      newMessages.push(message);

      if (message.stopReason === "error" || message.stopReason === "aborted") {
        await emit({ type: "turn_end", message, toolResults: [] });
        const recovery =
          message.stopReason === "error"
            ? await currentConfig.recoverFromError?.(message, {
                model: currentConfig.model,
                messages: request.messages,
              })
            : undefined;
        if (recovery) {
          // The hook took responsibility for making the next attempt viable.
          if (recovery !== true) currentConfig = { ...currentConfig, model: recovery.model };
          hasMoreToolCalls = true;
          continue;
        }
        return finish(message.stopReason === "aborted" ? "aborted" : "error");
      }

      const calls = toolCallsOf(message);
      const toolResults: ToolResultMessage[] = [];
      let directResponse: string | undefined;
      hasMoreToolCalls = false;

      if (calls.length > 0) {
        // A "length" stop means arguments may be silently truncated: fail every
        // call in the message rather than executing a half-parsed one.
        const batch =
          message.stopReason === "length"
            ? await failTruncatedCalls(calls, emit)
            : await executeCalls(calls, message, currentContext, currentConfig, emit, abort);
        toolResults.push(...batch.results);
        directResponse = batch.directResponse;
        hasMoreToolCalls = !batch.terminate;
        for (const result of batch.results) {
          currentContext.messages.push(result);
          newMessages.push(result);
        }

        if (batch.directResponse !== undefined) {
          const direct: AssistantMessage = {
            role: "assistant",
            content: [{ type: "text", text: batch.directResponse }],
            model: `${currentConfig.model.provider}/${currentConfig.model.id}`,
            usage: {
              inputTokens: 0,
              outputTokens: 0,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              costUsd: 0,
            },
            stopReason: "end",
            timestamp: Date.now(),
          };
          currentContext.messages.push(direct);
          newMessages.push(direct);
          await emit({ type: "message_start", message: direct });
          await emit({ type: "message_end", message: direct });
          hasMoreToolCalls = false;
        }

        const nudge =
          directResponse === undefined
            ? (detectDoomLoop(calls, recentCalls) ??
              detectCycle(calls, batch.results, recentSteps, batch.loopKeys))
            : undefined;
        if (nudge) {
          recentCalls.length = 0;
          recentSteps.length = 0;
        }
        if (nudge) {
          currentContext.messages.push(nudge);
          newMessages.push(nudge);
          await emit({ type: "message_start", message: nudge });
          await emit({ type: "message_end", message: nudge });
        }
      }

      await emit({ type: "turn_end", message, toolResults });

      const turn: TurnInfo = {
        message,
        toolResults,
        context: currentContext,
        requestMessages: request.messages,
        newMessages,
      };

      const directive = await currentConfig.prepareNextTurn?.(turn);
      if (directive) {
        if (directive.context) currentContext = directive.context;
        currentConfig = {
          ...currentConfig,
          ...(directive.model ? { model: directive.model } : {}),
          ...(directive.thinkingLevel !== undefined
            ? { thinkingLevel: directive.thinkingLevel }
            : {}),
        };
      }

      if (await currentConfig.shouldStopAfterTurn?.(turn)) return finish("done");

      if (directResponse !== undefined) return finish("done");

      pending.push(...((await currentConfig.getSteeringMessages?.()) ?? []));
      pending.push(...((await currentConfig.getNotices?.()) ?? []));
    }

    const followUps = (await currentConfig.getFollowUpMessages?.()) ?? [];
    if (followUps.length > 0) {
      pending = followUps;
      continue;
    }
    break;
  }

  return finish("done");
}

// Injects a nudge when the identical call repeats N times in a row.
function detectDoomLoop(calls: ToolCallContent[], recent: string[]): AgentMessage | undefined {
  for (const call of calls) {
    const fingerprint = toolCallFingerprint(call);
    if (recent[recent.length - 1] === fingerprint) {
      recent.push(fingerprint);
    } else {
      recent.length = 0;
      recent.push(fingerprint);
    }
  }
  if (recent.length < DOOM_LOOP_THRESHOLD) return undefined;
  const name = calls[calls.length - 1]?.name ?? "the tool";
  recent.length = 0;
  return {
    role: "custom",
    customType: "system-reminder",
    content: [
      {
        type: "text",
        text: `You have called ${name} with identical arguments ${DOOM_LOOP_THRESHOLD} times in a row and the result is not changing. Stop repeating it — try a different approach, or explain what is blocking you.`,
      },
    ],
    display: true,
    timestamp: Date.now(),
  };
}

interface CycleStep {
  key: string;
  name: string;
}

// Catches a repeating sequence (A, B, A, B, ...) that an identical-call streak
// misses. Results must repeat too, so paging through new content never fires;
// a tool's loopKey replaces the call and its content in that comparison.
function detectCycle(
  calls: ToolCallContent[],
  results: ToolResultMessage[],
  history: CycleStep[],
  loopKeys?: Map<string, string>,
): AgentMessage | undefined {
  for (const call of calls) {
    const result = results.find((candidate) => candidate.toolCallId === call.id);
    const loopKey = loopKeys?.get(call.id);
    history.push({
      key:
        loopKey !== undefined
          ? `${call.name}\u0001${loopKey}`
          : `${toolCallFingerprint(call)}\u0000${result?.isError === true}\u0000${JSON.stringify(result?.content ?? null)}`,
      name: call.name,
    });
  }
  const keep = MAX_CYCLE_LENGTH * CYCLE_REPEATS;
  if (history.length > keep) history.splice(0, history.length - keep);
  for (let period = 2; period <= MAX_CYCLE_LENGTH; period++) {
    const span = period * CYCLE_REPEATS;
    if (history.length < span) continue;
    const tail = history.slice(-span);
    const block = tail.slice(0, period);
    if (block.every((step) => step.key === block[0]?.key)) continue;
    if (!tail.every((step, index) => step.key === block[index % period]?.key)) continue;
    return {
      role: "custom",
      customType: "system-reminder",
      content: [
        {
          type: "text",
          text: `You have repeated the same ${period} calls (${block.map((step) => step.name).join(" → ")}) ${CYCLE_REPEATS} times in a row with the same outcome each time. Stop repeating them — try a different approach, or explain what is blocking you.`,
        },
      ],
      display: true,
      timestamp: Date.now(),
    };
  }
  return undefined;
}

function providerDelta(event: {
  type: string;
  contentIndex?: number;
  delta?: string;
  toolCall?: ToolCallContent;
  partial?: AssistantMessage;
}): StreamDelta | undefined {
  const contentIndex = event.contentIndex ?? 0;
  switch (event.type) {
    case "text_start":
      return { kind: "text_start", contentIndex };
    case "text_delta":
      return { kind: "text_delta", contentIndex, text: event.delta ?? "" };
    case "text_end":
      return { kind: "text_end", contentIndex };
    case "thinking_start":
      return { kind: "thinking_start", contentIndex };
    case "thinking_delta":
      return { kind: "thinking_delta", contentIndex, text: event.delta ?? "" };
    case "thinking_end":
      return { kind: "thinking_end", contentIndex };
    case "toolcall_start": {
      const block = event.partial?.content[contentIndex];
      return {
        kind: "toolcall_start",
        contentIndex,
        ...(block?.type === "toolCall" ? { toolCallId: block.id, toolName: block.name } : {}),
      };
    }
    case "toolcall_delta":
      return { kind: "toolcall_delta", contentIndex, argsFragment: event.delta ?? "" };
    case "toolcall_end":
      return {
        kind: "toolcall_end",
        contentIndex,
        toolCallId: event.toolCall?.id ?? "",
        ...(event.toolCall
          ? { toolName: event.toolCall.name, args: event.toolCall.arguments }
          : {}),
      };
    default:
      return undefined;
  }
}

async function streamAssistant(
  context: AgentContext,
  config: LoopConfig,
  emit: EventSink,
  signal: AbortSignal,
): Promise<{ message: AssistantMessage; messages: AgentMessage[] }> {
  const messages = config.transformContext
    ? await config.transformContext(context.messages)
    : context.messages;

  const llmContext: LlmContext = {
    ...(context.systemPrompt ? { systemPrompt: context.systemPrompt } : {}),
    messages: toAiMessages(messages, { images: acceptsImages(config.model) }),
    ...(context.tools
      ? {
          tools: context.tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
          })),
        }
      : {}),
    ...(context.hostedTools ? { hostedTools: context.hostedTools } : {}),
  };

  const callerRetry = config.streamOpts?.onRetry;
  const stream = config.provider.stream(config.model, llmContext, {
    ...config.streamOpts,
    ...(config.thinkingLevel !== undefined ? { thinkingLevel: config.thinkingLevel } : {}),
    signal,
    onRetry: (retry) => {
      callerRetry?.(retry);
      void emit({ type: "provider_retry", ...retry, scope: "request" });
    },
  });

  let started = false;
  for await (const event of stream) {
    if (event.type === "start") {
      started = true;
      await emit({ type: "message_start", message: { ...event.partial } });
      continue;
    }
    if (event.type === "done" || event.type === "error") break;
    if (event.type === "websearch_start" || event.type === "websearch_end") {
      await emit({
        type: event.type === "websearch_start" ? "web_search_start" : "web_search_end",
        search: event.webSearch,
      });
      continue;
    }
    const delta = providerDelta(event);
    if (delta) {
      await emit({ type: "message_update", message: { ...event.partial }, delta });
    }
  }

  const final = await stream.result();
  if (!started) await emit({ type: "message_start", message: { ...final } });
  await emit({ type: "message_end", message: final });
  return { message: final, messages };
}

interface ToolBatch {
  results: ToolResultMessage[];
  loopKeys?: Map<string, string>;
  terminate: boolean;
  directResponse?: string;
}

function resultMessage(
  call: ToolCallContent,
  result: ToolResult,
  isError: boolean,
): ToolResultMessage {
  return {
    role: "toolResult",
    toolCallId: call.id,
    toolName: call.name,
    content: result.content ?? [],
    ...(result.details !== undefined ? { details: result.details } : {}),
    ...(result.usage !== undefined ? { usage: result.usage } : {}),
    ...(result.retention !== undefined ? { retention: result.retention } : {}),
    isError,
    timestamp: Date.now(),
  };
}

async function emitResult(message: ToolResultMessage, emit: EventSink): Promise<void> {
  await emit({ type: "tool_execution_end", toolCallId: message.toolCallId, result: message });
  await emit({ type: "message_start", message });
  await emit({ type: "message_end", message });
}

async function failTruncatedCalls(calls: ToolCallContent[], emit: EventSink): Promise<ToolBatch> {
  const results: ToolResultMessage[] = [];
  for (const call of calls) {
    await emit({
      type: "tool_execution_start",
      toolCallId: call.id,
      toolName: call.name,
      args: call.arguments,
    });
    const message = resultMessage(
      call,
      errorResult(
        `Tool call "${call.name}" was not executed: the response hit the output token limit, so its arguments may be truncated. Re-issue the tool call with complete arguments.`,
      ),
      true,
    );
    await emitResult(message, emit);
    results.push(message);
  }
  return { results, terminate: false };
}

async function skipCalls(
  calls: ToolCallContent[],
  why: string,
  emit: EventSink,
): Promise<ToolResultMessage[]> {
  const results: ToolResultMessage[] = [];
  for (const call of calls) {
    await emit({
      type: "tool_execution_start",
      toolCallId: call.id,
      toolName: call.name,
      args: call.arguments,
    });
    const message = resultMessage(
      call,
      errorResult(`Tool call "${call.name}" was not executed because ${why}`),
      true,
    );
    await emitResult(message, emit);
    results.push(message);
  }
  return results;
}

interface Prepared {
  call: ToolCallContent;
  tool: AnyTool;
  args: Record<string, unknown>;
}

type Preparation =
  | { kind: "prepared"; prepared: Prepared }
  | { kind: "immediate"; result: ToolResult };

async function prepareCall(
  call: ToolCallContent,
  assistantMessage: AssistantMessage,
  context: AgentContext,
  config: LoopConfig,
  signal: AbortSignal,
): Promise<Preparation> {
  const tool = context.tools?.find((t) => t.name === call.name);
  if (!tool) return { kind: "immediate", result: errorResult(`Tool ${call.name} not found`) };

  try {
    let args = call.arguments;
    const directive = await config.beforeToolCall?.(
      { assistantMessage, toolCall: call, args, context },
      signal,
    );
    if (signal.aborted) return { kind: "immediate", result: errorResult("Operation aborted") };
    if (directive?.block) {
      return {
        kind: "immediate",
        result: {
          ...errorResult(directive.reason || "Tool execution was blocked"),
          details: { blocked: directive.denied ? "denied" : "blocked" },
        },
      };
    }
    if (directive?.rewrittenArgs) args = directive.rewrittenArgs;
    return { kind: "prepared", prepared: { call, tool, args } };
  } catch (error) {
    return {
      kind: "immediate",
      result: errorResult(error instanceof Error ? error.message : String(error)),
    };
  }
}

async function runPrepared(
  prepared: Prepared,
  assistantMessage: AssistantMessage,
  context: AgentContext,
  config: LoopConfig,
  emit: EventSink,
  signal: AbortSignal,
): Promise<{ result: ToolResult; isError: boolean; backgrounded: boolean }> {
  let result: ToolResult;
  let isError: boolean;
  let updateChain = Promise.resolve();
  const background =
    config.backgroundCalls && canBackground(prepared.tool, prepared.args)
      ? new AbortController()
      : undefined;
  if (background) config.backgroundCalls?.set(prepared.call.id, background);
  try {
    result = await prepared.tool.execute(
      prepared.call.id,
      prepared.args,
      signal,
      (partial, details) => {
        updateChain = updateChain.then(() =>
          emit({
            type: "tool_execution_update",
            toolCallId: prepared.call.id,
            partial,
            ...(details !== undefined ? { details } : {}),
          }),
        );
      },
      background?.signal,
      {
        model: `${config.model.provider}/${config.model.id}`,
        acceptsImages: acceptsImages(config.model),
      },
    );
    await updateChain;
    isError = result.isError === true;
  } catch (error) {
    result = errorResult(error instanceof Error ? error.message : String(error));
    isError = true;
  } finally {
    if (background) config.backgroundCalls?.delete(prepared.call.id);
  }

  if (config.afterToolCall) {
    try {
      const rewritten = await config.afterToolCall(
        {
          assistantMessage,
          toolCall: prepared.call,
          args: prepared.args,
          context,
          result,
          isError,
        },
        signal,
      );
      if (rewritten) {
        result = rewritten;
        isError = rewritten.isError ?? isError;
      }
    } catch (error) {
      result = errorResult(error instanceof Error ? error.message : String(error));
      isError = true;
    }
  }
  return { result, isError, backgrounded: background?.signal.aborted === true };
}

// Consecutive concurrency-safe calls run in parallel (capped); anything else
// serializes. Order of results always matches order of calls.
async function executeCalls(
  calls: ToolCallContent[],
  assistantMessage: AssistantMessage,
  context: AgentContext,
  config: LoopConfig,
  emit: EventSink,
  signal: AbortSignal,
): Promise<ToolBatch> {
  const results: ToolResultMessage[] = [];
  const loopKeys = new Map<string, string>();
  const terminateFlags: boolean[] = [];
  let directResponse: string | undefined;
  const endedEarly = new Set<string>();
  const emitEnded = async (message: ToolResultMessage) => {
    if (endedEarly.has(message.toolCallId)) {
      await emit({ type: "message_start", message });
      await emit({ type: "message_end", message });
    } else await emitResult(message, emit);
  };

  // `endNow` reports the call's end as soon as it settles; its message still
  // joins the transcript in call order.
  const runOne = async (call: ToolCallContent, endNow = false): Promise<ToolResultMessage> => {
    const tool = context.tools?.find((t) => t.name === call.name);
    await emit({
      type: "tool_execution_start",
      toolCallId: call.id,
      toolName: call.name,
      args: call.arguments,
      ...(config.backgroundCalls && tool && canBackground(tool, call.arguments)
        ? { backgroundable: true as const }
        : {}),
    });
    const preparation: Preparation =
      endNow && signal.aborted
        ? {
            kind: "immediate",
            result: errorResult(`Tool call "${call.name}" was not executed because ${INTERRUPTED}`),
          }
        : await prepareCall(call, assistantMessage, context, config, signal);
    const outcome =
      preparation.kind === "immediate"
        ? { result: preparation.result, isError: true, backgrounded: false }
        : await runPrepared(preparation.prepared, assistantMessage, context, config, emit, signal);
    terminateFlags.push(outcome.result.terminate === true);
    if (outcome.result.loopKey !== undefined) loopKeys.set(call.id, outcome.result.loopKey);
    directResponse ??= outcome.result.directResponse;
    const message = resultMessage(call, outcome.result, outcome.isError);
    // A call moved to the background reports its end now, not when its batch does.
    if (outcome.backgrounded || endNow) {
      await emit({ type: "tool_execution_end", toolCallId: call.id, result: message });
      endedEarly.add(call.id);
    }
    return message;
  };

  let i = 0;
  while (i < calls.length) {
    const call = calls[i] as ToolCallContent;
    const tool = context.tools?.find((t) => t.name === call.name);
    const safe = tool ? concurrencySafe(tool, call.arguments) : false;

    if (!safe) {
      const message = await runOne(call);
      await emitEnded(message);
      results.push(message);
      i++;
      if (signal.aborted) break;
      continue;
    }

    // The run of consecutive safe calls shares a pool: a slot frees as soon as
    // its call settles, rather than when a fixed window of calls does.
    const batch: ToolCallContent[] = [];
    while (i < calls.length) {
      const next = calls[i] as ToolCallContent;
      const nextTool = context.tools?.find((t) => t.name === next.name);
      if (!nextTool || !concurrencySafe(nextTool, next.arguments)) break;
      batch.push(next);
      i++;
    }
    const settled: ToolResultMessage[] = [];
    let cursor = 0;
    const worker = async () => {
      for (;;) {
        const index = cursor++;
        const next = batch[index];
        if (!next) return;
        settled[index] = await runOne(next, true);
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(PARALLEL_LIMIT, batch.length) }, () => worker()),
    );
    for (const message of settled) {
      await emitEnded(message);
      results.push(message);
    }
    if (signal.aborted) break;
  }

  // Every call gets a result, run or not: providers reject a transcript that
  // holds a tool call without one.
  if (i < calls.length) results.push(...(await skipCalls(calls.slice(i), INTERRUPTED, emit)));

  return {
    results,
    loopKeys,
    terminate: terminateFlags.length > 0 && terminateFlags.every(Boolean),
    ...(directResponse !== undefined ? { directResponse } : {}),
  };
}

export type { ToolResultContent };
