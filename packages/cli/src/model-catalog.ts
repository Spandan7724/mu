import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  type Credential,
  type ModelDiscoveryOptions,
  type ModelInfo,
  type PublicCatalog,
  refreshModels,
  registerModels,
} from "@mu-agent/agent";

const CACHE_VERSION = 10;
// A backstop for the whole refresh; models.dev and each provider bound their own stalls.
const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_ATTEMPTS = 2;
const DEFAULT_CATALOG_MAX_AGE_MS = 60 * 60 * 1000;

interface StoredCatalog extends PublicCatalog {
  checkedAt: string;
}

interface ModelCatalogCache {
  version: number;
  updatedAt: string;
  models: ModelInfo[];
  catalog?: StoredCatalog;
  codexClientVersion?: string | undefined;
}

type RefreshModels = (options?: ModelDiscoveryOptions) => Promise<ModelInfo[]>;

export type ModelCatalogRefreshResult =
  | {
      ok: true;
      models: ModelInfo[];
      attempts: number;
      cacheWarning?: string;
      warnings?: string[];
    }
  | {
      ok: false;
      error: string;
      attempts: number;
      fallback: "cached" | "bundled";
    };

export function modelCatalogDiagnostics(
  result: ModelCatalogRefreshResult,
  options: { includePartialWarnings?: boolean } = {},
): string[] {
  if (!result.ok) {
    return [`model discovery failed; using ${result.fallback} catalog: ${result.error}`];
  }
  return [
    ...(result.cacheWarning ? [result.cacheWarning] : []),
    ...(options.includePartialWarnings === false
      ? []
      : (result.warnings ?? []).map((warning) => `model discovery warning: ${warning}`)),
  ];
}

