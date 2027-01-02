import data from "./models.json" with { type: "json" };
import {
  builtinProviderConfigs,
  modelApi,
  providerConfig,
  providerEnvVars,
} from "./provider-config.ts";
import { bedrockRoute } from "./providers/bedrock.ts";
import { isOpenCode, openCodeBaseUrl, openCodeThinking } from "./providers/opencode.ts";
import { providers as registeredProviders } from "./registry.ts";
import { reasoningLevels } from "./thinking.ts";
import type { Credential, LlmApi, ModelInfo, Provider } from "./types.ts";

const MODELS_DEV_URL = "https://models.dev/api.json";
// A slow link can need far longer than this for the whole catalog, so it bounds a
// stalled request (no response, or no data for this long) rather than the download.
const CATALOG_STALL_TIMEOUT_MS = 10_000;
const CATALOG_ATTEMPTS = 2;
const ZERO_PRICING = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } as const;
const PUBLIC_PROVIDER_SOURCES: ReadonlyArray<{
  source: string;
  providers: readonly string[];
}> = [
  { source: "amazon-bedrock", providers: ["amazon-bedrock"] },
  { source: "anthropic", providers: ["anthropic"] },
  { source: "cerebras", providers: ["cerebras"] },
  { source: "cloudflare-ai-gateway", providers: ["cloudflare-ai-gateway"] },
  { source: "cloudflare-workers-ai", providers: ["cloudflare-workers-ai"] },
  { source: "deepseek", providers: ["deepseek"] },
  { source: "fireworks-ai", providers: ["fireworks"] },
  { source: "github-copilot", providers: ["github-copilot"] },
  { source: "google", providers: ["google"] },
  { source: "google-vertex", providers: ["google-vertex"] },
  { source: "groq", providers: ["groq"] },
  { source: "huggingface", providers: ["huggingface"] },
  { source: "inception", providers: ["inception"] },
  { source: "kimi-code-plan-global", providers: ["kimi-coding"] },
  { source: "minimax", providers: ["minimax"] },
  { source: "mistral", providers: ["mistral"] },
  { source: "moonshotai", providers: ["moonshotai"] },
  { source: "nvidia", providers: ["nvidia"] },
  { source: "openai", providers: ["openai", "azure-openai-responses"] },
  { source: "opencode", providers: ["opencode"] },
  { source: "opencode-go", providers: ["opencode-go"] },
  { source: "openrouter", providers: ["openrouter"] },
  { source: "alibaba-token-plan", providers: ["qwen-token-plan"] },
  { source: "vercel", providers: ["vercel-ai-gateway"] },
  { source: "xai", providers: ["xai"] },
  { source: "zai-coding-plan", providers: ["zai"] },
];
const planModels: ModelInfo[] = [
  {
    provider: "github-copilot",
    id: "gpt-5.3-codex",
    name: "GPT-5.3 Codex",
    family: "gpt-codex",
    api: "openai-responses",
    contextWindow: 128_000,
    maxOutput: 32_000,
    modalities: ["text", "image"],
    thinking: true,
    pricing: ZERO_PRICING,
  },
  {
    provider: "kimi-coding",
    id: "k3.2-flash",
    name: "Kimi K3.2 Flash",
    family: "kimi-flash",
    api: "openai-completions",
    contextWindow: 1_048_576,
    maxOutput: 1_048_576,
    modalities: ["text", "image"],
    thinking: true,
    thinkingLevels: ["default", "low", "high", "max"],
    pricing: ZERO_PRICING,
  },
  {
    provider: "openrouter",
    id: "auto",
    name: "OpenRouter Auto",
    api: "openai-completions",
    contextWindow: 2_000_000,
    maxOutput: 30_000,
    modalities: ["text", "image"],
    thinking: true,
    pricing: ZERO_PRICING,
  },
  {
    provider: "xai",
    id: "grok-4.3",
    name: "Grok 4.3",
    family: "grok",
    api: "openai-completions",
    contextWindow: 256_000,
    maxOutput: 64_000,
    modalities: ["text", "image"],
    thinking: true,
    pricing: ZERO_PRICING,
  },
  {
    provider: "zai",
    id: "glm-5.1",
    name: "GLM-5.1",
    family: "glm",
    api: "openai-completions",
    contextWindow: 202_752,
    maxOutput: 65_536,
    modalities: ["text"],
    thinking: true,
    pricing: ZERO_PRICING,
  },
  {
    provider: "qwen-token-plan",
    id: "qwen3.7-max",
    name: "Qwen3.7 Max",
    family: "qwen-max",
    api: "openai-completions",
    contextWindow: 1_000_000,
    maxOutput: 65_536,
    modalities: ["text", "image"],
    thinking: true,
    pricing: ZERO_PRICING,
  },
];
const bundledModels = [...(data.models as ModelInfo[]), ...planModels];
let models: ModelInfo[] = [...bundledModels];
const authoritativeProviders = new Set<string>();

