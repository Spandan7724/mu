import { claudeAtLeast, claudeVersion, isClaude } from "../claude.ts";
import { classifyStreamError } from "../errors.ts";
import { StreamingToolArgs } from "../json.ts";
import { usesCacheBreakpoints } from "../provider-config.ts";
import { withRetries } from "../retry.ts";
import { iterateSse } from "../sse.ts";
import type { AssistantStream } from "../stream.ts";
import { MODEL_DEFAULT_THINKING, THINKING_BUDGETS } from "../thinking.ts";
import type {
  AiMessage,
  AssistantContent,
  LlmContext,
  ModelInfo,
  Provider,
  StopReason,
  StreamOpts,
  ThinkingLevel,
  ToolResultContent,
  UserContent,
} from "../types.ts";
import { isOpenCode } from "./opencode.ts";
import {
  apiPath,
  credentialBaseUrl,
  credentialHeaders,
  resolveProviderCredential,
} from "./request.ts";
import { driveStream, postSse, updateCost } from "./shared.ts";

const API_VERSION = "2023-06-01";

const CACHE_CONTROL = { type: "ephemeral" } as const;

const THINKING_BINDING_BETA = "thinking-binding-controls-2026-08-01";

// Hosts that pass the binding setting and its beta header through to Claude.
const BINDING_PROVIDERS: ReadonlySet<string> = new Set([
  "amazon-bedrock",
  "anthropic",
  "cloudflare-ai-gateway",
  "github-copilot",
  "opencode",
  "opencode-go",
]);

// Claude 5.1 and later sign each thinking block over everything before it, and refuse a
// conversation in which that changed.
function bindsThinking(model: ModelInfo): boolean {
  return BINDING_PROVIDERS.has(model.provider) && claudeAtLeast(model.id, 5, 1);
}

// Claude before 4.6 takes a token budget and refuses adaptive thinking.
function takesBudget(model: ModelInfo): boolean {
  return (
    model.thinkingMode === "budget" ||
    (claudeVersion(model.id) !== undefined && !claudeAtLeast(model.id, 4, 6))
  );
}

function thinkingOff(level: ThinkingLevel | undefined): boolean {
  return level === "off" || level === "none";
}

type Json = Record<string, unknown>;

function convertUserBlocks(content: (UserContent | ToolResultContent)[]): Json[] {
  return content
    .filter((block) => block.type !== "text" || block.text.trim().length > 0)
    .map((block) =>
      block.type === "text"
        ? { type: "text", text: block.text }
        : {
            type: "image",
            source: { type: "base64", media_type: block.mimeType, data: block.data },
          },
    );
}

function convertAssistantBlocks(content: AssistantContent[], unsignedThinking: boolean): Json[] {
  const blocks: Json[] = [];
  for (const block of content) {
    if (block.type === "text") {
      if (block.text.trim().length === 0) continue;
      blocks.push({ type: "text", text: block.text });
    } else if (block.type === "thinking") {
      if (block.redacted) {
        blocks.push({ type: "redacted_thinking", data: block.signature ?? "" });
      } else if (block.signature) {
        blocks.push({ type: "thinking", thinking: block.thinking, signature: block.signature });
      } else if (block.thinking.trim().length > 0 && unsignedThinking) {
        blocks.push({ type: "thinking", thinking: block.thinking, signature: "" });
      } else if (block.thinking.trim().length > 0) {
        // Unsigned thinking (e.g. from an aborted stream) is replayed as text.
        blocks.push({ type: "text", text: block.thinking });
      }
    } else if (block.type === "toolCall") {
      blocks.push({
        type: "tool_use",
        id: block.id,
        name: block.name,
        input: block.arguments ?? {},
      });
    }
  }
  return blocks;
}

// Claude drops thinking another Claude model signed, but refuses a request that carries
// another maker's signature.
function withoutForeignSignatures(content: AssistantContent[]): AssistantContent[] {
  return content.flatMap((block) => {
    if (block.type !== "thinking" || block.signature === undefined) return [block];
    if (block.redacted) return [];
    const { signature: _signature, ...unsigned } = block;
    return [unsigned];
  });
}

