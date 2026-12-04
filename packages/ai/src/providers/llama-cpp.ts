import { MODEL_DEFAULT_THINKING } from "../thinking.ts";
import type { Credential, ModelInfo, Provider, ProviderModelDiscoveryOptions } from "../types.ts";
import { streamOpenAICompletions } from "./openai-completions.ts";

const DEFAULT_BASE_URL = "http://127.0.0.1:8000/v1";
const DEFAULT_DISCOVERY_TIMEOUT_MS = 1_000;
const ZERO_PRICING = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } as const;

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

// llama.cpp reports the efforts the loaded chat template accepts but not the one it uses
// when a request names none, so the model's own default is offered as a level of its own.
function reasoningLevels(
  props: JsonObject | undefined,
): Pick<ModelInfo, "thinking" | "thinkingLevels" | "defaultThinkingLevel"> {
  const caps = isObject(props?.chat_template_caps) ? props.chat_template_caps : undefined;
  if (caps?.supports_reasoning_effort !== true) return {};
  const efforts = Array.isArray(caps.reasoning_effort_levels)
    ? caps.reasoning_effort_levels.filter(
        (level): level is string =>
          typeof level === "string" && level.length > 0 && level !== "off" && level !== "none",
      )
    : [];
  return {
    thinking: true,
    thinkingLevels: [...new Set([MODEL_DEFAULT_THINKING, "off", ...efforts])],
    defaultThinkingLevel: MODEL_DEFAULT_THINKING,
  };
}

function configuredBaseUrl(): string {
  const configured = (process.env.LLAMA_CPP_BASE_URL ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
  return configured.endsWith("/v1") ? configured : `${configured}/v1`;
}

function serverRoot(baseUrl: string): string {
  return baseUrl.endsWith("/v1") ? baseUrl.slice(0, -3) : baseUrl;
}

function discoverySignal(parent: AbortSignal | undefined): AbortSignal | undefined {
  if (process.env.LLAMA_CPP_BASE_URL !== undefined) return parent;
  const timeout = AbortSignal.timeout(DEFAULT_DISCOVERY_TIMEOUT_MS);
  return parent ? AbortSignal.any([parent, timeout]) : timeout;
}

async function discoveryCredential(
  options: ProviderModelDiscoveryOptions,
): Promise<Credential | undefined> {
  return (
    (await options.getCredentials?.()) ??
    (process.env.LLAMA_CPP_API_KEY
      ? { type: "apiKey", apiKey: process.env.LLAMA_CPP_API_KEY }
      : undefined)
  );
}

function discoveryHeaders(credential: Credential | undefined): Record<string, string> {
  if (!credential) return { accept: "application/json" };
  const token = credential.type === "oauth" ? credential.accessToken : credential.apiKey;
  return {
    accept: "application/json",
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  };
}

export async function discoverLlamaCppModels(
  options: ProviderModelDiscoveryOptions,
): Promise<ModelInfo[] | undefined> {
  const credential = await discoveryCredential(options);
  if (process.env.LLAMA_CPP_BASE_URL !== undefined || credential) {
    return probeLlamaCpp(options, credential);
  }
  // Unconfigured: the default localhost address is a guess, so anything other than a
  // llama.cpp server there (nothing listening, another dev server on :8000) means
  // "not in use" rather than a discovery failure.
  try {
    const models = await probeLlamaCpp(options, credential);
    return models.length > 0 ? models : undefined;
  } catch (error) {
    if (options.signal?.aborted) throw error;
    return undefined;
  }
}

async function probeLlamaCpp(
  options: ProviderModelDiscoveryOptions,
  credential: Credential | undefined,
): Promise<ModelInfo[]> {
  const request = options.fetch ?? fetch;
  const baseUrl = configuredBaseUrl();
  const headers = discoveryHeaders(credential);
  const signal = discoverySignal(options.signal);
  const modelsResponse = await request(`${baseUrl}/models`, {
    headers,
    ...(signal ? { signal } : {}),
  });
  if (!modelsResponse.ok) {
    throw new Error(
      `Could not discover llama.cpp models: ${modelsResponse.status} ${modelsResponse.statusText}`.trim(),
    );
  }
  const payload: unknown = await modelsResponse.json();
  if (!isObject(payload) || !Array.isArray(payload.data)) {
    throw new Error("Could not discover llama.cpp models: invalid /v1/models response");
  }

  let props: JsonObject | undefined;
  try {
    const response = await request(`${serverRoot(baseUrl)}/props`, {
      headers,
      ...(signal ? { signal } : {}),
    });
    if (response.ok) {
      const value: unknown = await response.json();
      if (isObject(value)) props = value;
    }
  } catch {
    // /props enriches metadata but is not required for OpenAI compatibility.
  }

  const settings = isObject(props?.default_generation_settings)
    ? props.default_generation_settings
    : undefined;
  const configuredContext = positiveInteger(settings?.n_ctx);
  const modalities = isObject(props?.modalities) ? props.modalities : undefined;
  const supportsVision = modalities?.vision === true;
  const reasoning = reasoningLevels(props);

  return payload.data.flatMap((entry): ModelInfo[] => {
    if (!isObject(entry) || typeof entry.id !== "string" || entry.id.length === 0) return [];
    const meta = isObject(entry.meta) ? entry.meta : undefined;
    const contextWindow = configuredContext ?? positiveInteger(meta?.n_ctx_train) ?? 131_072;
    return [
      {
        provider: "llama-cpp",
        id: entry.id,
        name: entry.id,
        api: "openai-completions",
        baseUrl,
        contextWindow,
        maxOutput: Math.min(32_768, contextWindow),
        modalities: supportsVision ? ["text", "image"] : ["text"],
        pricing: ZERO_PRICING,
        ...reasoning,
      },
    ];
  });
}

export const llamaCpp: Provider = {
  id: "llama-cpp",
  stream: (model, ctx, opts) => streamOpenAICompletions(model, ctx, { idleTimeoutMs: 0, ...opts }),
  discoverModels: discoverLlamaCppModels,
};
