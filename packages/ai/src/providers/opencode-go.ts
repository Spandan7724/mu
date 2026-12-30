import { classifyHttpError } from "../errors.ts";
import { providerConfig, providerEnvVars } from "../provider-config.ts";
import { MODEL_DEFAULT_THINKING } from "../thinking.ts";
import type {
  AiMessage,
  LlmApi,
  LlmContext,
  ModelInfo,
  ModelPricing,
  ProviderModelDiscoveryOptions,
  StreamOpts,
  ThinkingLevel,
} from "../types.ts";

const GATEWAY_URL = "https://opencode.ai/inference/go";
const SESSION_HEADER = "x-opencode-session";
const DEFAULT_DISCOVERY_TIMEOUT_MS = 15_000;

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && item.length > 0)
    : [];
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function price(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export function openCodeGoBaseUrl(api: LlmApi): string {
  switch (api) {
    case "anthropic-messages":
      return `${GATEWAY_URL}/anthropic/v1`;
    case "google-generative-ai":
    case "google-vertex":
      return `${GATEWAY_URL}/google/v1beta`;
    default:
      return `${GATEWAY_URL}/openai/v1`;
  }
}

export interface OpenCodeGoReasoning {
  efforts: string[];
  toggle: boolean;
  budget: boolean;
  defaultEffort?: string;
}

// Only the Messages API documents a way to switch thinking off or give it a token budget.
export function openCodeGoThinking(
  api: LlmApi,
  reasoning: OpenCodeGoReasoning,
): Pick<ModelInfo, "thinkingLevels" | "defaultThinkingLevel" | "thinkingMode"> {
  const messages = api === "anthropic-messages";
  const budget = messages && reasoning.budget && reasoning.efforts.length === 0;
  const levels: ThinkingLevel[] = [
    ...(messages && reasoning.toggle ? ["off"] : []),
    ...(budget ? ["low", "medium", "high"] : reasoning.efforts),
  ];
  const known = reasoning.defaultEffort;
  if (known && levels.includes(known)) {
    return { thinkingLevels: levels, defaultThinkingLevel: known };
  }
  return {
    thinkingLevels:
      levels.length === 1 && levels[0] !== "off" ? levels : [MODEL_DEFAULT_THINKING, ...levels],
    ...(budget ? { thinkingMode: "budget" } : {}),
  };
}

const APIS: Readonly<Record<string, LlmApi>> = {
  "chat-completions": "openai-completions",
  responses: "openai-responses",
  messages: "anthropic-messages",
  "generate-content": "google-generative-ai",
};

// The gateway translates every API to every text model, so Chat Completions is always usable.
function modelApi(entry: JsonObject): LlmApi {
  const native = isObject(entry.api) ? Object.keys(entry.api) : [];
  const recommended = typeof entry.recommended_api === "string" ? [entry.recommended_api] : [];
  for (const name of [...recommended, ...native]) {
    const api = APIS[name];
    if (api) return api;
  }
  return "openai-completions";
}

// Cache writes are one price, or one per lifetime ({"5m": …, "1h": …}); mu writes the short one.
function cacheWritePrice(value: unknown): number | undefined {
  if (!isObject(value)) return price(value);
  return price(value["5m"]) ?? price(value["30m"]) ?? price(Object.values(value)[0]);
}

function modelPricing(value: unknown): ModelPricing {
  const text = isObject(value) && isObject(value.text) ? value.text : {};
  const input = isObject(text.input) ? text.input : {};
  const output = isObject(text.output) ? text.output : {};
  const cache = isObject(input.cache) ? input.cache : {};
  return {
    input: price(input.price) ?? 0,
    output: price(output.price) ?? 0,
    cacheRead: price(cache.read) ?? 0,
    cacheWrite: cacheWritePrice(cache.write) ?? 0,
  };
}

function openCodeGoModel(
  entry: unknown,
  currentModels: readonly ModelInfo[],
): ModelInfo | undefined {
  if (!isObject(entry) || typeof entry.id !== "string" || !entry.id) return undefined;
  // While models.dev is unavailable the gateway lists ids alone.
  if (entry.type === undefined) {
    return currentModels.find(
      (model) => model.provider === "opencode-go" && model.id === entry.id && !model.inferred,
    );
  }
  const capabilities = isObject(entry.capabilities) ? entry.capabilities : {};
  const tools = isObject(capabilities.tools) ? capabilities.tools : {};
  const modalities = isObject(entry.modalities) ? entry.modalities : {};
  const input = strings(modalities.input);
  const limit = isObject(entry.limit) ? entry.limit : {};
  const contextWindow = positiveInteger(limit.context);
  const maxOutput = positiveInteger(limit.output);
  if (
    entry.type !== "chat" ||
    tools.supported !== true ||
    !input.includes("text") ||
    !strings(modalities.output).includes("text") ||
    !contextWindow ||
    !maxOutput
  ) {
    return undefined;
  }
  const api = modelApi(entry);
  const reasoning = isObject(capabilities.reasoning) ? capabilities.reasoning : {};
  const defaultEffort = isObject(reasoning.default) ? reasoning.default.value : undefined;
  return {
    provider: "opencode-go",
    id: entry.id,
    ...(typeof entry.name === "string" && entry.name ? { name: entry.name } : {}),
    ...(typeof entry.family === "string" && entry.family ? { family: entry.family } : {}),
    api,
    baseUrl: openCodeGoBaseUrl(api),
    contextWindow,
    maxOutput,
    modalities: input.some((type) => type.startsWith("image/")) ? ["text", "image"] : ["text"],
    ...(reasoning.supported === true
      ? {
          thinking: true,
          ...openCodeGoThinking(api, {
            efforts: strings(reasoning.effort),
            toggle: reasoning.toggle === true,
            budget: isObject(reasoning.budget),
            ...(typeof defaultEffort === "string" ? { defaultEffort } : {}),
          }),
        }
      : {}),
    pricing: modelPricing(entry.cost),
  };
}

// The Go models the key can use. Undefined leaves models.dev's list in place.
export async function discoverOpenCodeGoModels(
  options: ProviderModelDiscoveryOptions,
): Promise<ModelInfo[] | undefined> {
  const credential = await options.getCredentials?.();
  const token =
    credential?.type === "oauth"
      ? credential.accessToken
      : (credential?.apiKey ??
        providerEnvVars("opencode-go")
          .map((name) => process.env[name])
          .find(Boolean));
  if (!token?.trim()) return undefined;

  const response = await (options.fetch ?? fetch)(`${GATEWAY_URL}/v1/models`, {
    headers: {
      ...providerConfig("opencode-go")?.headers,
      accept: "application/json",
      authorization: `Bearer ${token}`,
    },
    signal: options.signal ?? AbortSignal.timeout(DEFAULT_DISCOVERY_TIMEOUT_MS),
  });
  // A service account key can be allowed to call models without being allowed to list them.
  if (response.status === 403) return undefined;
  if (!response.ok) {
    throw classifyHttpError(response.status, await response.text(), response.headers);
  }
  const payload: unknown = await response.json();
  if (!isObject(payload) || !Array.isArray(payload.data)) {
    throw new Error("Could not discover OpenCode Go models: invalid /v1/models response");
  }
  const models = payload.data
    .map((entry) => openCodeGoModel(entry, options.currentModels))
    .filter((model): model is ModelInfo => model !== undefined);
  return models.length > 0 ? models : undefined;
}

// A signature is only valid for the model that made it, and Go serves many makers' models
// under one provider, so a conversation can carry another model's.
function withoutForeignSignatures(message: AiMessage, ref: string): AiMessage {
  if (message.role !== "assistant" || message.model === ref) return message;
  return {
    ...message,
    content: message.content.flatMap((block) => {
      if (block.type !== "thinking" || block.signature === undefined) return [block];
      if (block.redacted) return [];
      const { signature: _signature, ...unsigned } = block;
      return [unsigned];
    }),
  };
}

export function openCodeGoRequest(
  model: ModelInfo,
  context: LlmContext,
  options: StreamOpts | undefined,
): { context: LlmContext; options: StreamOpts | undefined } {
  const ref = `${model.provider}/${model.id}`;
  return {
    context: {
      ...context,
      messages: context.messages.map((message) => withoutForeignSignatures(message, ref)),
    },
    options: options?.sessionId
      ? { ...options, headers: { [SESSION_HEADER]: options.sessionId, ...options.headers } }
      : options,
  };
}
