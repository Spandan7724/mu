import { describe, expect, test } from "bun:test";
import { discoverModels, findModel } from "../catalog.ts";
import { classifyHttpError } from "../errors.ts";
import { usesCacheBreakpoints } from "../provider-config.ts";
import { getProvider } from "../registry.ts";
import type { AiMessage, AssistantContent, LlmContext, ModelInfo, StreamOpts } from "../types.ts";
import { VERSION } from "../version.ts";
import { discoverOpenCodeGoModels } from "./opencode.ts";

type Json = Record<string, unknown>;

function entry(id: string, api: string[], extra: Json = {}): Json {
  return {
    id,
    object: "model",
    name: id.toUpperCase(),
    type: "chat",
    modalities: { input: ["text", "image/png"], output: ["text"] },
    capabilities: { tools: { supported: true }, reasoning: { supported: true } },
    limit: { context: 1_000_000, output: 131_072 },
    cost: { text: { input: { price: 1, cache: { read: 0.1 } }, output: { price: 3 } } },
    api: Object.fromEntries(api.map((name) => [name, {}])),
    recommended_api: api.at(-1),
    ...extra,
  };
}

const reasoning = (value: Json): Json => ({
  capabilities: { tools: { supported: true }, reasoning: { supported: true, ...value } },
});

const known: ModelInfo = {
  provider: "opencode-go",
  id: "known",
  contextWindow: 10,
  maxOutput: 5,
  modalities: ["text"],
  pricing: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

function discover(respond: (url: string, init?: RequestInit) => Response, apiKey = "oc_sk_test") {
  return discoverOpenCodeGoModels({
    currentModels: [known],
    getCredentials: async () => ({ type: "apiKey", apiKey }),
    fetch: (async (input: string | URL | Request, init?: RequestInit) =>
      respond(String(input), init)) as typeof fetch,
  });
}

async function model(id: string, api: string[], extra: Json = {}): Promise<ModelInfo> {
  const found = await discover(() => Response.json({ data: [entry(id, api, extra)] }));
  return found?.[0] as ModelInfo;
}

describe("OpenCode Go model discovery", () => {
  test("lists the key's models, naming the client and sending the key", async () => {
    let request: { url: string; headers: Headers } | undefined;
    await discover((url, init) => {
      request = { url, headers: new Headers(init?.headers) };
      return Response.json({ data: [entry("glm-5.3", ["chat-completions"])] });
    });
    expect(request?.url).toBe("https://opencode.ai/inference/go/v1/models");
    expect(request?.headers.get("authorization")).toBe("Bearer oc_sk_test");
    expect(request?.headers.get("user-agent")).toBe(`mu-agent/${VERSION}`);
  });

  test("sends each model over an API it speaks natively", async () => {
    const routes = await discover(() =>
      Response.json({
        data: [
          entry("glm-5.3", ["chat-completions"]),
          entry("gpt-6-luna", ["responses"]),
          entry("qwen4-max", ["messages"]),
          entry("gemini-4-argon", ["generate-content", "interactions"]),
          entry("future", ["something-new"]),
        ],
      }),
    );
    expect(routes?.map(({ id, api, baseUrl }) => [id, api, baseUrl])).toEqual([
      ["glm-5.3", "openai-completions", "https://opencode.ai/inference/go/openai/v1"],
      ["gpt-6-luna", "openai-responses", "https://opencode.ai/inference/go/openai/v1"],
      ["qwen4-max", "anthropic-messages", "https://opencode.ai/inference/go/anthropic/v1"],
      ["gemini-4-argon", "google-generative-ai", "https://opencode.ai/inference/go/google/v1beta"],
      ["future", "openai-completions", "https://opencode.ai/inference/go/openai/v1"],
    ]);
  });

  test("offers the reasoning levels each model accepts", async () => {
    const chat = ["chat-completions"];
    const levels = async (api: string[], value: Json) => {
      const found = await model("m", api, reasoning(value));
      return [found.thinkingLevels, found.defaultThinkingLevel, found.thinkingMode];
    };
    expect(
      await levels(chat, { effort: ["low", "high", "max"], default: { value: "max" } }),
    ).toEqual([["low", "high", "max"], "max", undefined]);
    expect(await levels(chat, { effort: ["low", "high"] })).toEqual([
      ["default", "low", "high"],
      undefined,
      undefined,
    ]);
    expect(await levels(chat, { effort: ["max"] })).toEqual([["max"], undefined, undefined]);
    expect(await levels(chat, { toggle: true })).toEqual([["default"], undefined, undefined]);
    expect(await levels(["messages"], { toggle: true })).toEqual([
      ["default", "off"],
      undefined,
      undefined,
    ]);
    expect(await levels(["messages"], { toggle: true, budget: {} })).toEqual([
      ["default", "off", "low", "medium", "high"],
      undefined,
      "budget",
    ]);
  });

  test("reads prices, limits and image input", async () => {
    const found = await model("gpt-6-luna", ["responses"], {
      cost: {
        text: {
          input: { price: 0.1, cache: { read: 0.01, write: { "30m": 0.125, "12h": 0.25 } } },
          output: { price: 0.5 },
        },
      },
    });
    expect(found).toMatchObject({
      contextWindow: 1_000_000,
      maxOutput: 131_072,
      modalities: ["text", "image"],
      pricing: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
    });
  });

  test("leaves out decision and embedding models, and keeps known models listed by id alone", async () => {
    const found = await discover(() =>
      Response.json({
        data: [
          entry("jev-1.16", ["systemone"], { type: "decision" }),
          entry("text-embedding-3-small", ["embeddings"], { type: "embedding" }),
          { id: "known", object: "model" },
          { id: "unknown", object: "model" },
        ],
      }),
    );
    expect(found).toEqual([known]);
  });

  test("a key that cannot list models keeps the public list; a rejected key is an error", async () => {
    expect(await discover(() => new Response("{}", { status: 403 }))).toBeUndefined();
    expect(await discover(() => Response.json({ data: [] }))).toBeUndefined();
    await expect(discover(() => new Response("bad key", { status: 401 }))).rejects.toThrow(
      "bad key",
    );
    await expect(discover(() => Response.json({}))).rejects.toThrow("invalid /v1/models response");
  });

  test("models.dev entries get the same routes and levels", async () => {
    const [found] = await discoverModels({
      providers: [],
      fetch: async () =>
        Response.json({
          "opencode-go": {
            models: {
              "minimax-m3": {
                tool_call: true,
                reasoning: true,
                reasoning_options: [{ type: "toggle" }],
                limit: { context: 1_000_000, output: 131_072 },
                modalities: { input: ["text"], output: ["text"] },
                provider: { npm: "@ai-sdk/anthropic" },
              },
            },
          },
        }),
    });
    expect(found).toMatchObject({
      api: "anthropic-messages",
      baseUrl: "https://opencode.ai/inference/go/anthropic/v1",
      thinkingLevels: ["default", "off"],
    });
  });
});

const usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };

