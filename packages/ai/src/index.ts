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
  classifyStreamError,
  isAiError,
  isContextTooLongMessage,
  isRetryableErrorKind,
} from "./errors.ts";
export {
  parseJsonWithRepair,
  parsePartialJson,
  repairJson,
  StreamingToolArgs,
  salvageToolArgs,
} from "./json.ts";
export {
  builtinProviderConfigs,
  modelApi,
  providerBaseUrl,
  providerConfig,
  providerEnvVars,
} from "./provider-config.ts";
export { anthropic, streamAnthropic } from "./providers/anthropic.ts";
export { gemini, streamGemini } from "./providers/gemini.ts";
export { discoverGitHubCopilotModels } from "./providers/github-copilot.ts";
export { discoverInceptionModels, inceptionProvider } from "./providers/inception.ts";
export { discoverLlamaCppModels, llamaCpp } from "./providers/llama-cpp.ts";
export {
  discoverOpenAICodexModels,
  openai,
  openaiCodex,
  streamOpenAI,
} from "./providers/openai.ts";
export { openaiCompletions, streamOpenAICompletions } from "./providers/openai-completions.ts";
export { getProvider, providers, registerProvider } from "./registry.ts";
export type { RetryOpts } from "./retry.ts";
export {
  MAX_TURN_RETRIES,
  MAX_TURN_RETRY_DELAY_MS,
  sleep,
  turnRetryDelayMs,
  withRetries,
} from "./retry.ts";
export type { SseEvent } from "./sse.ts";
export { iterateSse } from "./sse.ts";
export { AssistantStream, EventStream } from "./stream.ts";
export type { Cassette, RecordedInteraction, ReplayCall, ReplayHandle } from "./testing/replay.ts";
export { recordFetch, replayFetch } from "./testing/replay.ts";
export {
  defaultThinkingLevel,
  MODEL_DEFAULT_THINKING,
  supportedThinkingLevels,
  THINKING_EFFORTS,
  thinkingEffort,
  thinkingLevelForModel,
} from "./thinking.ts";
export * from "./types.ts";
export { VERSION } from "./version.ts";
