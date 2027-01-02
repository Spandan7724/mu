import { classifyHttpError, classifyStreamError } from "../errors.ts";
import { StreamingToolArgs } from "../json.ts";
import { withRetries } from "../retry.ts";
import { iterateSse } from "../sse.ts";
import type { AssistantStream } from "../stream.ts";
import { MODEL_DEFAULT_THINKING } from "../thinking.ts";
import type {
  AiMessage,
  Credential,
  HostedWebSearchToolSpec,
  LlmContext,
  ModelInfo,
  Provider,
  ProviderModelDiscoveryOptions,
  StreamOpts,
  WebSearchAction,
  WebSearchCitation,
  WebSearchContent,
} from "../types.ts";
import { CitationMarkupFilter } from "./citation-markup.ts";
import {
  apiPath,
  credentialBaseUrl,
  credentialHeaders,
  resolveProviderCredential,
} from "./request.ts";
import { driveStream, postSse, updateCost } from "./shared.ts";

const CODEX_BASE_URL = "https://chatgpt.com/backend-api/codex";
// ChatGPT gates each plan model on a minimum Codex CLI release, so discovery must
// report a Codex version, never mu's own. The floor is the last release verified
// against mu; the latest published release lifts it as OpenAI raises the gates.
export const CODEX_CLIENT_VERSION_FLOOR = "0.180.0";
const CODEX_RELEASE_URL = "https://registry.npmjs.org/@openai/codex/latest";
const CODEX_RELEASE_TIMEOUT_MS = 5_000;
const MAX_OPENAI_CACHE_KEY_LENGTH = 64;
const DEFAULT_CODEX_MAX_OUTPUT = 128_000;
const ZERO_PRICING = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

type Json = Record<string, unknown>;

function cacheKey(value: string | undefined): string | undefined {
  const normalized = value?.trim();
  return normalized ? normalized.slice(0, MAX_OPENAI_CACHE_KEY_LENGTH) : undefined;
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

// Codex lists "ultra" as a client-side alias that also enables proactive
// multi-agent work; the Responses API rejects it, and mu has no such mode.
function reasoningEffort(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && value !== "ultra" ? value : undefined;
}

function codexModelInfo(
  value: unknown,
  currentModels: readonly ModelInfo[],
): (ModelInfo & { priority: number }) | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const model = value as Json;
  if (
    typeof model.slug !== "string" ||
    model.slug.length === 0 ||
    model.supported_in_api === false ||
    (typeof model.visibility === "string" && model.visibility !== "list")
  ) {
    return undefined;
  }
  const fallback = currentModels.find(
    (candidate) => candidate.provider === "openai-codex" && candidate.id === model.slug,
  );
  const contextWindow =
    positiveNumber(model.context_window) ??
    positiveNumber(model.max_context_window) ??
    fallback?.contextWindow;
  if (!contextWindow) return undefined;
  const inputModalities = Array.isArray(model.input_modalities)
    ? model.input_modalities.filter((item): item is string => typeof item === "string")
    : [];
  const modalities: ModelInfo["modalities"] = ["text"];
  if (inputModalities.includes("image") || fallback?.modalities.includes("image")) {
    modalities.push("image");
  }
  const reasoningLevels = Array.isArray(model.supported_reasoning_levels)
    ? model.supported_reasoning_levels
        .map((level) =>
          typeof level === "object" && level !== null
            ? reasoningEffort((level as Json).effort)
            : undefined,
        )
        .filter((level): level is string => level !== undefined)
    : [];
  const fallbackLevels = fallback?.thinkingLevels?.filter((level) => level !== "ultra");
  const levels = reasoningLevels.length > 0 ? reasoningLevels : fallbackLevels;
  const defaultCandidate =
    reasoningEffort(model.default_reasoning_level) ?? fallback?.defaultThinkingLevel;
  const defaultLevel =
    defaultCandidate && (!levels || levels.includes(defaultCandidate))
      ? defaultCandidate
      : undefined;
  return {
    provider: "openai-codex",
    id: model.slug,
    ...(typeof model.display_name === "string" ? { name: model.display_name } : {}),
    contextWindow,
    maxOutput: fallback?.maxOutput ?? DEFAULT_CODEX_MAX_OUTPUT,
    modalities,
    ...(levels?.length || defaultLevel || fallback?.thinking ? { thinking: true } : {}),
    ...(levels && levels.length > 0 ? { thinkingLevels: levels } : {}),
    ...(defaultLevel ? { defaultThinkingLevel: defaultLevel } : {}),
    pricing: fallback?.pricing ?? ZERO_PRICING,
    priority: finiteNumber(model.priority) ?? Number.MAX_SAFE_INTEGER,
  };
}