function reply(from: string, content: AssistantContent[]): AiMessage {
  return { role: "assistant", content, model: from, usage, stopReason: "toolUse", timestamp: 1 };
}

const user: AiMessage = { role: "user", content: [{ type: "text", text: "Hi" }], timestamp: 1 };
const tools = [{ name: "read", description: "read", inputSchema: { type: "object" } }];

async function send(
  target: ModelInfo,
  opts: StreamOpts = {},
  messages: AiMessage[] = [user],
  response = () => new Response("{}", { status: 400 }),
) {
  let captured = { url: "", headers: new Headers(), body: {} as Json };
  const context: LlmContext = { systemPrompt: [{ text: "You are mu." }], messages, tools };
  const result = await getProvider("opencode-go")
    .stream(target, context, {
      apiKey: "oc_sk_test",
      maxRetries: 0,
      sessionId: "session-1",
      ...opts,
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        captured = {
          url: String(input),
          headers: new Headers(init?.headers),
          body: JSON.parse(String(init?.body)) as Json,
        };
        return response();
      }) as typeof fetch,
    })
    .result();
  return { ...captured, result };
}

const sse = (events: Json[]) => () =>
  new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""));

describe("OpenCode Go requests", () => {
  test("every API carries the session, the client name and a bearer key", async () => {
    const root = "https://opencode.ai/inference/go";
    for (const [api, url] of [
      ["chat-completions", `${root}/openai/v1/chat/completions`],
      ["responses", `${root}/openai/v1/responses`],
      ["messages", `${root}/anthropic/v1/messages`],
      ["generate-content", `${root}/google/v1beta/models/m:streamGenerateContent?alt=sse`],
    ] as const) {
      const request = await send(await model("m", [api]));
      expect(request.url).toBe(url);
      expect(request.headers.get("x-opencode-session")).toBe("session-1");
      expect(request.headers.get("user-agent")).toBe(`mu-agent/${VERSION}`);
      expect(request.headers.get("authorization")).toBe("Bearer oc_sk_test");
      expect(request.body).not.toHaveProperty("prompt_cache_key");
    }
  });

  test("a caller's own session header wins", async () => {
    const request = await send(await model("m", ["responses"]), {
      headers: { "x-opencode-session": "mine" },
    });
    expect(request.headers.get("x-opencode-session")).toBe("mine");
  });

  test("an unlisted model still reaches the gateway", async () => {
    const target = findModel("opencode-go/brand-new") as ModelInfo;
    expect((await send(target)).url).toBe(
      "https://opencode.ai/inference/go/openai/v1/chat/completions",
    );
  });

  test("the default level asks for no effort on any API", async () => {
    const level = { thinkingLevel: "default" };
    const chat = await send(await model("m", ["chat-completions"]), level);
    expect(chat.body).not.toHaveProperty("reasoning_effort");
    const responses = await send(await model("m", ["responses"]), level);
    expect(responses.body.reasoning).toEqual({ summary: "auto" });
    expect(responses.body.include).toEqual(["reasoning.encrypted_content"]);
    const messages = await send(await model("m", ["messages"]), level);
    expect(messages.body.thinking).toEqual({ type: "adaptive", display: "summarized" });
    expect(messages.body).not.toHaveProperty("output_config");
    const budget = await send(
      await model("m", ["messages"], reasoning({ toggle: true, budget: {} })),
      level,
    );
    expect(budget.body).not.toHaveProperty("thinking");
    const gemini = await send(await model("m", ["generate-content"]), level);
    expect((gemini.body.generationConfig as Json).thinkingConfig).toEqual({
      includeThoughts: true,
    });
  });

  test("Gemini takes its effort as a level and matches results to calls by id", async () => {
    const target = await model("gemini-4-argon", ["generate-content"]);
    const first = await send(
      target,
      { thinkingLevel: "high" },
      [user],
      sse([
        {
          candidates: [
            {
              content: { parts: [{ functionCall: { id: "fc_9", name: "read", args: {} } }] },
              finishReason: "STOP",
            },
          ],
        },
      ]),
    );
    expect((first.body.generationConfig as Json).thinkingConfig).toEqual({
      thinkingLevel: "high",
      includeThoughts: true,
    });
    expect(first.result.content).toMatchObject([{ type: "toolCall", id: "fc_9" }]);
    const second = await send(target, {}, [
      user,
      first.result,
      {
        role: "toolResult",
        toolCallId: "fc_9",
        toolName: "read",
        content: [{ type: "text", text: "ok" }],
        isError: false,
        timestamp: 2,
      },
    ]);
    const parts = (second.body.contents as { parts: Json[] }[]).flatMap((item) => item.parts);
    expect(parts).toContainEqual({
      functionCall: { id: "fc_9", name: "read", args: {} },
      thoughtSignature: "skip_thought_signature_validator",
    });
    expect(parts).toContainEqual({
      functionResponse: { id: "fc_9", name: "read", response: { output: "ok" } },
    });
  });

  test("only models on the Messages API get cache breakpoints", async () => {
    expect(usesCacheBreakpoints(await model("qwen4-max", ["messages"]))).toBe(true);
    const chat = await model("glm-5.3", ["chat-completions"]);
    expect(usesCacheBreakpoints(chat)).toBe(false);
    expect((await send(chat)).body).not.toHaveProperty("cache_control");
  });

  test("Claude drops thinking whose history changed instead of refusing the request", async () => {
    const claude = await model("claude-haiku-5-5", ["messages"]);
    const thinking = await send(claude, { thinkingLevel: "high" });
    expect(thinking.body.thinking).toMatchObject({
      type: "adaptive",
      block_binding: { prefix_mismatch_behavior: "drop_block" },
    });
    expect(thinking.headers.get("anthropic-beta")).toBe("thinking-binding-controls-2026-08-01");
    const off = await send(claude, { thinkingLevel: "off" });
    expect(off.body.thinking).toEqual({ type: "disabled" });
    expect(off.headers.has("anthropic-beta")).toBe(false);
    const qwen = await send(await model("qwen4-max", ["messages"]), { thinkingLevel: "high" });
    expect(qwen.body.thinking).not.toHaveProperty("block_binding");
  });

  test("thinking goes back as each model accepts it", async () => {
    const signed = (from: string, signature: string) =>
      reply(from, [
        { type: "thinking", thinking: "hm", signature },
        { type: "text", text: "ok" },
      ]);
    const sent = async (id: string, message: AiMessage) => {
      const request = await send(await model(id, ["messages"]), {}, [user, message, user]);
      return ((request.body.messages as Json[])[1]?.content as Json[])[0];
    };
    const claude = "opencode-go/claude-haiku-5-5";
    const qwen = "opencode-go/qwen3.8-flash";
    expect(await sent("claude-haiku-5-5", signed(claude, "sig"))).toEqual({
      type: "thinking",
      thinking: "hm",
      signature: "sig",
    });
    expect(await sent("claude-haiku-5-5", signed(qwen, "foreign"))).toEqual({
      type: "text",
      text: "hm",
    });
    expect(await sent("qwen3.8-flash", signed(qwen, ""))).toEqual({
      type: "thinking",
      thinking: "hm",
      signature: "",
    });
    const redacted = reply(claude, [
      { type: "thinking", thinking: "", signature: "data", redacted: true },
      { type: "text", text: "ok" },
    ]);
    expect(await sent("qwen3.8-flash", redacted)).toMatchObject({ type: "text", text: "ok" });
    const grok = await send(await model("grok-4.7", ["responses"]), {}, [
      user,
      signed("opencode-go/gpt-6-luna", '{"id":"rs_1","encrypted_content":"x"}'),
      user,
    ]);
    expect((grok.body.input as Json[]).some((item) => item.type === "reasoning")).toBe(false);
  });

  test("cost is what the gateway reports, at every API", async () => {
    const opencode = { billing_source: "go", list_cost: 0.42, allowance: 0.42 };
    const replies: [string, Json[]][] = [
      ["chat-completions", [{ choices: [], usage: { prompt_tokens: 5, cost: 0, opencode } }]],
      [
        "responses",
        [{ type: "response.completed", response: { usage: { input_tokens: 5, opencode } } }],
      ],
      [
        "messages",
        [
          { type: "message_start", message: { usage: { input_tokens: 5 } } },
          { type: "message_delta", delta: {}, usage: { output_tokens: 1, opencode } },
        ],
      ],
      ["generate-content", [{ usageMetadata: { promptTokenCount: 5, opencode } }]],
    ];
    for (const [api, events] of replies) {
      const { result } = await send(await model("m", [api]), {}, [user], sse(events));
      expect([api, result.usage.costUsd]).toEqual([api, 0.42]);
    }
    const { result } = await send(
      await model("m", ["chat-completions"]),
      {},
      [user],
      sse([{ choices: [], usage: { prompt_tokens: 1_000_000, opencode: null } }]),
    );
    expect(result.usage.costUsd).toBe(1);
  });
});

test("a used-up OpenCode limit is not retried; a passing rate limit is", () => {
  const kind = (error: Json) =>
    classifyHttpError(429, JSON.stringify({ error }), new Headers({ "retry-after": "120" })).kind;
  for (const type of ["GoUsageLimitError", "BudgetLimitError", "FreeUsageLimitError"]) {
    expect(kind({ type, message: "limit" })).toBe("api");
    expect(kind({ status: "RESOURCE_EXHAUSTED", details: [{ reason: type }] })).toBe("api");
  }
  expect(kind({ type: "server_error", message: "Rate limit exceeded." })).toBe("rate_limit");
});
