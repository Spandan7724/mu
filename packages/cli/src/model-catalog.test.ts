import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelDiscoveryOptions, ModelInfo } from "@mu-agent/agent";
import { ModelCatalog, modelCatalogCachePath, modelCatalogDiagnostics } from "./model-catalog.ts";

function model(id: string): ModelInfo {
  return {
    provider: "openai",
    id,
    name: id,
    contextWindow: 400_000,
    maxOutput: 128_000,
    modalities: ["text", "image"],
    thinking: true,
    thinkingLevels: ["none", "low", "xhigh"],
    defaultThinkingLevel: "none",
    pricing: {
      input: 1,
      output: 2,
      cacheRead: 0.1,
      cacheWrite: 0,
    },
  };
}

function cacheBody(models: ModelInfo[]): string {
  return JSON.stringify({
    version: 10,
    updatedAt: "2026-07-27T00:00:00.000Z",
    models,
  });
}

describe("model catalog cache", () => {
  test("lives under ~/.mu", () => {
    expect(modelCatalogCachePath("/users/test")).toBe(join("/users/test", ".mu", "models.json"));
  });

  test("a successful refresh is persisted privately and loads on the next launch", async () => {
    const root = await mkdtemp(join(tmpdir(), "mu-model-catalog-"));
    const file = join(root, ".mu", "models.json");
    const discovered = [model("gpt-new")];
    const firstRegistered: ModelInfo[][] = [];
    const first = new ModelCatalog({
      cacheFile: file,
      refresh: async (options) => {
        options?.onCodexClientVersion?.("1.2.3");
        return discovered;
      },
      register: (models) => firstRegistered.push(models),
    });

    const refreshed = await first.refresh();
    expect(refreshed.ok).toBe(true);
    expect(firstRegistered).toEqual([discovered]);
    expect((await stat(file)).mode & 0o777).toBe(0o600);

    const stored = JSON.parse(await readFile(file, "utf8")) as {
      version: number;
      models: ModelInfo[];
    };
    expect(stored.version).toBe(10);
    expect(stored.models).toEqual(discovered);

    const secondRegistered: ModelInfo[][] = [];
    const second = new ModelCatalog({
      cacheFile: file,
      refresh: async (options) => {
        expect(options?.codexClientVersion).toBe("1.2.3");
        return discovered;
      },
      register: (models) => secondRegistered.push(models),
    });
    expect(await second.loadCache()).toBe(1);
    expect(secondRegistered).toEqual([discovered]);
    expect(second.fallback).toBe("cached");
    expect((await second.refresh()).ok).toBe(true);
  });

  test("the public catalog is reused for an hour, then revalidated with its etag", async () => {
    const root = await mkdtemp(join(tmpdir(), "mu-model-catalog-"));
    const file = join(root, ".mu", "models.json");
    const publicCatalog = { etag: 'W/"v1"', providers: ["openai"], models: [model("gpt-public")] };
    const calls: ModelDiscoveryOptions[] = [];
    const refresh = async (options?: ModelDiscoveryOptions) => {
      if (options) calls.push(options);
      if (!options?.catalog) options?.onCatalog?.(publicCatalog);
      return [model("gpt-public")];
    };

    await new ModelCatalog({ cacheFile: file, refresh, register: () => {} }).refresh();
    expect(calls[0]?.catalog).toBeUndefined();

    const reopened = new ModelCatalog({ cacheFile: file, refresh, register: () => {} });
    await reopened.loadCache();
    await reopened.refresh();
    expect(calls[1]?.catalog).toMatchObject(publicCatalog);
    expect(calls[1]?.reuseCatalog).toBe(true);

    const stale = new ModelCatalog({
      cacheFile: file,
      catalogMaxAgeMs: 0,
      refresh,
      register: () => {},
    });
    await stale.loadCache();
    await stale.refresh();
    expect(calls[2]?.catalog?.etag).toBe('W/"v1"');
    expect(calls[2]?.reuseCatalog).toBe(false);
  });

  test("a confirmed catalog restarts the freshness window", async () => {
    const root = await mkdtemp(join(tmpdir(), "mu-model-catalog-"));
    const file = join(root, ".mu", "models.json");
    const publicCatalog = { providers: ["openai"], models: [model("gpt-public")] };
    const old = "2026-01-01T00:00:00.000Z";
    await mkdir(join(root, ".mu"), { recursive: true });
    await writeFile(
      file,
      JSON.stringify({
        version: 10,
        updatedAt: old,
        models: [model("gpt-public")],
        catalog: { ...publicCatalog, checkedAt: old },
      }),
    );
    const catalog = new ModelCatalog({
      cacheFile: file,
      refresh: async (options) => {
        expect(options?.reuseCatalog).toBe(false);
        if (options?.catalog) options.onCatalog?.(options.catalog);
        return [model("gpt-public")];
      },
      register: () => {},
    });
    await catalog.loadCache();
    await catalog.refresh();

    const saved = JSON.parse(await readFile(file, "utf8")) as { catalog: { checkedAt: string } };
    expect(Date.parse(saved.catalog.checkedAt)).toBeGreaterThan(Date.parse(old));
  });

  test("a malformed cache is ignored without poisoning the registry", async () => {
    const root = await mkdtemp(join(tmpdir(), "mu-model-catalog-bad-"));
    const file = join(root, "models.json");
    await writeFile(file, JSON.stringify({ version: 3, models: [{ id: "broken" }] }));
    const registered: ModelInfo[][] = [];
    const catalog = new ModelCatalog({
      cacheFile: file,
      refresh: async () => [],
      register: (models) => registered.push(models),
    });

    expect(await catalog.loadCache()).toBe(0);
    expect(registered).toEqual([]);
    expect(catalog.fallback).toBe("bundled");
    expect(catalog.cacheWarning).toContain("Invalid model catalog cache");
  });

  test("ignores the previous cache version after bundled compatibility metadata changes", async () => {
    const root = await mkdtemp(join(tmpdir(), "mu-model-catalog-stale-"));
    const file = join(root, "models.json");
    await writeFile(
      file,
      JSON.stringify({
        version: 5,
        updatedAt: "2026-07-27T00:00:00.000Z",
        models: [model("gpt-stale")],
      }),
    );
    const registered: ModelInfo[][] = [];
    const catalog = new ModelCatalog({
      cacheFile: file,
      refresh: async () => [],
      register: (models) => registered.push(models),
    });

    expect(await catalog.loadCache()).toBe(0);
    expect(registered).toEqual([]);
    expect(catalog.fallback).toBe("bundled");
  });

  test("a cached fallback survives a failed remote refresh", async () => {
    const root = await mkdtemp(join(tmpdir(), "mu-model-catalog-offline-"));
    const file = join(root, "models.json");
    await writeFile(file, cacheBody([model("gpt-cached")]));
    let attempts = 0;
    const catalog = new ModelCatalog({
      cacheFile: file,
      attempts: 2,
      refresh: async () => {
        attempts++;
        throw new Error("offline");
      },
      register: () => {},
    });
    await catalog.loadCache();

    const result = await catalog.refresh();
    expect(result).toEqual({
      ok: false,
      error: "offline",
      attempts: 2,
      fallback: "cached",
    });
    expect(attempts).toBe(2);
  });

  test("concurrent callers share one refresh and a successful result stays fresh", async () => {
    const root = await mkdtemp(join(tmpdir(), "mu-model-catalog-flight-"));
    let calls = 0;
    let release: (() => void) | undefined;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const catalog = new ModelCatalog({
      cacheFile: join(root, "models.json"),
      refresh: async () => {
        calls++;
        await blocked;
        return [model("gpt-shared")];
      },
      register: () => {},
    });

    const first = catalog.refresh();
    const second = catalog.refresh();
    expect(first).toBe(second);
    expect(catalog.isRefreshing).toBe(true);
    release?.();
    expect((await first).ok).toBe(true);
    expect(catalog.hasFreshModels).toBe(true);
    expect((await catalog.ensureFresh()).ok).toBe(true);
    expect(calls).toBe(1);
  });

  test("a transient failure retries before falling back", async () => {
    const root = await mkdtemp(join(tmpdir(), "mu-model-catalog-retry-"));
    let calls = 0;
    const catalog = new ModelCatalog({
      cacheFile: join(root, "models.json"),
      attempts: 2,
      refresh: async () => {
        calls++;
        if (calls === 1) throw new Error("temporary");
        return [model("gpt-recovered")];
      },
      register: () => {},
    });

    const result = await catalog.refresh();
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.attempts).toBe(2);
    expect(calls).toBe(2);
  });

  test("passes credentials to discovery and reports partial warnings", async () => {
    const root = await mkdtemp(join(tmpdir(), "mu-model-catalog-options-"));
    const credential = { type: "apiKey" as const, apiKey: "secret" };
    let resolvedProvider = "";
    const catalog = new ModelCatalog({
      cacheFile: join(root, "models.json"),
      getCredentials: async (provider) => {
        resolvedProvider = provider;
        return credential;
      },
      refresh: async (options) => {
        expect(await options?.getCredentials?.("future-provider")).toEqual(credential);
        options?.onWarning?.("secondary catalog unavailable");
        return [model("gpt-discovered")];
      },
      register: () => {},
    });

    const result = await catalog.refresh();

    expect(resolvedProvider).toBe("future-provider");
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.warnings).toEqual(["secondary catalog unavailable"]);
  });

  test("stop aborts an in-flight background refresh without retrying", async () => {
    const root = await mkdtemp(join(tmpdir(), "mu-model-catalog-stop-"));
    let calls = 0;
    const catalog = new ModelCatalog({
      cacheFile: join(root, "models.json"),
      attempts: 2,
      refresh: async (options) => {
        calls++;
        await new Promise<void>((_resolve, reject) => {
          options?.signal?.addEventListener(
            "abort",
            () => reject(options.signal?.reason ?? new Error("aborted")),
            { once: true },
          );
        });
        return [];
      },
      register: () => {},
    });

    const refresh = catalog.refresh();
    catalog.stop();
    const result = await refresh;
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.attempts).toBe(1);
    expect(calls).toBe(1);
  });
});

describe("model catalog diagnostics", () => {
  test("headless output suppresses partial provider warnings", () => {
    const result = {
      ok: true as const,
      models: [model("gpt-new")],
      attempts: 1,
      warnings: ["Could not discover github-copilot models: catalog returned no models"],
    };

    expect(modelCatalogDiagnostics(result, { includePartialWarnings: false })).toEqual([]);
    expect(modelCatalogDiagnostics(result)).toEqual([
      "model discovery warning: Could not discover github-copilot models: catalog returned no models",
    ]);
  });

  test("fatal fallback and cache diagnostics remain visible", () => {
    expect(
      modelCatalogDiagnostics(
        { ok: false, error: "offline", attempts: 2, fallback: "cached" },
        { includePartialWarnings: false },
      ),
    ).toEqual(["model discovery failed; using cached catalog: offline"]);
    expect(
      modelCatalogDiagnostics(
        {
          ok: true,
          models: [model("gpt-new")],
          attempts: 1,
          cacheWarning: "could not save model cache: read-only",
        },
        { includePartialWarnings: false },
      ),
    ).toEqual(["could not save model cache: read-only"]);
  });
});
