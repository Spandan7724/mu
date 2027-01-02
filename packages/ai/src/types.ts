import type { AiErrorKind } from "./errors.ts";

export interface TextContent {
  type: "text";
  text: string;
  citations?: WebSearchCitation[];
}

export interface WebSearchCitation {
  url: string;
  title?: string;
  startIndex?: number;
  endIndex?: number;
}

export interface ThinkingContent {
  type: "thinking";
  thinking: string;
  // Providers (Anthropic) require thinking blocks preserved + signed across
  // tool-use turns. Must round-trip through session storage.
  signature?: string;
  redacted?: boolean;
}

export interface ImageContent {
  type: "image";
  mimeType: string;
  data: string; // base64
  evictable?: boolean; // compaction evicts these first; default true for tool-result images
}

export interface ToolCallContent {
  type: "toolCall";
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  // Gemini thought signatures must round-trip on function calls.
  signature?: string;
}

export type WebSearchAction =
  | { type: "search"; query?: string; queries?: string[] }
  | { type: "openPage"; url?: string }
  | { type: "findInPage"; url?: string; pattern?: string }
  | { type: "other" };

export interface WebSearchContent {
  type: "webSearch";
  id: string;
  status?: string;
  action?: WebSearchAction;
}

export type UserContent = TextContent | ImageContent;
export type AssistantContent = TextContent | ThinkingContent | ToolCallContent | WebSearchContent;
export type ToolResultContent = TextContent | ImageContent;

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd?: number; // computed from pricing catalog at receive time
}

export type StopReason = "end" | "toolUse" | "length" | "aborted" | "error";

export interface UserMessage {
  role: "user";
  content: UserContent[];
  timestamp: number;
}

export interface AssistantMessage {
  role: "assistant";
  content: AssistantContent[];
  model: string; // "provider/model-id"
  usage: Usage; // ALWAYS present (on error, what had arrived)
  stopReason: StopReason;
  errorMessage?: string;
  // Set with stopReason "error" when the provider failure was classified.
  errorKind?: AiErrorKind;
  retryAfterMs?: number;
  timestamp: number;
}

export interface ToolResultMessage {
  role: "toolResult";
  toolCallId: string;
  toolName: string;
  content: ToolResultContent[]; // model-visible
  details?: unknown; // renderer/session-visible only
  usage?: Usage; // model usage incurred inside the tool (for example, a subagent)
  isError: boolean;
  evicted?: boolean; // microcompaction replaced content with tombstone
  // Only the newest result with this key stays verbatim; older ones become `summary`.
  retention?: { key: string; summary: string };
  timestamp: number;
}

export type AiMessage = UserMessage | AssistantMessage | ToolResultMessage;

// System prompt section. Static sections come first; the Anthropic client
// places a cache breakpoint at the last static section.
export interface PromptSection {
  text: string;
  dynamic?: boolean;
}

export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>; // JSON Schema
}

export interface HostedWebSearchToolSpec {
  type: "web_search";
}

export type HostedToolSpec = HostedWebSearchToolSpec;

export interface LlmContext {
  systemPrompt?: PromptSection[];
  messages: AiMessage[];
  tools?: ToolSpec[];
  hostedTools?: HostedToolSpec[];
}