function releaseVersion(value: unknown): number[] | undefined {
  const match = typeof value === "string" ? /^(\d+)\.(\d+)\.(\d+)/.exec(value) : null;
  return match ? match.slice(1).map(Number) : undefined;
}

function newerRelease(left: number[], right: number[]): boolean {
  for (let index = 0; index < 3; index++) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return difference > 0;
  }
  return false;
}

export async function codexClientVersion(
  options: Omit<ProviderModelDiscoveryOptions, "currentModels">,
): Promise<string> {
  const floor = releaseVersion(CODEX_CLIENT_VERSION_FLOOR) ?? [];
  const saved = releaseVersion(options.codexClientVersion);
  const minimum = saved && newerRelease(saved, floor) ? saved : floor;
  try {
    const timeout = AbortSignal.timeout(CODEX_RELEASE_TIMEOUT_MS);
    const response = await (options.fetch ?? fetch)(CODEX_RELEASE_URL, {
      headers: { accept: "application/json" },
      signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
    });
    if (!response.ok) throw new Error("release unavailable");
    const payload: unknown = await response.json();
    const latest = releaseVersion(
      typeof payload === "object" && payload !== null ? (payload as Json).version : undefined,
    );
    if (!latest) throw new Error("invalid release");
    return (newerRelease(latest, minimum) ? latest : minimum).join(".");
  } catch {
    options.signal?.throwIfAborted();
    if (!saved && options.hasCachedModels) {
      throw new Error("Codex version lookup failed; keeping cached ChatGPT models");
    }
    options.onWarning?.(
      `Codex version lookup failed; using ${saved ? "cached" : "bundled"} client ${minimum.join(".")}`,
    );
    return minimum.join(".");
  }
}

export async function discoverOpenAICodexModels(
  options: ProviderModelDiscoveryOptions,
): Promise<ModelInfo[] | undefined> {
  const credential = await options.getCredentials?.();
  if (!credential || credential.type !== "oauth" || !credential.accountId) return undefined;

  const url = new URL(`${CODEX_BASE_URL}/models`);
  const clientVersion = await codexClientVersion(options);
  url.searchParams.set("client_version", clientVersion);
  const response = await (options.fetch ?? fetch)(url, {
    headers: {
      accept: "application/json",
      authorization: `Bearer ${credential.accessToken}`,
      "chatgpt-account-id": credential.accountId,
      ...credential.headers,
    },
    ...(options.signal ? { signal: options.signal } : {}),
  });
  if (!response.ok) {
    throw classifyHttpError(response.status, await response.text(), response.headers);
  }
  const payload: unknown = await response.json();
  if (typeof payload !== "object" || payload === null || !Array.isArray((payload as Json).models)) {
    throw new Error("Could not discover ChatGPT models: invalid catalog response");
  }
  const catalogModels = (payload as { models: unknown[] }).models;
  if (catalogModels.length === 0) {
    throw new Error(
      `Could not discover ChatGPT models: catalog returned no models for Codex client ${clientVersion}`,
    );
  }
  const discovered = catalogModels
    .map((model) => codexModelInfo(model, options.currentModels))
    .filter((model): model is ModelInfo & { priority: number } => model !== undefined)
    .sort((left, right) => left.priority - right.priority)
    .map(({ priority: _priority, ...model }) => model);
  if (discovered.length === 0) {
    throw new Error("Could not discover ChatGPT models: catalog contained no compatible models");
  }
  options.onCodexClientVersion?.(clientVersion);
  return discovered;
}

