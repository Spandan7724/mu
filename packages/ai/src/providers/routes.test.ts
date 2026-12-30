import { afterEach, describe, expect, test } from "bun:test";
import { discoverModels } from "../catalog.ts";
import { getProvider } from "../registry.ts";
import { supportedThinkingLevels } from "../thinking.ts";
import type { ModelInfo, StreamOpts } from "../types.ts";
import { VERSION } from "../version.ts";

type Json = Record<string, unknown>;

const effort = (...values: string[]): Json => ({ type: "effort", values });
const toggle: Json = { type: "toggle" };
const budget: Json = { type: "budget_tokens", min: 1024 };

async function list(
  source: string,
  entries: Record<string, { options?: Json[]; provider?: Json; cost?: Json }>,
): Promise<ModelInfo[]> {
  const models = Object.fromEntries(
    Object.entries(entries).map(([id, entry]) => [
      id,
      {
        id,
        tool_call: true,
        limit: { context: 1_000_000, output: 64_000 },
        cost: entry.cost ?? { input: 1, output: 2 },
        ...(entry.options ? { reasoning: true, reasoning_options: entry.options } : {}),
        ...(entry.provider ? { provider: entry.provider } : {}),
      },
    ]),
  );
  const keep = { claude: { id: "claude-x", tool_call: true, limit: { context: 1, output: 1 } } };
  const found = await discoverModels({
    providers: [],
    fetch: async () => Response.json({ [source]: { models }, anthropic: { models: keep } }),
  });
  return found.filter((model) => model.provider !== "anthropic");
}

async function sent(model: ModelInfo, thinkingLevel?: string, opts: StreamOpts = {}) {
  let request: { url: string; headers: Headers; body: Json } | undefined;
  await getProvider(model.provider)
    .stream(
      model,
      { messages: [{ role: "user", content: [{ type: "text", text: "Hi" }], timestamp: 1 }] },
      {
        apiKey: "key",
        maxRetries: 0,
        ...(thinkingLevel ? { thinkingLevel } : {}),
        ...opts,
        fetch: (async (input: string | URL | Request, init?: RequestInit) => {
          request = {
            url: String(input),
            headers: new Headers(init?.headers),
            body: JSON.parse(String(init?.body)) as Json,
          };
          return new Response("{}", { status: 400 });
        }) as typeof fetch,
      },
    )
    .result();
  if (!request) throw new Error("no request was sent");
  return request;
}

const one = async (...args: Parameters<typeof list>): Promise<ModelInfo> =>
  (await list(...args))[0] as ModelInfo;