function convertMessages(
  model: ModelInfo,
  messages: AiMessage[],
  cacheControl: boolean,
  replayThinking: boolean,
): Json[] {
  // OpenCode's other makers' models (Qwen, MiniMax) send thinking unsigned and take it back that way.
  const unsignedThinking = isOpenCode(model.provider) && !isClaude(model.id);
  const out: Json[] = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i] as AiMessage;
    if (msg.role === "user") {
      const blocks = convertUserBlocks(msg.content);
      if (blocks.length > 0) out.push({ role: "user", content: blocks });
    } else if (msg.role === "assistant") {
      const own =
        isClaude(model.id) && !isClaude(msg.model)
          ? withoutForeignSignatures(msg.content)
          : msg.content;
      const content = replayThinking ? own : own.filter((block) => block.type !== "thinking");
      const blocks = convertAssistantBlocks(content, unsignedThinking);
      if (blocks.length > 0) out.push({ role: "assistant", content: blocks });
    } else {
      // Group consecutive tool results into one user message.
      const results: Json[] = [];
      while (i < messages.length) {
        const m = messages[i];
        if (!m || m.role !== "toolResult") break;
        results.push({
          type: "tool_result",
          tool_use_id: m.toolCallId,
          content: convertUserBlocks(m.content),
          is_error: m.isError,
        });
        i++;
      }
      i--;
      out.push({ role: "user", content: results });
    }
  }
  // Breakpoints on the last two user turns: the newest writes this request's
  // prefix, the one before it is where the previous request wrote. Reading it
  // back does not then depend on how many blocks the turn between them added.
  if (cacheControl && out[out.length - 1]?.role === "user") {
    let marked = 0;
    for (let i = out.length - 1; i >= 0 && marked < 2; i--) {
      const message = out[i] as Json;
      if (message.role !== "user") continue;
      const content = message.content as Json[];
      const lastBlock = content[content.length - 1];
      if (!lastBlock) continue;
      lastBlock.cache_control = CACHE_CONTROL;
      marked++;
    }
  }
  return out;
}

function buildThinking(model: ModelInfo, level: ThinkingLevel | undefined, body: Json): void {
  // Compaction and cleared tool results change what came before a kept thinking block.
  const binding = bindsThinking(model)
    ? { block_binding: { prefix_mismatch_behavior: "drop_block" } }
    : undefined;
  if (!model.thinking || level === undefined) {
    // These models think even when a request does not ask for it.
    if (binding) body.thinking = { type: "adaptive", ...binding };
    return;
  }
  if (thinkingOff(level)) {
    body.thinking = { type: "disabled" };
    return;
  }
  if (takesBudget(model)) {
    if (level === MODEL_DEFAULT_THINKING) return;
    body.thinking = {
      type: "enabled",
      budget_tokens: THINKING_BUDGETS[level] ?? 8192,
      display: "summarized",
    };
    return;
  }
  body.thinking = { type: "adaptive", display: "summarized", ...binding };
  if (level !== MODEL_DEFAULT_THINKING) body.output_config = { effort: level };
}

function buildBody(model: ModelInfo, ctx: LlmContext, opts?: StreamOpts): Json {
  const cacheControl = usesCacheBreakpoints(model);
  const body: Json = {
    model: model.id,
    max_tokens: opts?.maxTokens ?? model.maxOutput,
    // The binding setting is refused while thinking is off, so changed blocks cannot be
    // dropped by the API then and none are sent.
    messages: convertMessages(
      model,
      ctx.messages,
      cacheControl,
      !(bindsThinking(model) && thinkingOff(opts?.thinkingLevel)),
    ),
    stream: true,
  };

  if (ctx.systemPrompt && ctx.systemPrompt.length > 0) {
    const lastStatic = ctx.systemPrompt.reduce(
      (acc, section, i) => (section.dynamic ? acc : i),
      -1,
    );
    body.system = ctx.systemPrompt.map((section, i) => ({
      type: "text",
      text: section.text,
      // Cache breakpoint at the static→dynamic boundary.
      ...(cacheControl && i === lastStatic ? { cache_control: CACHE_CONTROL } : {}),
    }));
  }

  if (ctx.tools && ctx.tools.length > 0) {
    body.tools = ctx.tools.map((tool, i) => ({
      name: tool.name,
      description: tool.description,
      input_schema: tool.inputSchema,
      ...(cacheControl && i === (ctx.tools?.length ?? 0) - 1
        ? { cache_control: CACHE_CONTROL }
        : {}),
    }));
  }

  if (opts?.temperature !== undefined) body.temperature = opts.temperature;
  buildThinking(model, opts?.thinkingLevel, body);
  return body;
}