function resolveAuthMode(
  credential: Credential,
  opts?: StreamOpts,
  model?: ModelInfo,
): { url: string; headers: Record<string, string> } {
  if (model?.provider === "openai-codex") {
    if (credential.type !== "oauth" || !credential.accountId) {
      throw new Error("OpenAI Codex requires a ChatGPT account credential");
    }
    const base = (opts?.baseUrl ?? CODEX_BASE_URL).replace(/\/+$/, "");
    const sessionId = cacheKey(opts?.sessionId);
    return {
      url: `${base}/responses`,
      headers: {
        authorization: `Bearer ${credential.accessToken}`,
        "chatgpt-account-id": credential.accountId,
        ...credential.headers,
        "openai-beta": "responses=experimental",
        ...(sessionId
          ? {
              "session-id": sessionId,
              "x-client-request-id": sessionId,
            }
          : {}),
      },
    };
  }
  if (!model) throw new Error("A model is required");
  const base = credentialBaseUrl(model, credential, opts);
  return {
    url: apiPath(base, "/responses"),
    headers: credentialHeaders(model, credential),
  };
}

interface ReasoningSignature {
  id: string;
  encrypted_content?: string;
}

function convertInput(messages: AiMessage[]): Json[] {
  const items: Json[] = [];
  for (const msg of messages) {
    if (msg.role === "user") {
      items.push({
        role: "user",
        content: msg.content.map((block) =>
          block.type === "text"
            ? { type: "input_text", text: block.text }
            : { type: "input_image", image_url: `data:${block.mimeType};base64,${block.data}` },
        ),
      });
    } else if (msg.role === "assistant") {
      for (const block of msg.content) {
        if (block.type === "text") {
          if (block.text.trim().length === 0) continue;
          items.push({ role: "assistant", content: [{ type: "output_text", text: block.text }] });
        } else if (block.type === "thinking") {
          if (!block.signature) continue;
          try {
            const sig = JSON.parse(block.signature) as ReasoningSignature;
            items.push({
              type: "reasoning",
              id: sig.id,
              summary: [],
              ...(sig.encrypted_content ? { encrypted_content: sig.encrypted_content } : {}),
            });
          } catch {
            // Unparseable signature: drop the reasoning item.
          }
        } else if (block.type === "toolCall") {
          items.push({
            type: "function_call",
            call_id: block.id,
            name: block.name,
            arguments: JSON.stringify(block.arguments ?? {}),
          });
        } else {
          items.push({
            type: "web_search_call",
            id: block.id,
            ...(block.status ? { status: block.status } : {}),
            ...(block.action ? { action: webSearchActionToWire(block.action) } : {}),
          });
        }
      }
    } else {
      const output = msg.content.every((block) => block.type === "text")
        ? msg.content.map((block) => block.text).join("\n")
        : msg.content.map((block) =>
            block.type === "text"
              ? { type: "input_text", text: block.text }
              : {
                  type: "input_image",
                  image_url: `data:${block.mimeType};base64,${block.data}`,
                },
          );
      items.push({ type: "function_call_output", call_id: msg.toolCallId, output });
    }
  }
  return items;
}

function webSearchActionToWire(action: WebSearchAction): Json {
  if (action.type === "openPage") {
    return { type: "open_page", ...(action.url ? { url: action.url } : {}) };
  }
  if (action.type === "findInPage") {
    return {
      type: "find_in_page",
      ...(action.url ? { url: action.url } : {}),
      ...(action.pattern ? { pattern: action.pattern } : {}),
    };
  }
  if (action.type === "search") {
    return {
      type: "search",
      ...(action.query ? { query: action.query } : {}),
      ...(action.queries ? { queries: action.queries } : {}),
    };
  }
  return { type: "other" };
}