export interface ModelCatalogOptions {
  cacheFile?: string;
  timeoutMs?: number;
  attempts?: number;
  // How long the stored models.dev catalog is used without asking the server.
  catalogMaxAgeMs?: number;
  refresh?: RefreshModels;
  register?: (models: ModelInfo[]) => void;
  getCredentials?: (provider: string) => Promise<Credential | undefined>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isModel(value: unknown): value is ModelInfo {
  if (!isRecord(value) || !isRecord(value.pricing)) return false;
  const pricing = value.pricing;
  if (
    typeof value.provider !== "string" ||
    value.provider.length === 0 ||
    typeof value.id !== "string" ||
    value.id.length === 0 ||
    !isFiniteNonNegative(value.contextWindow) ||
    value.contextWindow === 0 ||
    !isFiniteNonNegative(value.maxOutput) ||
    value.maxOutput === 0 ||
    !Array.isArray(value.modalities) ||
    !value.modalities.includes("text") ||
    !value.modalities.every((item) => item === "text" || item === "image")
  ) {
    return false;
  }
  if (value.name !== undefined && typeof value.name !== "string") return false;
  if (value.family !== undefined && typeof value.family !== "string") return false;
  if (
    value.api !== undefined &&
    ![
      "anthropic-messages",
      "google-generative-ai",
      "google-vertex",
      "openai-completions",
      "openai-responses",
    ].includes(String(value.api))
  ) {
    return false;
  }
  if (value.baseUrl !== undefined && typeof value.baseUrl !== "string") return false;
  if (value.thinking !== undefined && typeof value.thinking !== "boolean") return false;
  if (
    value.thinkingLevels !== undefined &&
    (!Array.isArray(value.thinkingLevels) ||
      value.thinkingLevels.length === 0 ||
      value.thinkingLevels.length > 64 ||
      !value.thinkingLevels.every((level) => typeof level === "string" && level.length > 0))
  ) {
    return false;
  }
  if (
    value.defaultThinkingLevel !== undefined &&
    (typeof value.defaultThinkingLevel !== "string" ||
      value.defaultThinkingLevel.length === 0 ||
      (Array.isArray(value.thinkingLevels) &&
        !value.thinkingLevels.includes(value.defaultThinkingLevel)))
  ) {
    return false;
  }
  if (
    value.thinkingMode !== undefined &&
    value.thinkingMode !== "adaptive" &&
    value.thinkingMode !== "budget"
  ) {
    return false;
  }
  return ["input", "output", "cacheRead", "cacheWrite"].every((key) =>
    isFiniteNonNegative(pricing[key]),
  );
}

function parseCache(raw: string, file: string): ModelCatalogCache {
  const parsed: unknown = JSON.parse(raw);
  if (
    !isRecord(parsed) ||
    parsed.version !== CACHE_VERSION ||
    typeof parsed.updatedAt !== "string" ||
    !Array.isArray(parsed.models) ||
    parsed.models.length === 0 ||
    parsed.models.length > 10_000 ||
    !parsed.models.every(isModel)
  ) {
    throw new Error(`Invalid model catalog cache at ${file}`);
  }
  const cache = parsed as unknown as ModelCatalogCache;
  if (cache.catalog !== undefined && !isStoredCatalog(cache.catalog)) delete cache.catalog;
  return cache;
}

function catalogIsFresh(catalog: StoredCatalog, maxAgeMs: number): boolean {
  const age = Date.now() - Date.parse(catalog.checkedAt);
  return age >= 0 && age < maxAgeMs;
}

function isStoredCatalog(value: unknown): value is StoredCatalog {
  return (
    isRecord(value) &&
    typeof value.checkedAt === "string" &&
    !Number.isNaN(Date.parse(value.checkedAt)) &&
    (value.etag === undefined || typeof value.etag === "string") &&
    Array.isArray(value.providers) &&
    value.providers.every((provider) => typeof provider === "string") &&
    Array.isArray(value.models) &&
    value.models.length > 0 &&
    value.models.length <= 10_000 &&
    value.models.every(isModel)
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function saveCache(
  file: string,
  models: ModelInfo[],
  catalog: StoredCatalog | undefined,
  codexClientVersion: string | undefined,
): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const temporary = join(dirname(file), `.${basename(file)}.${process.pid}.${randomUUID()}.tmp`);
  const body: ModelCatalogCache = {
    version: CACHE_VERSION,
    codexClientVersion,
    updatedAt: new Date().toISOString(),
    models,
    ...(catalog ? { catalog } : {}),
  };
  try {
    await writeFile(temporary, `${JSON.stringify(body, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    await rename(temporary, file);
  } finally {
    await unlink(temporary).catch(() => {});
  }
}

export function modelCatalogCachePath(home = homedir()): string {
  return join(home, ".mu", "models.json");
}

export class ModelCatalog {
  private readonly cacheFile: string;
  private readonly timeoutMs: number;
  private readonly attempts: number;
  private readonly catalogMaxAgeMs: number;
  private readonly refreshModels: RefreshModels;
  private readonly registerModels: (models: ModelInfo[]) => void;
  private readonly getCredentials:
    | ((provider: string) => Promise<Credential | undefined>)
    | undefined;
  private inFlight: Promise<ModelCatalogRefreshResult> | undefined;
  private refreshController: AbortController | undefined;
  private lastResult: ModelCatalogRefreshResult | undefined;
  private cachedModels = 0;
  private cacheIssue: string | undefined;
  private codexClientVersion: string | undefined;
  private catalog: StoredCatalog | undefined;

  constructor(options: ModelCatalogOptions = {}) {
    this.cacheFile = options.cacheFile ?? modelCatalogCachePath();
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.attempts = Math.max(1, options.attempts ?? DEFAULT_ATTEMPTS);
    this.catalogMaxAgeMs = options.catalogMaxAgeMs ?? DEFAULT_CATALOG_MAX_AGE_MS;
    this.refreshModels = options.refresh ?? refreshModels;
    this.registerModels = options.register ?? registerModels;
    this.getCredentials = options.getCredentials;
  }

  get isRefreshing(): boolean {
    return this.inFlight !== undefined;
  }

  get hasFreshModels(): boolean {
    return this.lastResult?.ok === true;
  }

  get fallback(): "cached" | "bundled" {
    return this.cachedModels > 0 ? "cached" : "bundled";
  }

  get cacheWarning(): string | undefined {
    return this.cacheIssue;
  }

  async loadCache(): Promise<number> {
    try {
      const cache = parseCache(await readFile(this.cacheFile, "utf8"), this.cacheFile);
      this.registerModels(cache.models);
      this.cachedModels = cache.models.length;
      this.catalog = cache.catalog;
      this.codexClientVersion = cache.codexClientVersion;
      this.cacheIssue = undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        this.cacheIssue = errorMessage(error);
      }
      this.cachedModels = 0;
    }
    return this.cachedModels;
  }

  refresh(): Promise<ModelCatalogRefreshResult> {
    if (this.inFlight) return this.inFlight;
    const controller = new AbortController();
    const operation = this.performRefresh(controller.signal);
    this.refreshController = controller;
    this.inFlight = operation;
    void operation.finally(() => {
      if (this.inFlight === operation) {
        this.inFlight = undefined;
        this.refreshController = undefined;
      }
    });
    return operation;
  }

  async ensureFresh(): Promise<ModelCatalogRefreshResult> {
    if (this.lastResult?.ok) return this.lastResult;
    return this.inFlight ?? this.refresh();
  }

  stop(): void {
    this.refreshController?.abort();
  }

  private async performRefresh(stopSignal: AbortSignal): Promise<ModelCatalogRefreshResult> {
    let lastError: unknown;
    let attemptsMade = 0;
    for (let attempt = 1; attempt <= this.attempts; attempt++) {
      attemptsMade = attempt;
      try {
        const warnings: string[] = [];
        const previous = this.catalog;
        let catalog = previous;
        const models = await this.refreshModels({
          signal: AbortSignal.any([stopSignal, AbortSignal.timeout(this.timeoutMs)]),
          ...(this.getCredentials ? { getCredentials: this.getCredentials } : {}),
          codexClientVersion: this.codexClientVersion,
          onCodexClientVersion: (version) => {
            this.codexClientVersion = version;
          },
          onWarning: (warning) => warnings.push(warning),
          ...(previous
            ? {
                catalog: previous,
                reuseCatalog: catalogIsFresh(previous, this.catalogMaxAgeMs),
              }
            : {}),
          onCatalog: (current) => {
            catalog = { ...current, checkedAt: new Date().toISOString() };
          },
        });
        this.registerModels(models);
        this.catalog = catalog;
        let cacheWarning: string | undefined;
        try {
          await saveCache(this.cacheFile, models, catalog, this.codexClientVersion);
          this.cachedModels = models.length;
          this.cacheIssue = undefined;
        } catch (error) {
          cacheWarning = `could not save model cache: ${errorMessage(error)}`;
          this.cacheIssue = cacheWarning;
        }
        const result: ModelCatalogRefreshResult = {
          ok: true,
          models,
          attempts: attempt,
          ...(cacheWarning ? { cacheWarning } : {}),
          ...(warnings.length > 0 ? { warnings } : {}),
        };
        this.lastResult = result;
        return result;
      } catch (error) {
        lastError = error;
        if (stopSignal.aborted) break;
      }
    }
    const result: ModelCatalogRefreshResult = {
      ok: false,
      error: errorMessage(lastError),
      attempts: attemptsMade,
      fallback: this.fallback,
    };
    this.lastResult = result;
    return result;
  }
}

export async function initializeModelCatalog(
  options: ModelCatalogOptions = {},
): Promise<ModelCatalog> {
  const catalog = new ModelCatalog(options);
  await catalog.loadCache();
  void catalog.refresh();
  return catalog;
}