function mapStopReason(reason: string): { stopReason: StopReason; errorMessage?: string } {
  switch (reason) {
    case "end_turn":
    case "stop_sequence":
    case "pause_turn":
      return { stopReason: "end" };
    case "max_tokens":
      return { stopReason: "length" };
    case "tool_use":
      return { stopReason: "toolUse" };
    case "refusal":
      return { stopReason: "error", errorMessage: "The model refused to complete the request" };
    case "model_context_window_exceeded":
      return { stopReason: "error", errorMessage: "Context window exceeded" };
    default:
      return { stopReason: "end" };
  }
}

// A caller can ask for betas of its own, under any header casing.
function addBeta(headers: Record<string, string>, beta: string): void {
  const name =
    Object.keys(headers).find((key) => key.toLowerCase() === "anthropic-beta") ?? "anthropic-beta";
  const asked = (headers[name] ?? "").split(",").map((value) => value.trim());
  headers[name] = [...new Set([...asked, beta])].filter(Boolean).join(",");
}

interface BlockState {
  contentIndex: number;
  args: StreamingToolArgs;
}

export function streamAnthropic(
  model: ModelInfo,
  ctx: LlmContext,
  opts?: StreamOpts,
): AssistantStream {
  return driveStream(model, opts, async (stream, output) => {
    const body = buildBody(model, ctx, opts);
    const response = await withRetries(
      async () => {
        const credential = await resolveProviderCredential(model, opts);
        const baseUrl = credentialBaseUrl(model, credential, opts);
        const headers: Record<string, string> = {
          "anthropic-version": API_VERSION,
          ...credentialHeaders(model, credential),
          ...opts?.headers,
        };
        if ((body.thinking as Json | undefined)?.block_binding) {
          addBeta(headers, THINKING_BINDING_BETA);
        }
        return postSse(apiPath(baseUrl, "/v1/messages"), headers, body, opts);
      },
      {
        ...(opts?.maxRetries !== undefined ? { maxRetries: opts.maxRetries } : {}),
        ...(opts?.signal ? { signal: opts.signal } : {}),
        ...(opts?.onRetry ? { onRetry: opts.onRetry } : {}),
      },
    );

    stream.push({ type: "start", partial: output });
    const blocks = new Map<number, BlockState>();
    const responseBody = response.body as ReadableStream<Uint8Array>;

    for await (const sse of iterateSse(
      responseBody,
      opts?.signal,
      opts?.idleTimeoutMs,
      opts?.replyTimeoutMs,
    )) {
      if (sse.event === "error") throw classifyStreamError(sse.data, sse.data);
      if (!sse.data) continue;
      const event = JSON.parse(sse.data) as Json;
      const type = event.type as string;

      if (type === "message_start") {
        const usage = (event.message as Json | undefined)?.usage as Json | undefined;
        if (usage) {
          output.usage.inputTokens = (usage.input_tokens as number) ?? 0;
          output.usage.outputTokens = (usage.output_tokens as number) ?? 0;
          output.usage.cacheReadTokens = (usage.cache_read_input_tokens as number) ?? 0;
          output.usage.cacheWriteTokens = (usage.cache_creation_input_tokens as number) ?? 0;
          updateCost(model, output);
        }
      } else if (type === "content_block_start") {
        const apiIndex = event.index as number;
        const blockDef = event.content_block as Json;
        const contentIndex = output.content.length;
        blocks.set(apiIndex, { contentIndex, args: new StreamingToolArgs() });
        const kind = blockDef.type as string;
        if (kind === "text") {
          output.content.push({ type: "text", text: "" });
          stream.push({ type: "text_start", contentIndex, partial: output });
        } else if (kind === "thinking") {
          output.content.push({ type: "thinking", thinking: "", signature: "" });
          stream.push({ type: "thinking_start", contentIndex, partial: output });
        } else if (kind === "redacted_thinking") {
          output.content.push({
            type: "thinking",
            thinking: "[reasoning redacted]",
            signature: (blockDef.data as string) ?? "",
            redacted: true,
          });
          stream.push({ type: "thinking_start", contentIndex, partial: output });
        } else if (kind === "tool_use") {
          output.content.push({
            type: "toolCall",
            id: blockDef.id as string,
            name: blockDef.name as string,
            arguments: (blockDef.input as Record<string, unknown>) ?? {},
          });
          stream.push({ type: "toolcall_start", contentIndex, partial: output });
        } else {
          blocks.delete(apiIndex);
        }
      } else if (type === "content_block_delta") {
        const state = blocks.get(event.index as number);
        if (!state) continue;
        const block = output.content[state.contentIndex];
        const delta = event.delta as Json;
        const deltaType = delta.type as string;
        if (deltaType === "text_delta" && block?.type === "text") {
          block.text += delta.text as string;
          stream.push({
            type: "text_delta",
            contentIndex: state.contentIndex,
            delta: delta.text as string,
            partial: output,
          });
        } else if (deltaType === "thinking_delta" && block?.type === "thinking") {
          block.thinking += delta.thinking as string;
          stream.push({
            type: "thinking_delta",
            contentIndex: state.contentIndex,
            delta: delta.thinking as string,
            partial: output,
          });
        } else if (deltaType === "input_json_delta" && block?.type === "toolCall") {
          block.arguments = state.args.append(delta.partial_json as string);
          stream.push({
            type: "toolcall_delta",
            contentIndex: state.contentIndex,
            delta: delta.partial_json as string,
            partial: output,
          });
        } else if (deltaType === "signature_delta" && block?.type === "thinking") {
          block.signature = (block.signature ?? "") + (delta.signature as string);
        }
      } else if (type === "content_block_stop") {
        const state = blocks.get(event.index as number);
        if (!state) continue;
        const block = output.content[state.contentIndex];
        if (block?.type === "text") {
          stream.push({
            type: "text_end",
            contentIndex: state.contentIndex,
            content: block.text,
            partial: output,
          });
        } else if (block?.type === "thinking") {
          stream.push({
            type: "thinking_end",
            contentIndex: state.contentIndex,
            content: block.thinking,
            partial: output,
          });
        } else if (block?.type === "toolCall") {
          block.arguments = state.args.finish();
          stream.push({
            type: "toolcall_end",
            contentIndex: state.contentIndex,
            toolCall: block,
            partial: output,
          });
        }
      } else if (type === "message_delta") {
        const delta = event.delta as Json | undefined;
        if (delta?.stop_reason) {
          const mapped = mapStopReason(delta.stop_reason as string);
          output.stopReason = mapped.stopReason;
          if (mapped.errorMessage) output.errorMessage = mapped.errorMessage;
        }
        const usage = event.usage as Json | undefined;
        if (usage) {
          if (usage.input_tokens != null) output.usage.inputTokens = usage.input_tokens as number;
          if (usage.output_tokens != null) {
            output.usage.outputTokens = usage.output_tokens as number;
          }
          if (usage.cache_read_input_tokens != null) {
            output.usage.cacheReadTokens = usage.cache_read_input_tokens as number;
          }
          if (usage.cache_creation_input_tokens != null) {
            output.usage.cacheWriteTokens = usage.cache_creation_input_tokens as number;
          }
          updateCost(model, output, usage);
        }
      }
    }
  });
}

export const anthropic: Provider = { id: "anthropic", stream: streamAnthropic };
