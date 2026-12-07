import { recordCopy } from "./copies.ts";
import { VERSION } from "./version.ts";

recordCopy("@mu-agent/ai", VERSION);

export { resolveCredential } from "./auth.ts";
export type { ModelDiscoveryOptions, PublicCatalog } from "./catalog.ts";
export {
  defaultModelId,
  defaultModelRef,
  discoverModels,
  findModel,
  inModelFamily,
  listModels,
  modelRef,
  providerHasCredentials,
  refreshModels,
  registerModels,
} from "./catalog.ts";
export { addUsage, computeCostUsd, zeroUsage } from "./cost.ts";
export type { AiErrorKind } from "./errors.ts";
export {
  AiError,
  classifyHttpError,
  isAiError,
  isContextTooLongMessage,
  isRetryableErrorKind,
} from "./errors.ts";
export { parsePartialJson, StreamingToolArgs } from "./json.ts";
export { builtinProviderConfigs, providerEnvVars } from "./provider-config.ts";
export { anthropic } from "./providers/anthropic.ts";
export { gemini } from "./providers/gemini.ts";

export { inceptionProvider } from "./providers/inception.ts";
export { llamaCpp } from "./providers/llama-cpp.ts";
export { openai, openaiCodex } from "./providers/openai.ts";
export { openaiCompletions } from "./providers/openai-completions.ts";
export { getProvider, providers, registerProvider } from "./registry.ts";
export type { RetryOpts } from "./retry.ts";
export { withRetries } from "./retry.ts";
export type { SseEvent } from "./sse.ts";
export { iterateSse } from "./sse.ts";
export { AssistantStream, EventStream } from "./stream.ts";
export type { Cassette, RecordedInteraction, ReplayCall, ReplayHandle } from "./testing/replay.ts";
export { recordFetch, replayFetch } from "./testing/replay.ts";
export {
  defaultThinkingLevel,
  supportedThinkingLevels,
  thinkingLevelForModel,
} from "./thinking.ts";
export * from "./types.ts";
export { VERSION } from "./version.ts";