type JsonObject = Record<string, unknown>;
type CatalogFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

// The models.dev catalog as mu last received it: the providers it described and their
// models. Callers persist it to revalidate (etag) or reuse it instead of downloading.
export interface PublicCatalog {
  etag?: string;
  providers: string[];
  models: ModelInfo[];
}

export interface ModelDiscoveryOptions {
  codexClientVersion?: string | undefined;
  onCodexClientVersion?: ((version: string) => void) | undefined;
  fetch?: CatalogFetch;
  url?: string;
  signal?: AbortSignal;
  getCredentials?: (provider: string) => Promise<Credential | undefined>;
  providers?: Iterable<Provider>;
  onWarning?: (warning: string) => void;
  catalog?: PublicCatalog;
  // Use `catalog` as it is, without asking the server whether it changed.
  reuseCatalog?: boolean;
  // Called when the server sent a new catalog or confirmed `catalog` is current.
  onCatalog?: (catalog: PublicCatalog) => void;
  catalogStallTimeoutMs?: number;
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function supportsAgentRequests(model: JsonObject): boolean {
  if (model.tool_call !== true || model.status === "deprecated") return false;
  const limit = isObject(model.limit) ? model.limit : {};
  if ((finiteNumber(limit.context) ?? 0) <= 0 || (finiteNumber(limit.output) ?? 0) <= 0) {
    return false;
  }
  if (!isObject(model.modalities)) return true;
  const input = stringArray(model.modalities.input);
  const output = stringArray(model.modalities.output);
  return input.includes("text") && output.includes("text");
}

function thinkingMode(model: JsonObject): "adaptive" | "budget" {
  if (!Array.isArray(model.reasoning_options)) return "budget";
  return model.reasoning_options.some((option) => isObject(option) && option.type === "effort")
    ? "adaptive"
    : "budget";
}

function thinkingLevels(model: JsonObject): string[] | undefined {
  if (!Array.isArray(model.reasoning_options)) return undefined;
  const levels: string[] = [];
  for (const option of model.reasoning_options) {
    if (!isObject(option) || option.type !== "effort" || !Array.isArray(option.values)) continue;
    for (const value of option.values) {
      if (typeof value !== "string" || value.length === 0 || value === "default") continue;
      if (!levels.includes(value)) levels.push(value);
    }
  }
  return levels.length > 0 ? levels : undefined;
}

// What the catalog leaves out or a provider's own request rules change.
function providerThinking(provider: string, api: LlmApi, model: JsonObject): Partial<ModelInfo> {
  const options = Array.isArray(model.reasoning_options) ? model.reasoning_options : [];
  const offers = (type: string) =>
    options.some((option) => isObject(option) && option.type === type);
  const reasoning = {
    efforts: thinkingLevels(model) ?? [],
    toggle: offers("toggle"),
    budget: offers("budget_tokens"),
  };
  const known = reasoning.efforts.length > 0;
  if (isOpenCode(provider)) return openCodeThinking(api, reasoning);
  switch (provider) {
    case "anthropic":
      return { thinkingMode: thinkingMode(model) };
    case "vercel-ai-gateway":
      return reasoning.budget && !known ? { thinkingMode: "budget" } : {};
    case "qwen-token-plan":
      return reasoningLevels(reasoning, true);
    case "kimi-coding":
      return reasoningLevels(reasoning, false);
    case "google":
      // Gemma's thinking is only on or off, set through these two levels.
      if (typeof model.id === "string" && model.id.startsWith("gemma-4")) {
        reasoning.efforts = ["minimal", "high"];
        return reasoningLevels(reasoning, false);
      }
      return known ? reasoningLevels(reasoning, false) : {};
    case "google-vertex":
    case "zai":
      return known ? reasoningLevels(reasoning, false) : {};
    case "amazon-bedrock":
      return known || api === "anthropic-messages" ? {} : reasoningLevels(reasoning, false);
    default:
      return {};
  }
}

function apiForModel(provider: string, model: JsonObject): LlmApi {
  if (provider === "cloudflare-ai-gateway" && typeof model.id === "string") {
    if (model.id.startsWith("openai/")) return "openai-responses";
    if (model.id.startsWith("anthropic/")) return "anthropic-messages";
    return "openai-completions";
  }
  if (provider === "fireworks" && typeof model.id === "string" && model.id.includes("glm-5p2")) {
    return "openai-completions";
  }
  const npm = isObject(model.provider) ? model.provider.npm : undefined;
  if (provider === "github-copilot" && typeof model.id === "string") {
    if (npm === "@ai-sdk/anthropic" || /^claude-[a-z]+-\d/.test(model.id)) {
      return "anthropic-messages";
    }
    if (npm === "@ai-sdk/openai" || /^(?:gpt-[5-9]|grok-|oswe|mai-)/.test(model.id)) {
      return "openai-responses";
    }
    return "openai-completions";
  }
  if (provider === "xai" && model.id === "grok-4.5") return "openai-responses";
  if (isOpenCode(provider)) {
    if (npm === "@ai-sdk/openai") return "openai-responses";
    if (npm === "@ai-sdk/anthropic") return "anthropic-messages";
    if (npm === "@ai-sdk/google") return "google-generative-ai";
    return "openai-completions";
  }
  return modelApi({
    provider,
    id: "",
    contextWindow: 1,
    maxOutput: 1,
    modalities: ["text"],
    pricing: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  });
}

function routedModel(
  provider: string,
  model: JsonObject,
): { id: string; api: LlmApi; baseUrl?: string } | undefined {
  if (typeof model.id !== "string") return undefined;
  if (provider === "amazon-bedrock") {
    const url = isObject(model.provider) ? model.provider.api : undefined;
    const route = bedrockRoute(model.id, typeof url === "string" ? url : undefined);
    return route && { id: model.id, ...route };
  }
  // Vertex serves other makers' models at other URLs, and only to OAuth credentials.
  if (provider === "google-vertex" && !model.id.startsWith("gemini-")) return undefined;
  const api = apiForModel(provider, model);
  let id = model.id;
  let baseUrl = builtinProviderConfigs.get(provider)?.baseUrl;
  if (provider === "cloudflare-ai-gateway") {
    const slash = id.indexOf("/");
    const upstream = slash === -1 ? "" : id.slice(0, slash);
    if (upstream === "openai" || upstream === "anthropic") id = id.slice(slash + 1);
    // Forwarded to Anthropic as it is, and Anthropic's own ids have dashes only.
    if (upstream === "anthropic") id = id.replaceAll(".", "-");
  } else if (provider === "fireworks" && api === "openai-completions") {
    baseUrl = "https://api.fireworks.ai/inference/v1";
  } else if (isOpenCode(provider)) {
    baseUrl = openCodeBaseUrl(provider, api);
  }
  return { id, api, ...(baseUrl ? { baseUrl } : {}) };
}

function toModelInfo(provider: string, model: JsonObject): ModelInfo | undefined {
  if (!supportsAgentRequests(model) || typeof model.id !== "string") return undefined;
  const limit = isObject(model.limit) ? model.limit : {};
  const contextWindow = finiteNumber(limit.context);
  const maxOutput = finiteNumber(limit.output);
  if (contextWindow === undefined || maxOutput === undefined) return undefined;
  const cost = isObject(model.cost) ? model.cost : {};
  // OpenCode answers its free models only for its own client.
  if (provider === "opencode" && !finiteNumber(cost.input) && !finiteNumber(cost.output)) {
    return undefined;
  }
  const inputModalities = isObject(model.modalities)
    ? stringArray(model.modalities.input)
    : ["text"];
  const modalities: ModelInfo["modalities"] = ["text"];
  if (inputModalities.includes("image")) modalities.push("image");
  const thinking = model.reasoning === true;
  const knownInception =
    provider === "inception"
      ? bundledModels.find((entry) => entry.provider === provider && entry.id === model.id)
      : undefined;
  const levels = thinking ? (knownInception?.thinkingLevels ?? thinkingLevels(model)) : undefined;
  const route = routedModel(provider, model);
  if (!route) return undefined;

  return {
    provider,
    id: route.id,
    ...(typeof model.name === "string" ? { name: model.name } : {}),
    ...(typeof model.family === "string" && model.family.length > 0
      ? { family: model.family }
      : {}),
    api: route.api,
    ...(route.baseUrl ? { baseUrl: route.baseUrl } : {}),
    contextWindow,
    maxOutput,
    modalities,
    ...(thinking ? { thinking: true } : {}),
    ...(levels ? { thinkingLevels: levels } : {}),
    ...(knownInception?.defaultThinkingLevel
      ? { defaultThinkingLevel: knownInception.defaultThinkingLevel }
      : {}),
    ...(thinking ? providerThinking(provider, route.api, model) : {}),
    pricing: {
      input: finiteNumber(cost.input) ?? 0,
      output: finiteNumber(cost.output) ?? 0,
      cacheRead: finiteNumber(cost.cache_read) ?? 0,
      cacheWrite: finiteNumber(cost.cache_write) ?? 0,
    },
  };
}

interface DiscoveryResult {
  models: ModelInfo[];
  authoritativeProviders: Set<string>;
}

function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

async function readWithIdleTimeout(
  response: Response,
  signal: AbortSignal,
  idleMs: number,
): Promise<string> {
  if (!response.body) return response.text();
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const stalled = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`no catalog data for ${idleMs / 1000} s`)), idleMs);
      onAbort = () => reject(abortError(signal));
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      const chunk = await Promise.race([reader.read(), stalled]);
      if (chunk.done) return text + decoder.decode();
      text += decoder.decode(chunk.value, { stream: true });
    } catch (error) {
      await reader.cancel().catch(() => {});
      throw error;
    } finally {
      clearTimeout(timer);
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }
  }
}