const variables = [
  "AWS_REGION",
  "AWS_DEFAULT_REGION",
  "GOOGLE_CLOUD_PROJECT",
  "GCLOUD_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
  "KIMI_BASE_URL",
];
const saved = new Map(variables.map((name) => [name, process.env[name]]));
afterEach(() => {
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

const DROP = { block_binding: { prefix_mismatch_behavior: "drop_block" } };

describe("GitHub Copilot", () => {
  test("sends each model to the API that serves it, marked in the catalog or not", async () => {
    const apis = ["anthropic-messages", "openai-responses", "openai-responses"];
    const found = await list("github-copilot", {
      "claude-fable-5.2": {},
      "gpt-6.1-sol": {},
      "grok-4.7": {},
      "gemini-4-neon": {},
    });
    expect(found.map((model) => model.api as string)).toEqual([...apis, "openai-completions"]);
    const marked = await list("github-copilot", {
      "new-a": { provider: { npm: "@ai-sdk/anthropic" } },
      "new-b": { provider: { npm: "@ai-sdk/openai" } },
    });
    expect(marked.map((model) => model.api as string)).toEqual(apis.slice(0, 2));
  });

  test("Claude before 4.6 gets a token budget, later Claude an effort", async () => {
    const [haiku, opus] = await list("github-copilot", {
      "claude-haiku-4.5": { options: [budget] },
      "claude-opus-5.6": { options: [effort("low", "high")] },
    });
    expect((await sent(haiku as ModelInfo, "high")).body.thinking).toMatchObject({
      type: "enabled",
      budget_tokens: 16384,
    });
    const { body, headers } = await sent(opus as ModelInfo, "high");
    expect(body.thinking).toEqual({ type: "adaptive", display: "summarized", ...DROP });
    expect(body.output_config).toEqual({ effort: "high" });
    expect(headers.get("anthropic-beta")).toBe("thinking-binding-controls-2026-08-01");
  });
});

describe("Amazon Bedrock", () => {
  const mantle = (path: string) => ({
    provider: { api: `https://bedrock-mantle.\${AWS_REGION}.api.aws${path}` },
  });

  test("calls each model where it answers and leaves out those behind Converse alone", async () => {
    process.env.AWS_REGION = "eu-west-1";
    const found = await list("amazon-bedrock", {
      "eu.anthropic.claude-opus-5-6": { options: [effort("low", "high")] },
      "openai.gpt-6-sol": mantle("/openai/v1"),
      "openai.gpt-oss-120b": mantle("/v1"),
      "maker.new-model": mantle("/v1"),
      "global.openai.gpt-6-sol": {},
      "openai.gpt-oss-120b-1:0": {},
      "global.zai.glm-5.4": {},
      "anthropic.claude-opus-5-6": {},
      "eu.anthropic.claude-sonnet-4-6": {},
      "eu.amazon.nova-pro-v1:0": {},
      "eu.mistral.pixtral-large-2502-v1:0": {},
    });
    const urls: Record<string, string> = {};
    for (const model of found) urls[model.id] = (await sent(model)).url;
    const runtime = "https://bedrock-runtime.eu-west-1.amazonaws.com";
    const mantleHost = "https://bedrock-mantle.eu-west-1.api.aws";
    expect(urls).toEqual({
      "eu.anthropic.claude-opus-5-6": `${runtime}/anthropic/v1/messages`,
      "openai.gpt-6-sol": `${mantleHost}/openai/v1/responses`,
      "openai.gpt-oss-120b": `${mantleHost}/v1/responses`,
      "maker.new-model": `${mantleHost}/v1/responses`,
      "global.openai.gpt-6-sol": `${runtime}/openai/v1/responses`,
      "openai.gpt-oss-120b-1:0": `${runtime}/openai/v1/chat/completions`,
      "global.zai.glm-5.4": `${runtime}/openai/v1/chat/completions`,
    });
  });

  test("Claude carries the key as a bearer token and drops changed thinking", async () => {
    const model = await one("amazon-bedrock", {
      "us.anthropic.claude-opus-5-5": { options: [effort("high")] },
    });
    const { headers, body } = await sent(model, "high");
    expect(headers.get("authorization")).toBe("Bearer key");
    expect(body.thinking).toMatchObject(DROP);
    const haiku = await one("amazon-bedrock", {
      "global.anthropic.claude-haiku-4-5-20251001-v1:0": { options: [toggle, budget] },
    });
    expect((await sent(haiku, "low")).body.thinking).toMatchObject({ budget_tokens: 4096 });
  });

  test("Chat Completions carries no cache key", async () => {
    const model = await one("amazon-bedrock", { "global.zai.glm-5.4": {} });
    const { body } = await sent(model, undefined, { sessionId: "s" });
    expect(body).not.toHaveProperty("prompt_cache_key");
  });
});

describe("Google Vertex AI", () => {
  test("lists Gemini alone and finds the global and multi-region hosts", async () => {
    const found = await list("google-vertex", {
      "gemini-4-neon": { options: [effort("low", "high")] },
      "claude-opus-5-6@default": {},
      "xai/grok-4.6-maas": {},
    });
    expect(found.map((model) => model.id)).toEqual(["gemini-4-neon"]);
    process.env.GOOGLE_CLOUD_PROJECT = "p";
    for (const [location, host] of [
      ["global", "aiplatform.googleapis.com"],
      ["eu", "aiplatform.eu.rep.googleapis.com"],
      ["us-east5", "us-east5-aiplatform.googleapis.com"],
    ] as const) {
      process.env.GOOGLE_CLOUD_LOCATION = location;
      expect((await sent(found[0] as ModelInfo)).url).toStartWith(
        `https://${host}/v1/projects/p/locations/${location}/`,
      );
    }
  });
});

describe("Google", () => {
  test("offers Gemma's two levels", async () => {
    const gemma = await one("google", { "gemma-4-31b-it": { options: [toggle] } });
    expect(supportedThinkingLevels(gemma)).toEqual(["default", "minimal", "high"]);
  });
});

describe("Kimi Code", () => {
  test("uses Chat Completions under its own name, with the plan's effort levels", async () => {
    const [flash, fast] = await list("kimi-code-plan-global", {
      "k3.2-flash": { options: [effort("low", "high", "max")] },
      "kimi-for-coding-highspeed": { options: [] },
    });
    const { url, headers, body } = await sent(flash as ModelInfo, "max");
    expect(url).toBe("https://api.kimi.com/coding/v1/chat/completions");
    expect(headers.get("user-agent")).toBe(`mu-agent/${VERSION}`);
    expect(headers.get("authorization")).toBe("Bearer key");
    expect(body.reasoning_effort).toBe("max");
    expect(supportedThinkingLevels(fast as ModelInfo)).toEqual(["default"]);
    process.env.KIMI_BASE_URL = "https://api.kimi.ai/coding/v1/";
    expect((await sent(flash as ModelInfo)).url).toBe(
      "https://api.kimi.ai/coding/v1/chat/completions",
    );
  });
});

describe("Z.AI Coding Plan", () => {
  test("sends the chosen effort with thinking on", async () => {
    const glm = await one("zai-coding-plan", {
      "glm-5.4": { options: [effort("low", "high", "max")] },
    });
    expect(supportedThinkingLevels(glm)).toEqual(["default", "low", "high", "max"]);
    expect((await sent(glm, "low")).body).toMatchObject({
      thinking: { type: "enabled" },
      reasoning_effort: "low",
    });
  });
});

describe("Qwen Token Plan", () => {
  test("sends an effort, a budget or neither, as each model takes it", async () => {
    const found = await list("alibaba-token-plan", {
      "qwen4-max": { options: [effort("none", "low", "high"), budget] },
      "qwen3.8-max": { options: [toggle, effort("low", "xhigh"), budget] },
      "qwen3.7-plus": { options: [toggle, budget] },
      "glm-5.1": { options: [toggle] },
    });
    expect(found.map(supportedThinkingLevels)).toEqual([
      ["default", "none", "low", "high"],
      ["default", "off", "low", "xhigh"],
      ["default", "off", "low", "medium", "high"],
      ["default", "off"],
    ]);
    const controls = async (index: number, level: string) => {
      const { url, body } = await sent(found[index] as ModelInfo, level);
      expect(url).toStartWith("https://token-plan.maas.qwencloudapi.com/compatible-mode/v1/");
      return [body.enable_thinking, body.reasoning_effort, body.thinking_budget];
    };
    expect(await controls(0, "high")).toEqual([true, "high", undefined]);
    expect(await controls(0, "none")).toEqual([false, undefined, undefined]);
    expect(await controls(1, "off")).toEqual([false, undefined, undefined]);
    expect(await controls(2, "low")).toEqual([true, undefined, 4096]);
    expect(await controls(3, "default")).toEqual([undefined, undefined, undefined]);
  });
});

describe("gateways", () => {
  test("Vercel's list is read, with its budget-only and thinking-off models", async () => {
    const [minimax, opus] = await list("vercel", {
      "minimax/minimax-m3": { options: [toggle, budget] },
      "anthropic/claude-opus-5": { options: [effort("none", "low")] },
    });
    expect((await sent(minimax as ModelInfo, "medium")).body.thinking).toMatchObject({
      type: "enabled",
      budget_tokens: 8192,
    });
    expect((await sent(opus as ModelInfo, "none")).body.thinking).toEqual({ type: "disabled" });
  });

  test("Cloudflare forwards Anthropic's own dashed ids", async () => {
    const claude = await one("cloudflare-ai-gateway", { "anthropic/claude-opus-5.6": {} });
    expect(claude).toMatchObject({ id: "claude-opus-5-6", api: "anthropic-messages" });
  });

  test("OpenCode Zen uses the current gateway, names the session and hides free models", async () => {
    const found = await list("opencode", {
      "claude-opus-5-6": { provider: { npm: "@ai-sdk/anthropic" }, options: [effort("high")] },
      "gemini-4-neon": { provider: { npm: "@ai-sdk/google" } },
      "gpt-6-sol": { provider: { npm: "@ai-sdk/openai" } },
      "glm-5.3": {},
      "big-pickle": { cost: { input: 0, output: 0 } },
    });
    const requests = await Promise.all(
      found.map((model) => sent(model, undefined, { sessionId: "session" })),
    );
    const base = "https://opencode.ai/inference";
    expect(requests.map((request) => request.url)).toEqual([
      `${base}/anthropic/v1/messages`,
      `${base}/google/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse`,
      `${base}/openai/v1/responses`,
      `${base}/openai/v1/chat/completions`,
    ]);
    for (const { headers, body } of requests) {
      expect(headers.get("x-opencode-session")).toBe("session");
      expect(headers.get("user-agent")).toBe(`mu-agent/${VERSION}`);
      expect(body).not.toHaveProperty("prompt_cache_key");
    }
  });
});