function webSearchActionFromWire(value: unknown): WebSearchAction | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const action = value as Json;
  if (action.type === "search") {
    return {
      type: "search",
      ...(typeof action.query === "string" ? { query: action.query } : {}),
      ...(Array.isArray(action.queries) && action.queries.every((item) => typeof item === "string")
        ? { queries: action.queries as string[] }
        : {}),
    };
  }
  if (action.type === "open_page") {
    return {
      type: "openPage",
      ...(typeof action.url === "string" ? { url: action.url } : {}),
    };
  }
  if (action.type === "find_in_page") {
    return {
      type: "findInPage",
      ...(typeof action.url === "string" ? { url: action.url } : {}),
      ...(typeof action.pattern === "string" ? { pattern: action.pattern } : {}),
    };
  }
  return { type: "other" };
}

function webSearchFromWire(item: Json, fallbackId = "web_search"): WebSearchContent {
  const action = webSearchActionFromWire(item.action);
  return {
    type: "webSearch",
    id: typeof item.id === "string" ? item.id : fallbackId,
    ...(typeof item.status === "string" ? { status: item.status } : {}),
    ...(action ? { action } : {}),
  };
}

function citationsFromMessageItem(item: Json): WebSearchCitation[] {
  if (!Array.isArray(item.content)) return [];
  const citations: WebSearchCitation[] = [];
  for (const content of item.content) {
    if (typeof content !== "object" || content === null || Array.isArray(content)) continue;
    const annotations = (content as Json).annotations;
    if (!Array.isArray(annotations)) continue;
    for (const value of annotations) {
      if (typeof value !== "object" || value === null || Array.isArray(value)) continue;
      const annotation = value as Json;
      if (annotation.type !== "url_citation" || typeof annotation.url !== "string") continue;
      citations.push({
        url: annotation.url,
        ...(typeof annotation.title === "string" ? { title: annotation.title } : {}),
        ...(typeof annotation.start_index === "number"
          ? { startIndex: annotation.start_index }
          : {}),
        ...(typeof annotation.end_index === "number" ? { endIndex: annotation.end_index } : {}),
      });
    }
  }
  return citations;
}

function hostedWebSearchToWire(tool: HostedWebSearchToolSpec): Json {
  return { type: tool.type, external_web_access: true };
}

function buildBody(model: ModelInfo, ctx: LlmContext, opts?: StreamOpts): Json {
  const isCodex = model.provider === "openai-codex";
  const input = convertInput(ctx.messages);
  const body: Json = {
    model: model.id,
    input,
    stream: true,
    store: false,
  };
  if (!isCodex) body.max_output_tokens = opts?.maxTokens ?? model.maxOutput;
  const instructions = ctx.systemPrompt?.map((s) => s.text).join("\n\n");
  if (isCodex) {
    body.instructions = "You are a helpful assistant.";
    // ChatGPT caches the input prefix, including developer messages.
    if (instructions)
      input.unshift({ role: "developer", content: [{ type: "input_text", text: instructions }] });
  } else if (instructions) body.instructions = instructions;
  const tools: Json[] = (ctx.tools ?? []).map((tool) => ({
    type: "function",
    name: tool.name,
    description: tool.description,
    parameters: tool.inputSchema,
    strict: isCodex ? null : false,
  }));
  tools.push(...(ctx.hostedTools ?? []).map(hostedWebSearchToWire));
  if (tools.length > 0) body.tools = tools;
  if (isCodex) {
    body.text = { verbosity: "low" };
    body.include = ["reasoning.encrypted_content"];
    body.tool_choice = "auto";
    body.parallel_tool_calls = true;
  }
  // Requests sharing a key are routed to the same cache, so a session's turns
  // keep finding the prefix its earlier turns wrote.
  if (isCodex || model.provider === "openai") {
    const sessionId = cacheKey(opts?.sessionId);
    if (sessionId) body.prompt_cache_key = sessionId;
  }
  if (opts?.temperature !== undefined) body.temperature = opts.temperature;
  if (model.thinking && opts?.thinkingLevel && opts.thinkingLevel !== "off") {
    body.reasoning = {
      ...(opts.thinkingLevel === MODEL_DEFAULT_THINKING ? {} : { effort: opts.thinkingLevel }),
      summary: "auto",
    };
    if (!isCodex) body.include = ["reasoning.encrypted_content"];
  }
  return body;
}

interface ItemState {
  contentIndex: number;
  kind: "text" | "reasoning" | "function_call" | "web_search";
  args: StreamingToolArgs;
  markup?: CitationMarkupFilter;
}

