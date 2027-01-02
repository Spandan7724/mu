import { afterEach, describe, expect, test } from "bun:test";
import {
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
import { addUsage, computeCostUsd, zeroUsage } from "./cost.ts";
import { discoverGitHubCopilotModels } from "./providers/github-copilot.ts";
import { CODEX_CLIENT_VERSION_FLOOR, openaiCodex } from "./providers/openai.ts";
import type { ModelInfo, Provider } from "./types.ts";

const codingPlanFallbacks = {
  "openai-codex": "gpt-5.6-sol",
  "github-copilot": "gpt-5.3-codex",
  "kimi-coding": "k3.2-flash",
  openrouter: "auto",
  xai: "grok-4.3",
  zai: "glm-5.4",
  "qwen-token-plan": "qwen3.7-max",
} as const;

describe("catalog", () => {
  test("finds model by provider/id ref", () => {
    const model = findModel("anthropic/claude-opus-5");
    expect(model?.id).toBe("claude-opus-5");
    expect(model?.pricing.input).toBe(5);
  });

  test("bundles documented Inception models and reasoning defaults", () => {
    for (const [id, contextWindow, maxOutput, defaultThinkingLevel] of [
      ["mercury-3", 1_000_000, 131_072, "low"],
      ["mercury-2.5", 260_000, 65_536, "medium"],
      ["mercury-2", 128_000, 50_000, "medium"],
    ] as const) {
      expect(findModel(`inception/${id}`)).toMatchObject({
        provider: "inception",
        api: "openai-completions",
        modalities: ["text"],
        contextWindow,
        maxOutput,
        thinking: true,
        thinkingLevels: ["instant", "low", "medium", "high"],
        defaultThinkingLevel,
      });
    }
  });

  test("discovers Inception public metadata without losing documented reasoning levels", async () => {
    const discovered = await discoverModels({
      providers: [],
      fetch: async () =>
        Response.json({
          inception: {
            models: {
              "mercury-3": {
                tool_call: true,
                reasoning: true,
                reasoning_options: [{ type: "effort", values: ["low", "medium", "high"] }],
                limit: { context: 1_000_000, output: 131_072 },
                modalities: { input: ["text"], output: ["text"] },
                cost: { input: 0.1, output: 0.35, cache_read: 0.01 },
              },
              "mercury-edit-2": { tool_call: false, limit: { context: 32000, output: 8192 } },
            },
          },
        }),
    });
    expect(discovered).toHaveLength(1);
    expect(discovered[0]).toMatchObject({
      provider: "inception",
      id: "mercury-3",
      baseUrl: "https://api.inceptionlabs.ai/v1",
      thinkingLevels: ["instant", "low", "medium", "high"],
      defaultThinkingLevel: "low",
      pricing: { input: 0.1, output: 0.35, cacheRead: 0.01, cacheWrite: 0 },
    });
  });

  test("finds model by bare id", () => {
    expect(findModel("gemini-helium")?.provider).toBe("google");
  });

  test("an unlisted id on a known provider is a guessed entry marked inferred", () => {
    const guessed = findModel("anthropic/claude-not-a-real-model");
    expect(guessed?.inferred).toBe(true);
    expect(findModel("anthropic/claude-opus-5")?.inferred).toBeUndefined();
  });

  test("unknown ref yields undefined", () => {
    expect(findModel("nope/nothing")).toBeUndefined();
  });

  test("all catalog entries have pricing and a ref", () => {
    for (const model of listModels()) {
      expect(model.pricing.input).toBeGreaterThanOrEqual(0);
      expect(modelRef(model)).toContain("/");
    }
  });

  test("bundles Codex-compatible ChatGPT-plan reasoning metadata", () => {
    const expected = {
      "gpt-5.6-sol": {
        defaultThinkingLevel: "low",
        thinkingLevels: ["low", "medium", "high", "xhigh", "max"],
      },
      "gpt-5.6-terra": {
        defaultThinkingLevel: "medium",
        thinkingLevels: ["low", "medium", "high", "xhigh", "max"],
      },
      "gpt-5.6-luna": {
        defaultThinkingLevel: "medium",
        thinkingLevels: ["low", "medium", "high", "xhigh", "max"],
      },
    } as const;
    for (const [id, metadata] of Object.entries(expected)) {
      expect(findModel(`openai-codex/${id}`)).toMatchObject({
        contextWindow: 272_000,
        ...metadata,
      });
    }
  });

  test("discovers compatible provider models and maps their metadata", async () => {
    const payload = {
      anthropic: {
        models: {
          usable: {
            id: "claude-test",
            name: "Claude Test",
            tool_call: true,
            reasoning: true,
            reasoning_options: [{ type: "effort", values: ["low", "high"] }],
            limit: { context: 200_000, output: 32_000 },
            modalities: { input: ["text", "image"], output: ["text"] },
            cost: { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 },
          },
          embedding: {
            id: "embedding-test",
            tool_call: false,
            limit: { context: 8192, output: 1 },
          },
        },
      },
      openai: {
        models: {
          deprecated: {
            id: "gpt-old",
            status: "deprecated",
            tool_call: true,
            limit: { context: 100_000, output: 10_000 },
          },
        },
      },
      google: {
        models: {
          usable: {
            id: "gemini-test",
            name: "Gemini Test",
            tool_call: true,
            reasoning: false,
            limit: { context: 1_000_000, output: 64_000 },
            modalities: { input: ["text"], output: ["text"] },
          },
        },
      },
    };
    const mockFetch = async () => Response.json(payload);

    const discovered = await discoverModels({ fetch: mockFetch });

    expect(discovered.map(modelRef)).toEqual(["anthropic/claude-test", "google/gemini-test"]);
    expect(discovered[0]).toMatchObject({
      contextWindow: 200_000,
      maxOutput: 32_000,
      modalities: ["text", "image"],
      thinking: true,
      thinkingMode: "adaptive",
      pricing: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
    });
    expect(discovered[1]?.pricing).toEqual({
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
    });
  });

  test("keeps the existing catalog when a refresh fails", async () => {
    const before = listModels().map(modelRef);
    const mockFetch = async () => new Response("unavailable", { status: 503 });

    await expect(refreshModels({ fetch: mockFetch })).rejects.toThrow("503");
    expect(listModels().map(modelRef)).toEqual(before);
  });

  test("preserves model-specific reasoning efforts from public metadata", async () => {
    const discovered = await discoverModels({
      fetch: async () =>
        Response.json({
          openai: {
            models: {
              specific: {
                id: "gpt-specific",
                tool_call: true,
                reasoning: true,
                reasoning_options: [
                  {
                    type: "effort",
                    values: ["none", "minimal", "low", "xhigh", "default", null],
                  },
                ],
                limit: { context: 200_000, output: 32_000 },
                modalities: { input: ["text"], output: ["text"] },
              },
            },
          },
        }),
    });

    expect(discovered[0]?.thinkingLevels).toEqual(["none", "minimal", "low", "xhigh"]);
  });

  test("keeps each model's family from public metadata", async () => {
    const entry = (id: string, family?: string) => ({
      id,
      ...(family === undefined ? {} : { family }),
      tool_call: true,
      limit: { context: 200_000, output: 32_000 },
    });
    const discovered = await discoverModels({
      fetch: async () =>
        Response.json({
          openrouter: {
            models: {
              a: entry("anthropic/claude-opus-5", "claude-opus"),
              b: entry("unnamed"),
              c: entry("blank", ""),
            },
          },
        }),
    });
    expect(discovered.map((model) => model.family)).toEqual(["claude-opus", undefined, undefined]);
  });

  test("a family covers its own lines, and first-party providers stand in for a missing one", () => {
    const model = (provider: string, family?: string): ModelInfo => ({
      provider,
      id: "m",
      ...(family ? { family } : {}),
      contextWindow: 1,
      maxOutput: 1,
      modalities: ["text"],
      pricing: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    });
    expect(inModelFamily(model("openrouter", "gpt-codex"), "gpt")).toBe(true);
    expect(inModelFamily(model("github-copilot", "o-mini"), "gpt", "o")).toBe(true);
    expect(inModelFamily(model("google", "gemma"), "gemini")).toBe(false);
    expect(inModelFamily(model("google-vertex", "claude-opus"), "gemini")).toBe(false);
    expect(inModelFamily(model("openai-codex"), "gpt")).toBe(true);
    expect(inModelFamily(model("google"), "gemini")).toBe(true);
    expect(inModelFamily(model("google-vertex"), "gemini")).toBe(false);
    expect(inModelFamily(model("openrouter"), "gpt")).toBe(false);
  });

  test("bundled models carry their family", () => {
    expect(findModel("openai/gpt-5.1")?.family).toBe("gpt");
    expect(findModel("google/gemini-helium")?.family).toBe("gemini");
    expect(findModel("anthropic/claude-opus-5")?.family).toBe("claude-opus");
  });
});

describe("cost", () => {
  test("computes usd from per-Mtok pricing", () => {
    const cost = computeCostUsd(
      { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
      {
        inputTokens: 1_000_000,
        outputTokens: 100_000,
        cacheReadTokens: 200_000,
        cacheWriteTokens: 100_000,
      },
    );
    expect(cost).toBeCloseTo(5 + 2.5 + 0.1 + 0.625, 10);
  });

  test("addUsage sums fields", () => {
    const a = { ...zeroUsage(), inputTokens: 1, costUsd: 0.5 };
    const b = { ...zeroUsage(), inputTokens: 2, costUsd: 0.25 };
    expect(addUsage(a, b).inputTokens).toBe(3);
    expect(addUsage(a, b).costUsd).toBeCloseTo(0.75, 10);
  });
});

describe("credential-aware default model", () => {
  test("prefers a provider the user actually has a key for", () => {
    expect(defaultModelRef({ OPENAI_API_KEY: "x" })).toBe("openai/gpt-5.6-sol");
    expect(defaultModelRef({ INCEPTION_API_KEY: "x" })).toBe("inception/mercury-3");
    expect(defaultModelRef({}, ["inception"])).toBe("inception/mercury-3");
    expect(defaultModelId("inception")).toBe("mercury-3");
    expect(defaultModelRef({ ANTHROPIC_API_KEY: "x" }).startsWith("anthropic/")).toBe(true);
    expect(defaultModelRef({ GEMINI_API_KEY: "x" }).startsWith("google/")).toBe(true);
  });

  test("uses GPT-5.6 Sol for a ChatGPT plan and as the unauthenticated fallback", () => {
    expect(defaultModelRef({}, ["openai-codex"])).toBe("openai-codex/gpt-5.6-sol");
    expect(defaultModelRef({})).toBe("openai-codex/gpt-5.6-sol");
  });

  // The last-resort fallback used to grab models[0], i.e. whatever models.dev
  // happened to list first. It now walks the providers that have a configured
  // default, so the choice cannot move when the upstream catalog is reordered.
  test("falls back to a provider with a configured default, not catalog order", () => {
    const ref = defaultModelRef({}, ["a-provider-with-no-models"]);
    const separator = ref.indexOf("/");
    expect(defaultModelId(ref.slice(0, separator))).toBe(ref.slice(separator + 1));
  });

  test("reports per-provider credential availability", () => {
    expect(providerHasCredentials("openai", { OPENAI_API_KEY: "x" })).toBe(true);
    expect(providerHasCredentials("openai", {})).toBe(false);
    expect(providerHasCredentials("inception", { INCEPTION_API_KEY: "x" })).toBe(true);
    expect(providerHasCredentials("inception", {})).toBe(false);
    expect(providerHasCredentials("openai-codex", { OPENAI_API_KEY: "x" })).toBe(false);
    expect(providerHasCredentials("llama-cpp", {})).toBe(true);
    // An unknown/custom provider is not gated on a key we do not know about.
    expect(providerHasCredentials("custom", {})).toBe(true);
  });
});

describe("catalog refresh merges rather than replaces", () => {
  // The catalog is process-global, so a refresh here would otherwise leak into
  // every other test that resolves a model.
  const snapshot = listModels();
  afterEach(() => registerModels(snapshot));

  test("preserves plan defaults and normalizes the Auto route on refresh", async () => {
    const item = (id: string) => ({
      id,
      tool_call: true,
      limit: { context: 128000, output: 8192 },
    });
    await refreshModels({
      providers: [],
      fetch: async () =>
        Response.json({
          openrouter: { models: { auto: item("openrouter/auto") } },
          "zai-coding-plan": { models: { a: item("glm-5.3"), b: item("glm-5.4") } },
        }),
    });
    expect(findModel("openrouter/auto")?.id).toBe("auto");
    expect(findModel("openrouter/openrouter/auto")?.id).toBe("auto");
    // The plan's own list decides: a model it dropped is not offered again.
    expect(
      listModels()
        .filter((model) => model.provider === "zai")
        .map((model) => model.id),
    ).toEqual(["glm-5.3", "glm-5.4"]);
    expect(defaultModelId("zai")).toBe("glm-5.4");
    expect(defaultModelId("qwen-token-plan")).toBe("qwen3.7-max");
  });

  test("a partial upstream response keeps bundled models usable", async () => {
    // Only Google responds — Anthropic and OpenAI must survive.
    const payload = {
      google: {
        models: {
          usable: {
            id: "gemini-only",
            tool_call: true,
            limit: { context: 1_000_000, output: 64_000 },
            modalities: { input: ["text"], output: ["text"] },
          },
        },
      },
    };
    await refreshModels({ fetch: async () => Response.json(payload) });

    expect(findModel("anthropic/claude-opus-5")).toBeDefined();
    expect(findModel("openai/gpt-5.1")).toBeDefined();
    expect(findModel("google/gemini-only")).toBeDefined();
  });

  test("discovered entries override bundled ones of the same id", async () => {
    const payload = {
      anthropic: {
        models: {
          opus: {
            id: "claude-opus-5",
            name: "Claude Opus 5 (refreshed)",
            tool_call: true,
            limit: { context: 2_000_000, output: 128_000 },
            modalities: { input: ["text"], output: ["text"] },
            cost: { input: 7, output: 30 },
          },
        },
      },
    };
    await refreshModels({ fetch: async () => Response.json(payload) });

    const model = findModel("anthropic/claude-opus-5");
    expect(model?.contextWindow).toBe(2_000_000);
    expect(model?.pricing.input).toBe(7);
  });

  test("an authenticated provider catalog is authoritative for that provider", async () => {
    const planModel: ModelInfo = {
      provider: "openai-codex",
      id: "gpt-5.6-terra",
      contextWindow: 300_000,
      maxOutput: 100_000,
      modalities: ["text"],
      pricing: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };
    const provider = {
      id: "openai-codex",
      discoverModels: async () => [planModel],
    } as unknown as Provider;
    await refreshModels({
      providers: [provider],
      fetch: async () =>
        Response.json({
          google: {
            models: {
              usable: {
                id: "gemini-plan-test",
                tool_call: true,
                limit: { context: 1_000_000, output: 64_000 },
              },
            },
          },
        }),
    });

    expect(findModel("openai-codex/gpt-5.6-terra")).toEqual(planModel);
    expect(findModel("openai-codex/gpt-5.6-sol")).toBeUndefined();
    expect(findModel("anthropic/claude-opus-5")).toBeDefined();
  });

  test("one failed source does not discard a successful provider catalog", async () => {
    const warnings: string[] = [];
    const providerModel: ModelInfo = {
      provider: "future",
      id: "future-model",
      contextWindow: 100_000,
      maxOutput: 10_000,
      modalities: ["text"],
      pricing: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };
    const provider = {
      id: "future",
      discoverModels: async () => [providerModel],
    } as unknown as Provider;

    const discovered = await discoverModels({
      providers: [provider],
      fetch: async () => {
        throw new Error("models.dev is offline");
      },
      onWarning: (warning) => warnings.push(warning),
    });

    expect(discovered).toEqual([providerModel]);
    expect(warnings).toEqual(["models.dev is offline"]);
  });

  test("a provider failing before the public catalog answers is a warning, not an unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const warnings: string[] = [];
      const provider = {
        id: "offline",
        discoverModels: async () => {
          throw new Error("getaddrinfo ENOTFOUND");
        },
      } as unknown as Provider;
      const discovered = await discoverModels({
        providers: [provider],
        fetch: async () => {
          await new Promise((resolve) => setTimeout(resolve, 20));
          return Response.json({
            google: {
              models: {
                usable: {
                  id: "slow-catalog-test",
                  tool_call: true,
                  limit: { context: 1, output: 1 },
                },
              },
            },
          });
        },
        onWarning: (warning) => warnings.push(warning),
      });
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(discovered.map((model) => model.id)).toContain("slow-catalog-test");
      expect(warnings).toEqual(["getaddrinfo ENOTFOUND"]);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("an empty Codex account catalog keeps bundled plan models and is reported", async () => {
    const warnings: string[] = [];
    await refreshModels({
      providers: [openaiCodex],
      getCredentials: async () => ({
        type: "oauth",
        accessToken: "access",
        accountId: "account",
      }),
      fetch: async (input) =>
        String(input).includes("backend-api/codex/models")
          ? Response.json({ models: [] })
          : Response.json({
              google: {
                models: {
                  usable: {
                    id: "gemini-fallback-test",
                    tool_call: true,
                    limit: { context: 1_000_000, output: 64_000 },
                  },
                },
              },
            }),
      onWarning: (warning) => warnings.push(warning),
    });

    expect(findModel("openai-codex/gpt-5.6-sol")).toBeDefined();
    expect(findModel("openai-codex/gpt-5.6-terra")).toBeDefined();
    expect(warnings).toEqual([
      `Codex version lookup failed; using bundled client ${CODEX_CLIENT_VERSION_FLOOR}`,
      `Could not discover ChatGPT models: catalog returned no models for Codex client ${CODEX_CLIENT_VERSION_FLOOR}`,
    ]);
  });

  test("an npm outage cannot remove models from a legacy ChatGPT catalog", async () => {
    const cached = { ...(findModel("openai-codex/gpt-5.6-sol") as ModelInfo), id: "gpt-cached" };
    registerModels([cached]);
    const warnings: string[] = [];
    let calls = 0;
    await refreshModels({
      providers: [openaiCodex],
      catalog: {
        providers: ["google"],
        models: [{ ...cached, provider: "google", id: "gemini-offline-test" }],
      },
      reuseCatalog: true,
      getCredentials: async () => ({ type: "oauth", accessToken: "test", accountId: "test" }),
      fetch: async (input) => {
        if (String(input).includes("npmjs")) throw new Error("offline");
        calls++;
        return Response.json({ models: [{ slug: "gpt-old", context_window: 100000 }] });
      },
      onWarning: (warning) => warnings.push(warning),
    });
    expect(calls).toBe(0);
    expect(findModel("openai-codex/gpt-cached")).toEqual(cached);
    expect(warnings[0]).toContain("keeping cached");
  });

  test("empty provider discovery preserves every coding-plan fallback", async () => {
    const warnings: string[] = [];
    const providers = Object.keys(codingPlanFallbacks).map(
      (id) =>
        ({
          id,
          discoverModels: async () => [],
        }) as unknown as Provider,
    );
    await refreshModels({
      providers,
      fetch: async () =>
        Response.json({
          google: {
            models: {
              usable: {
                id: "gemini-provider-fallback-test",
                tool_call: true,
                limit: { context: 1_000_000, output: 64_000 },
              },
            },
          },
        }),
      onWarning: (warning) => warnings.push(warning),
    });

    for (const [provider, model] of Object.entries(codingPlanFallbacks)) {
      expect(findModel(`${provider}/${model}`)).toBeDefined();
      expect(warnings).toContain(
        `Could not discover ${provider} models: catalog returned no models`,
      );
    }
  });

  test("empty public catalogs preserve every coding-plan fallback", async () => {
    await refreshModels({
      providers: [],
      fetch: async () =>
        Response.json({
          google: {
            models: {
              usable: {
                id: "gemini-public-fallback-test",
                tool_call: true,
                limit: { context: 1_000_000, output: 64_000 },
              },
            },
          },
          "github-copilot": { models: {} },
          "kimi-code-plan-global": { models: {} },
          openrouter: { models: {} },
          xai: { models: {} },
          "zai-coding-plan": { models: {} },
          "alibaba-token-plan": { models: {} },
        }),
    });

    for (const [provider, model] of Object.entries(codingPlanFallbacks)) {
      expect(findModel(`${provider}/${model}`)).toBeDefined();
    }
  });

  test("Copilot account discovery filters the fresh public catalog", async () => {
    await refreshModels({
      providers: [
        {
          id: "github-copilot",
          discoverModels: discoverGitHubCopilotModels,
        } as unknown as Provider,
      ],
      getCredentials: async () => ({
        type: "oauth",
        accessToken: "copilot-token",
        availableModelIds: ["claude-sonnet-4.6"],
      }),
      fetch: async () =>
        Response.json({
          "github-copilot": {
            models: {
              supported: {
                id: "claude-sonnet-4.6",
                name: "Supported",
                tool_call: true,
                limit: { context: 400_000, output: 128_000 },
              },
              unavailable: {
                id: "gpt-account-unavailable",
                name: "Unavailable",
                tool_call: true,
                limit: { context: 400_000, output: 128_000 },
              },
            },
          },
        }),
    });

    expect(findModel("github-copilot/claude-sonnet-4.6")).toMatchObject({
      api: "anthropic-messages",
    });
    expect(findModel("github-copilot/gpt-account-unavailable")).toBeUndefined();
  });

  const catalogModel = (provider: string, id: string): ModelInfo => ({
    provider,
    id,
    contextWindow: 100_000,
    maxOutput: 10_000,
    modalities: ["text"],
    pricing: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
  });
  const stored = {
    etag: 'W/"v1"',
    providers: ["anthropic"],
    models: [catalogModel("anthropic", "stored-only")],
  };

  test("a reused catalog is authoritative without asking the server", async () => {
    let requests = 0;
    const reported: unknown[] = [];
    await refreshModels({
      providers: [],
      catalog: stored,
      reuseCatalog: true,
      onCatalog: (catalog) => reported.push(catalog),
      fetch: async () => {
        requests++;
        return Response.json({});
      },
    });

    expect(requests).toBe(0);
    expect(reported).toEqual([]);
    expect(findModel("anthropic/stored-only")).toBeDefined();
    expect(findModel("anthropic/claude-opus-5")).toBeUndefined();
  });

  test("an unchanged catalog (304) keeps the stored one and confirms it", async () => {
    let sentEtag: string | null | undefined;
    const reported: unknown[] = [];
    await refreshModels({
      providers: [],
      catalog: stored,
      onCatalog: (catalog) => reported.push(catalog),
      fetch: async (_input, init) => {
        sentEtag = new Headers(init?.headers).get("if-none-match");
        return new Response(null, { status: 304 });
      },
    });

    expect(sentEtag).toBe('W/"v1"');
    expect(reported).toEqual([stored]);
    expect(findModel("anthropic/stored-only")).toBeDefined();
  });

  test("a changed catalog is reported with its etag and providers", async () => {
    const reported: Array<{ etag?: string; providers: string[]; models: ModelInfo[] }> = [];
    await refreshModels({
      providers: [],
      catalog: stored,
      onCatalog: (catalog) => reported.push(catalog),
      fetch: async () =>
        Response.json(
          {
            google: {
              models: {
                fresh: { id: "gemini-fresh", tool_call: true, limit: { context: 1, output: 1 } },
              },
            },
          },
          { headers: { etag: 'W/"v2"' } },
        ),
    });

    expect(reported).toHaveLength(1);
    expect(reported[0]?.etag).toBe('W/"v2"');
    expect(reported[0]?.providers).toEqual(["google"]);
    expect(reported[0]?.models.map((model) => model.id)).toEqual(["gemini-fresh"]);
    expect(findModel("anthropic/claude-opus-5")).toBeDefined();
  });

  test("provider discovery does not wait for the public catalog", async () => {
    let releaseCatalog = () => {};
    const catalogHeld = new Promise<void>((resolve) => {
      releaseCatalog = resolve;
    });
    let providerStarted = false;
    const refresh = refreshModels({
      providers: [
        // The catalog cannot drop what this registers, so the provider needs a credential
        // variable: one without would count as signed in and become every later test's
        // default model in a process without provider keys.
        {
          id: "groq",
          discoverModels: async () => {
            providerStarted = true;
            releaseCatalog();
            return [catalogModel("groq", "loaded")];
          },
        } as unknown as Provider,
      ],
      fetch: async () => {
        await catalogHeld;
        return Response.json({});
      },
    });

    await refresh;
    expect(providerStarted).toBe(true);
    expect(findModel("groq/loaded")).toBeDefined();
  });

  test("a stalled catalog download is abandoned and retried", async () => {
    let requests = 0;
    const error = await refreshModels({
      providers: [],
      catalogStallTimeoutMs: 50,
      fetch: async () => {
        requests++;
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("{"));
            },
          }),
        );
      },
    }).catch((caught: unknown) => caught);

    expect(requests).toBe(2);
    expect(String(error)).toContain("no catalog data");
  });

  test("a slow download that keeps arriving is not cut off", async () => {
    const body = JSON.stringify({
      google: {
        models: { slow: { id: "gemini-slow", tool_call: true, limit: { context: 1, output: 1 } } },
      },
    });
    await refreshModels({
      providers: [],
      catalogStallTimeoutMs: 80,
      fetch: async () =>
        new Response(
          new ReadableStream({
            async start(controller) {
              for (const piece of body.match(/.{1,8}/gs) ?? []) {
                await new Promise((resolve) => setTimeout(resolve, 20));
                controller.enqueue(new TextEncoder().encode(piece));
              }
              controller.close();
            },
          }),
        ),
    });

    expect(findModel("google/gemini-slow")).toBeDefined();
  });
});