async function requestCatalog(
  options: ModelDiscoveryOptions,
  etag: string | undefined,
): Promise<{ status: "unchanged" } | { status: "changed"; payload: unknown; etag?: string }> {
  const parent = options.signal;
  const controller = new AbortController();
  const stop = () => controller.abort(parent ? abortError(parent) : undefined);
  if (parent?.aborted) stop();
  parent?.addEventListener("abort", stop, { once: true });
  const stallMs = options.catalogStallTimeoutMs ?? CATALOG_STALL_TIMEOUT_MS;
  const responseTimer = setTimeout(
    () => controller.abort(new Error(`no catalog response in ${stallMs / 1000} s`)),
    stallMs,
  );
  try {
    const response = await (options.fetch ?? fetch)(options.url ?? MODELS_DEV_URL, {
      headers: { accept: "application/json", ...(etag ? { "if-none-match": etag } : {}) },
      signal: controller.signal,
    });
    clearTimeout(responseTimer);
    if (etag && response.status === 304) return { status: "unchanged" };
    if (!response.ok) {
      throw new Error(
        `Could not discover models: ${response.status} ${response.statusText}`.trim(),
      );
    }
    const text = await readWithIdleTimeout(response, controller.signal, stallMs);
    const newEtag = response.headers.get("etag") ?? undefined;
    return { status: "changed", payload: JSON.parse(text), ...(newEtag ? { etag: newEtag } : {}) };
  } catch (error) {
    if (controller.signal.aborted && !parent?.aborted) throw controller.signal.reason;
    throw error;
  } finally {
    clearTimeout(responseTimer);
    parent?.removeEventListener("abort", stop);
  }
}