export interface ModelPricing {
  input: number; // $/Mtok
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export type LlmApi =
  | "anthropic-messages"
  | "google-generative-ai"
  | "google-vertex"
  | "openai-completions"
  | "openai-responses";

export interface ModelInfo {
  provider: string; // "anthropic" | "openai" | "google" | custom
  id: string;
  name?: string;
  // The maker's model line as the catalog names it ("gpt-codex", "gemini-flash",
  // "claude-opus"), the same wherever the model is served.
  family?: string;
  api?: LlmApi;
  baseUrl?: string;
  headers?: Record<string, string>;
  contextWindow: number;
  maxOutput: number;
  modalities: ("text" | "image")[];
  thinking?: boolean;
  // Ordered, model-specific values accepted by the provider. When omitted,
  // clients retain the legacy off/low/medium/high controls.
  thinkingLevels?: ThinkingLevel[];
  defaultThinkingLevel?: ThinkingLevel;
  // Anthropic: "adaptive" (effort-based, 4.6+) vs "budget" (budget_tokens, older).
  thinkingMode?: "adaptive" | "budget";
  pricing: ModelPricing;
  // Not in any catalog: limits, levels and pricing are guesses.
  inferred?: boolean;
}

export type ThinkingLevel =
  | "default"
  | "off"
  | "none"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max"
  | "ultra"
  | (string & {});

export type Credential =
  | { type: "apiKey"; apiKey: string }
  | {
      type: "oauth";
      accessToken: string;
      accountId?: string;
      baseUrl?: string;
      headers?: Record<string, string>;
      availableModelIds?: string[];
    };

// Returning undefined falls through to explicit/env API-key resolution. This
// lets one provider-aware resolver serve a multi-provider Agent.
export type CredentialResolver = () => Promise<Credential | undefined>;

export interface ProviderModelDiscoveryOptions {
  codexClientVersion?: string | undefined;
  onCodexClientVersion?: ((version: string) => void) | undefined;
  fetch?: typeof fetch;
  signal?: AbortSignal;
  getCredentials?: CredentialResolver;
  onWarning?: ((message: string) => void) | undefined;
  hasCachedModels?: boolean;
  currentModels: readonly ModelInfo[];
  // `currentModels` updated with the public catalog this refresh fetched; waits for it.
  catalogModels?: () => Promise<readonly ModelInfo[]>;
}

export interface RequestRetry {
  // 1-based retry number, out of `maxAttempts` retries.
  attempt: number;
  maxAttempts: number;
  delayMs: number;
  errorMessage: string;
}

export interface StreamOpts {
  apiKey?: string;
  getCredentials?: CredentialResolver;
  baseUrl?: string;
  sessionId?: string;
  maxTokens?: number;
  temperature?: number;
  thinkingLevel?: ThinkingLevel;
  signal?: AbortSignal;
  maxRetries?: number;
  // Called before each request-level retry sleeps.
  onRetry?: (retry: RequestRetry) => void;
  // Longest silence tolerated before a reply begins or within it before it counts as dropped;
  // 0 disables.
  idleTimeoutMs?: number;
  // Longest a reply may keep coming before it counts as runaway and is asked for again; silence is
  // idleTimeoutMs's to end. None unless set.
  replyTimeoutMs?: number;
  headers?: Record<string, string>;
  // Injectable for the record/replay test harness.
  fetch?: typeof fetch;
}

export type ProviderStreamEvent =
  | { type: "start"; partial: AssistantMessage }
  | { type: "text_start"; contentIndex: number; partial: AssistantMessage }
  | { type: "text_delta"; contentIndex: number; delta: string; partial: AssistantMessage }
  | { type: "text_end"; contentIndex: number; content: string; partial: AssistantMessage }
  | { type: "thinking_start"; contentIndex: number; partial: AssistantMessage }
  | { type: "thinking_delta"; contentIndex: number; delta: string; partial: AssistantMessage }
  | { type: "thinking_end"; contentIndex: number; content: string; partial: AssistantMessage }
  | { type: "toolcall_start"; contentIndex: number; partial: AssistantMessage }
  | { type: "toolcall_delta"; contentIndex: number; delta: string; partial: AssistantMessage }
  | {
      type: "toolcall_end";
      contentIndex: number;
      toolCall: ToolCallContent;
      partial: AssistantMessage;
    }
  | {
      type: "websearch_start";
      contentIndex: number;
      webSearch: WebSearchContent;
      partial: AssistantMessage;
    }
  | {
      type: "websearch_end";
      contentIndex: number;
      webSearch: WebSearchContent;
      partial: AssistantMessage;
    }
  | { type: "done"; message: AssistantMessage }
  | {
      type: "error";
      reason: Extract<StopReason, "aborted" | "error">;
      // Typed error classification for consumers (reactive compaction keys on
      // "context_too_long"). String, so events stay serializable.
      errorKind?: string;
      error: AssistantMessage;
    };

import type { AssistantStream } from "./stream.ts";

export interface Provider {
  id: string;
  capabilities?: {
    hostedWebSearch?: boolean;
  };
  stream(model: ModelInfo, ctx: LlmContext, opts?: StreamOpts): AssistantStream;
  // Return undefined when discovery is not applicable (for example, before
  // login). A returned array is authoritative for this provider.
  discoverModels?(options: ProviderModelDiscoveryOptions): Promise<ModelInfo[] | undefined>;
}