export function streamOpenAI(
  model: ModelInfo,
  ctx: LlmContext,
  opts?: StreamOpts,
): AssistantStream {
  return driveStream(model, opts, async (stream, output) => {
    const body = buildBody(model, ctx, opts);
    const response = await withRetries(
      async () => {
        const credential = await resolveProviderCredential(model, opts);
        const { url, headers } = resolveAuthMode(credential, opts, model);
        return postSse(url, { ...headers, ...opts?.headers }, body, opts);
      },
      {
        ...(opts?.maxRetries !== undefined ? { maxRetries: opts.maxRetries } : {}),
        ...(opts?.signal ? { signal: opts.signal } : {}),
        ...(opts?.onRetry ? { onRetry: opts.onRetry } : {}),
      },
    );

    stream.push({ type: "start", partial: output });
    const items = new Map<number, ItemState>();
    let sawFunctionCall = false;
    const responseBody = response.body as ReadableStream<Uint8Array>;

    for await (const sse of iterateSse(
      responseBody,
      opts?.signal,
      opts?.idleTimeoutMs,
      opts?.replyTimeoutMs,
    )) {
      if (!sse.data || sse.data === "[DONE]") continue;
      const event = JSON.parse(sse.data) as Json;
      const type = event.type as string;

      if (type === "response.output_item.added") {
        const item = event.item as Json;
        const outputIndex = event.output_index as number;
        const kind = item.type as string;
        const contentIndex = output.content.length;
        if (kind === "message") {
          items.set(outputIndex, {
            contentIndex,
            kind: "text",
            args: new StreamingToolArgs(),
            markup: new CitationMarkupFilter(),
          });
          output.content.push({ type: "text", text: "" });
          stream.push({ type: "text_start", contentIndex, partial: output });
        } else if (kind === "reasoning") {
          items.set(outputIndex, {
            contentIndex,
            kind: "reasoning",
            args: new StreamingToolArgs(),
          });
          output.content.push({
            type: "thinking",
            thinking: "",
            signature: JSON.stringify({ id: item.id as string }),
          });
          stream.push({ type: "thinking_start", contentIndex, partial: output });
        } else if (kind === "function_call") {
          sawFunctionCall = true;
          items.set(outputIndex, {
            contentIndex,
            kind: "function_call",
            args: new StreamingToolArgs(),
          });
          output.content.push({
            type: "toolCall",
            id: (item.call_id as string) ?? (item.id as string),
            name: item.name as string,
            arguments: {},
          });
          stream.push({ type: "toolcall_start", contentIndex, partial: output });
        } else if (kind === "web_search_call") {
          items.set(outputIndex, {
            contentIndex,
            kind: "web_search",
            args: new StreamingToolArgs(),
          });
          const webSearch = webSearchFromWire(item, `web_search_${outputIndex}`);
          output.content.push(webSearch);
          stream.push({
            type: "websearch_start",
            contentIndex,
            webSearch,
            partial: output,
          });
        }
      } else if (type === "response.output_text.delta") {
        const state = items.get(event.output_index as number);
        const block = state && output.content[state.contentIndex];
        if (state && block?.type === "text") {
          const delta = state.markup
            ? state.markup.push(event.delta as string)
            : (event.delta as string);
          if (delta) {
            block.text += delta;
            stream.push({
              type: "text_delta",
              contentIndex: state.contentIndex,
              delta,
              partial: output,
            });
          }
        }
      } else if (type === "response.reasoning_summary_part.added") {
        // Summary parts arrive as separate paragraphs, each led by its own heading.
        const state = items.get(event.output_index as number);
        const block = state && output.content[state.contentIndex];
        if (state && block?.type === "thinking" && (event.summary_index as number) > 0) {
          block.thinking += "\n\n";
          stream.push({
            type: "thinking_delta",
            contentIndex: state.contentIndex,
            delta: "\n\n",
            partial: output,
          });
        }
      } else if (type === "response.reasoning_summary_text.delta") {
        const state = items.get(event.output_index as number);
        const block = state && output.content[state.contentIndex];
        if (state && block?.type === "thinking") {
          block.thinking += event.delta as string;
          stream.push({
            type: "thinking_delta",
            contentIndex: state.contentIndex,
            delta: event.delta as string,
            partial: output,
          });
        }
      } else if (type === "response.function_call_arguments.delta") {
        const state = items.get(event.output_index as number);
        const block = state && output.content[state.contentIndex];
        if (state && block?.type === "toolCall") {
          block.arguments = state.args.append(event.delta as string);
          stream.push({
            type: "toolcall_delta",
            contentIndex: state.contentIndex,
            delta: event.delta as string,
            partial: output,
          });
        }
      } else if (type === "response.output_item.done") {
        const state = items.get(event.output_index as number);
        if (!state) continue;
        const item = event.item as Json;
        const block = output.content[state.contentIndex];
        if (block?.type === "text") {
          state.markup?.flush();
          const citations = citationsFromMessageItem(item).map((citation) => {
            const markup = state.markup;
            if (!markup) return citation;
            return {
              ...citation,
              ...(citation.startIndex !== undefined
                ? { startIndex: markup.mapIndex(citation.startIndex) }
                : {}),
              ...(citation.endIndex !== undefined
                ? { endIndex: markup.mapIndex(citation.endIndex) }
                : {}),
            };
          });
          if (citations.length > 0) block.citations = citations;
          stream.push({
            type: "text_end",
            contentIndex: state.contentIndex,
            content: block.text,
            partial: output,
          });
        } else if (block?.type === "thinking") {
          block.signature = JSON.stringify({
            id: item.id as string,
            ...(item.encrypted_content
              ? { encrypted_content: item.encrypted_content as string }
              : {}),
          } satisfies ReasoningSignature);
          stream.push({
            type: "thinking_end",
            contentIndex: state.contentIndex,
            content: block.thinking,
            partial: output,
          });
        } else if (block?.type === "toolCall") {
          block.arguments = state.args.finish((item.arguments as string) ?? state.args.json);
          stream.push({
            type: "toolcall_end",
            contentIndex: state.contentIndex,
            toolCall: block,
            partial: output,
          });
        } else if (block?.type === "webSearch") {
          const completed = webSearchFromWire(item, block.id);
          output.content[state.contentIndex] = completed;
          stream.push({
            type: "websearch_end",
            contentIndex: state.contentIndex,
            webSearch: completed,
            partial: output,
          });
        }
      } else if (
        type === "response.completed" ||
        type === "response.incomplete" ||
        type === "response.failed"
      ) {
        const resp = event.response as Json;
        const usage = resp.usage as Json | undefined;
        if (usage) {
          const details = usage.input_tokens_details as Json | undefined;
          const cached = (details?.cached_tokens as number) ?? 0;
          const written = (details?.cache_write_tokens as number) ?? 0;
          // Both details are subsets of input_tokens, billed at their own rates.
          output.usage.inputTokens = Math.max(
            0,
            ((usage.input_tokens as number) ?? 0) - cached - written,
          );
          output.usage.cacheReadTokens = cached;
          output.usage.cacheWriteTokens = written;
          output.usage.outputTokens = (usage.output_tokens as number) ?? 0;
          updateCost(model, output, usage);
        }
        if (type === "response.completed") {
          output.stopReason = sawFunctionCall ? "toolUse" : "end";
        } else if (type === "response.incomplete") {
          const reason = (resp.incomplete_details as Json | undefined)?.reason as string;
          output.stopReason = reason === "max_output_tokens" ? "length" : "end";
        } else {
          throw classifyStreamError(resp.error ?? {}, "response failed");
        }
      } else if (type === "error") {
        throw classifyStreamError(event, sse.data);
      }
    }
  });
}

export const openai: Provider = {
  id: "openai",
  capabilities: { hostedWebSearch: true },
  stream: streamOpenAI,
};
export const openaiCodex: Provider = {
  id: "openai-codex",
  capabilities: { hostedWebSearch: true },
  stream: streamOpenAI,
  discoverModels: discoverOpenAICodexModels,
};