async function fetchCatalog(
  options: ModelDiscoveryOptions,
  etag: string | undefined,
): Promise<Awaited<ReturnType<typeof requestCatalog>>> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= CATALOG_ATTEMPTS; attempt++) {
    try {
      return await requestCatalog(options, etag);
    } catch (error) {
      lastError = error;
      if (options.signal?.aborted) break;
    }
  }
  throw lastError;
}

function normalizePlanModel(model: ModelInfo): ModelInfo {
  return model.provider === "openrouter" && model.id === "openrouter/auto"
    ? { ...model, id: "auto" }
    : model;
}

function storedCatalogResult(catalog: PublicCatalog): DiscoveryResult {
  return {
    models: catalog.models.map(normalizePlanModel),
    authoritativeProviders: new Set(catalog.providers),
  };
}

async function discoverPublicModels(options: ModelDiscoveryOptions): Promise<DiscoveryResult> {
  const previous = options.catalog?.models.length ? options.catalog : undefined;
  if (previous && options.reuseCatalog) return storedCatalogResult(previous);
  const response = await fetchCatalog(options, previous?.etag);
  if (response.status === "unchanged" && previous) {
    options.onCatalog?.(previous);
    return storedCatalogResult(previous);
  }
  if (response.status === "unchanged") {
    throw new Error("Could not discover models: catalog unchanged but none is stored");
  }
  const payload = response.payload;
  if (!isObject(payload)) throw new Error("Could not discover models: invalid catalog response");

  const discovered: ModelInfo[] = [];
  const authoritativeProviders = new Set<string>();
  for (const source of PUBLIC_PROVIDER_SOURCES) {
    const provider = payload[source.source];
    if (!isObject(provider) || !isObject(provider.models)) continue;
    for (const providerId of source.providers) {
      let compatible = 0;
      for (const [id, value] of Object.entries(provider.models)) {
        if (!isObject(value)) continue;
        const entry = typeof value.id === "string" ? value : { ...value, id };
        const model = toModelInfo(providerId, entry);
        if (model) {
          discovered.push(normalizePlanModel(model));
          compatible++;
        }
      }
      if (compatible > 0) authoritativeProviders.add(providerId);
    }
  }
  if (discovered.length === 0) {
    throw new Error("Could not discover models: catalog contained no compatible models");
  }
  options.onCatalog?.({
    ...(response.etag ? { etag: response.etag } : {}),
    providers: [...authoritativeProviders],
    models: discovered,
  });
  return { models: discovered, authoritativeProviders };
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function discoverModelSources(options: ModelDiscoveryOptions): Promise<DiscoveryResult> {
  const discovered: ModelInfo[] = [];
  const authoritativeProviders = new Set<string>();
  const failures: string[] = [];
  // Providers start alongside the public catalog: they only borrow metadata from models
  // already known (cached or bundled), so waiting for a slow download gains them nothing.
  const currentModels = [...models];
  const publicSource = discoverPublicModels(options);
  let catalogModels: Promise<readonly ModelInfo[]> | undefined;
  const withCatalog = () => {
    catalogModels ??= publicSource.then(
      (publicModels) => {
        const merged = new Map(currentModels.map((model) => [modelRef(model), model]));
        for (const model of publicModels.models) merged.set(modelRef(model), model);
        return [...merged.values()];
      },
      () => currentModels,
    );
    return catalogModels;
  };

  const sources: Promise<DiscoveryResult | undefined>[] = [];
  const getCredentials = options.getCredentials;
  for (const provider of options.providers ?? registeredProviders.values()) {
    if (!provider.discoverModels) continue;
    sources.push(
      provider
        .discoverModels({
          ...(options.fetch ? { fetch: options.fetch as typeof fetch } : {}),
          ...(options.signal ? { signal: options.signal } : {}),
          ...(getCredentials ? { getCredentials: () => getCredentials(provider.id) } : {}),
          currentModels,
          onWarning: options.onWarning,
          ...(provider.id === "openai-codex"
            ? {
                codexClientVersion: options.codexClientVersion,
                onCodexClientVersion: options.onCodexClientVersion,
                hasCachedModels: currentModels.some(
                  (model) => model.provider === provider.id && !bundledModels.includes(model),
                ),
              }
            : {}),
          catalogModels: withCatalog,
        })
        .then((discovered) => {
          if (discovered === undefined) return undefined;
          if (discovered.length === 0) {
            throw new Error(`Could not discover ${provider.id} models: catalog returned no models`);
          }
          return {
            models: discovered,
            authoritativeProviders: new Set([provider.id]),
          };
        }),
    );
  }

  // Attached before awaiting the public catalog: a provider failing first (offline DNS)
  // would otherwise be an unhandled rejection.
  const providerResults = Promise.allSettled(sources);
  try {
    const publicModels = await publicSource;
    discovered.push(...publicModels.models);
    for (const provider of publicModels.authoritativeProviders) {
      authoritativeProviders.add(provider);
    }
  } catch (error) {
    failures.push(message(error));
  }

  const settled = await providerResults;
  for (const result of settled) {
    if (result.status === "rejected") {
      failures.push(message(result.reason));
      continue;
    }
    if (!result.value) continue;
    for (const provider of result.value.authoritativeProviders) {
      for (let index = discovered.length - 1; index >= 0; index--) {
        if (discovered[index]?.provider === provider) discovered.splice(index, 1);
      }
      authoritativeProviders.add(provider);
    }
    discovered.push(...result.value.models);
  }
  if (authoritativeProviders.size === 0) {
    throw new Error(failures[0] ?? "Could not discover models: no discovery source was available");
  }
  for (const failure of failures) options.onWarning?.(failure);
  return { models: discovered, authoritativeProviders };
}

export async function discoverModels(options: ModelDiscoveryOptions = {}): Promise<ModelInfo[]> {
  return (await discoverModelSources(options)).models;
}

export async function refreshModels(options: ModelDiscoveryOptions = {}): Promise<ModelInfo[]> {
  const discovered = await discoverModelSources(options);
  for (const provider of discovered.authoritativeProviders) authoritativeProviders.add(provider);

  // A source replaces only the providers it successfully described. Providers
  // skipped due to missing credentials, or whose source failed, retain their
  // cached/bundled metadata.
  const merged = models.filter((model) => !discovered.authoritativeProviders.has(model.provider));
  for (const fallback of bundledModels) {
    // Public catalogs sometimes omit these documented plan routes.
    const keepRoute =
      (fallback.provider === "zai" && fallback.id === "glm-5.1") ||
      (fallback.provider === "openrouter" && fallback.id === "auto");
    if (discovered.authoritativeProviders.has(fallback.provider) && !keepRoute) continue;
    if (
      !merged.some(
        (candidate) => candidate.provider === fallback.provider && candidate.id === fallback.id,
      )
    ) {
      merged.push(fallback);
    }
  }
  for (const model of discovered.models) {
    const index = merged.findIndex((m) => m.provider === model.provider && m.id === model.id);
    if (index === -1) merged.push(model);
    else merged[index] = model;
  }
  models = merged;
  return listModels();
}

export function listModels(): ModelInfo[] {
  return [...models];
}

export function registerModels(extra: ModelInfo[]): void {
  for (const entry of extra) {
    const model = normalizePlanModel(entry);
    const index = models.findIndex(
      (candidate) => candidate.provider === model.provider && candidate.id === model.id,
    );
    if (index === -1) models.push(model);
    else models[index] = model;
  }
}

// Accepts "provider/model-id" or a bare model id (first match wins).
export function findModel(ref: string): ModelInfo | undefined {
  const slash = ref.indexOf("/");
  if (slash !== -1) {
    const provider = ref.slice(0, slash);
    const id = ref === "openrouter/openrouter/auto" ? "auto" : ref.slice(slash + 1);
    const known = models.find((m) => m.provider === provider && m.id === id);
    if (known) return known;
    if (authoritativeProviders.has(provider)) return undefined;
    const config = builtinProviderConfigs.get(provider);
    if (!config || !id) return undefined;
    const route = routedModel(provider, { id });
    if (!route) return undefined;
    return {
      provider,
      id: route.id,
      name: route.id,
      api: route.api,
      ...(route.baseUrl ? { baseUrl: route.baseUrl } : {}),
      contextWindow: 128_000,
      maxOutput: 32_000,
      modalities: ["text", "image"],
      thinking: true,
      pricing: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      inferred: true,
    };
  }
  return models.find((m) => m.id === ref);
}

// Providers that serve only their maker's own models stand in for a family the
// catalog does not give (discovered or inferred models).
const FIRST_PARTY_FAMILIES: Readonly<Record<string, string>> = {
  openai: "gpt",
  "openai-codex": "gpt",
  "azure-openai-responses": "gpt",
  google: "gemini",
};

// Whether the model belongs to one of `families` or their lines ("gpt" covers
// "gpt-codex" and "gpt-mini"; "gemini" does not cover "gemma").
export function inModelFamily(model: ModelInfo, ...families: string[]): boolean {
  const own = model.family ?? FIRST_PARTY_FAMILIES[model.provider];
  return (
    own !== undefined && families.some((family) => own === family || own.startsWith(`${family}-`))
  );
}

export function modelRef(model: ModelInfo): string {
  return `${model.provider}/${model.id}`;
}

export function providerHasCredentials(provider: string, env = process.env): boolean {
  if (provider === "openai-codex") return false;
  if (providerConfig(provider)?.auth === "none") return true;
  const variables = providerEnvVars(provider);
  return variables.length === 0 || variables.some((variable) => Boolean(env[variable]));
}

// The model each provider resolves to when nothing more specific is chosen.
// Startup resolution and post-login selection both read this, so a provider
// cannot pick one model on launch and a different one right after logging in.
// Providers absent here fall back to catalog order, which models.dev controls.
const DEFAULT_MODEL_IDS: Readonly<Record<string, string>> = {
  "openai-codex": "gpt-5.6-sol",
  openai: "gpt-5.6-sol",
  anthropic: "claude-opus-5",
  google: "gemini-helium",
  "github-copilot": "gpt-5.3-codex",
  "kimi-coding": "k3.2-flash",
  inception: "mercury-3",
  xai: "grok-4.3",
  "opencode-go": "kimi-k3.1-pro",
  zai: "glm-5.1",
  "qwen-token-plan": "qwen3.7-max",
};

export function defaultModelId(provider: string): string | undefined {
  return DEFAULT_MODEL_IDS[provider];
}

function preferredModel(providers: Iterable<string>): ModelInfo | undefined {
  for (const provider of providers) {
    const providerModels = models.filter((model) => model.provider === provider);
    if (providerModels.length === 0) continue;
    const preferredId = DEFAULT_MODEL_IDS[provider];
    const preferred = preferredId
      ? providerModels.find((model) => model.id === preferredId)
      : undefined;
    return preferred ?? providerModels[0];
  }
  return undefined;
}

// The optional provider order comes from persisted login state. Without it,
// SDK callers retain environment-aware selection.
export function defaultModelRef(
  env = process.env,
  authenticatedProviders?: Iterable<string>,
): string {
  const providers = authenticatedProviders
    ? [...authenticatedProviders]
    : [...new Set(models.map((model) => model.provider))].filter((provider) =>
        providerHasCredentials(provider, env),
      );
  // Every provider with a configured default is tried before falling back to
  // catalog order, which models.dev owns and can reorder at any time.
  const model =
    preferredModel(providers) ??
    preferredModel(Object.keys(DEFAULT_MODEL_IDS)) ??
    models[0] ??
    bundledModels[0];
  if (!model) throw new Error("No models are available");
  return modelRef(model);
}
