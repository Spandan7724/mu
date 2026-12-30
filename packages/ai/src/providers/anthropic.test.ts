import { describe, expect, test } from "bun:test";
import { findModel } from "../catalog.ts";
import contextTooLong from "../fixtures/anthropic-context-too-long.json" with { type: "json" };
import retryCassette from "../fixtures/anthropic-retry.json" with { type: "json" };
import textCassette from "../fixtures/anthropic-text.json" with { type: "json" };
import toolCassette from "../fixtures/anthropic-tool.json" with { type: "json" };
import { replayFetch } from "../testing/replay.ts";
import type { LlmContext, ModelInfo, ProviderStreamEvent } from "../types.ts";
import { streamAnthropic } from "./anthropic.ts";

const model = findModel("anthropic/claude-opus-5") as ModelInfo;

const baseCtx: LlmContext = {
  systemPrompt: [{ text: "You are mu." }, { text: "Session context here.", dynamic: true }],
  messages: [
    {
      role: "user",
      content: [
        { type: "text", text: "Hi" },
        { type: "image", mimeType: "image/png", data: "aWJvcg==" },
      ],
      timestamp: 1,
    },
  ],
  tools: [
    {
      name: "get_weather",
      description: "Get weather",
      inputSchema: { type: "object", properties: { city: { type: "string" } } },
    },
  ],
};

describe("streamAnthropic", () => {
  test("streams text with unified events and usage incl. cache tokens", async () => {
    const replay = replayFetch(textCassette);
    const events: ProviderStreamEvent[] = [];
    const stream = streamAnthropic(model, baseCtx, { apiKey: "test", fetch: replay.fetch });
    for await (const event of stream) events.push(event);
    const result = await stream.result();

    expect(events.map((e) => e.type)).toEqual([
      "start",
      "text_start",
      "text_delta",
      "text_delta",
      "text_end",
      "done",
    ]);
    expect(result.content).toEqual([{ type: "text", text: "Hello world" }]);
    expect(result.stopReason).toBe("end");
    expect(result.usage.inputTokens).toBe(100);
    expect(result.usage.outputTokens).toBe(12);
    expect(result.usage.cacheReadTokens).toBe(50);
    expect(result.usage.cacheWriteTokens).toBe(25);
    expect(result.usage.costUsd).toBeGreaterThan(0);
    expect(result.model).toBe("anthropic/claude-opus-5");
    replay.assertExhausted();
  });

  test("places cache_control breakpoints and thinking config in the request", async () => {
    const replay = replayFetch(textCassette);
    const stream = streamAnthropic(model, baseCtx, {
      apiKey: "test",
      fetch: replay.fetch,
      thinkingLevel: "high",
    });
    await stream.result();

    const call = replay.calls[0];
    expect(call).toBeDefined();
    const body = JSON.parse(call?.body ?? "{}");
    // static→dynamic boundary: breakpoint on the last static system section
    expect(body.system[0].cache_control).toEqual({ type: "ephemeral" });
    expect(body.system[1].cache_control).toBeUndefined();
    // last tool carries a breakpoint
    expect(body.tools[0].cache_control).toEqual({ type: "ephemeral" });
    // recent-message boundary
    const lastMsg = body.messages[body.messages.length - 1];
    expect(lastMsg.content[lastMsg.content.length - 1].cache_control).toEqual({
      type: "ephemeral",
    });
    expect(body.thinking).toEqual({ type: "adaptive", display: "summarized" });
    expect(body.output_config).toEqual({ effort: "high" });
    expect(call?.headers["x-api-key"]).toBe("test");
    expect(body.messages[0].content[1].source).toEqual({
      type: "base64",
      media_type: "image/png",
      data: "aWJvcg==",
    });
  });

  test("accumulates tool-call json and thinking signature", async () => {
    const replay = replayFetch(toolCassette);
    const stream = streamAnthropic(model, baseCtx, { apiKey: "test", fetch: replay.fetch });
    const result = await stream.result();

    expect(result.stopReason).toBe("toolUse");
    expect(result.content).toEqual([
      { type: "thinking", thinking: "I should check the weather.", signature: "SIG_ABC123" },
      {
        type: "toolCall",
        id: "toolu_01",
        name: "get_weather",
        arguments: { city: "Paris", unit: "c" },
      },
    ]);
  });

  test("classifies context-too-long as a typed error event", async () => {
    const replay = replayFetch(contextTooLong);
    const stream = streamAnthropic(model, baseCtx, { apiKey: "test", fetch: replay.fetch });
    const events: ProviderStreamEvent[] = [];
    for await (const event of stream) events.push(event);
    const last = events[events.length - 1];
    expect(last?.type).toBe("error");
    if (last?.type === "error") {
      expect(last.errorKind).toBe("context_too_long");
      expect(last.error.stopReason).toBe("error");
      expect(last.error.usage.inputTokens).toBe(0);
    }
  });

  test("retries a 429 and succeeds", async () => {
    const replay = replayFetch(retryCassette);
    const stream = streamAnthropic(model, baseCtx, {
      apiKey: "test",
      fetch: replay.fetch,
      maxRetries: 1,
    });
    const result = await stream.result();
    expect(result.stopReason).toBe("end");
    expect(result.content).toEqual([{ type: "text", text: "ok" }]);
    expect(replay.calls.length).toBe(2);
    replay.assertExhausted();
  });

  test("replays assistant thinking with signature and tool results", async () => {
    const replay = replayFetch(textCassette);
    const ctx: LlmContext = {
      messages: [
        { role: "user", content: [{ type: "text", text: "check" }], timestamp: 1 },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "hmm", signature: "SIG_1" },
            { type: "toolCall", id: "toolu_9", name: "get_weather", arguments: { city: "Nice" } },
          ],
          model: "anthropic/claude-opus-5",
          usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
          stopReason: "toolUse",
          timestamp: 2,
        },
        {
          role: "toolResult",
          toolCallId: "toolu_9",
          toolName: "get_weather",
          content: [{ type: "text", text: "sunny" }],
          isError: false,
          timestamp: 3,
        },
      ],
    };
    const stream = streamAnthropic(model, ctx, { apiKey: "test", fetch: replay.fetch });
    await stream.result();
    const body = JSON.parse(replay.calls[0]?.body ?? "{}");
    expect(body.messages[1].content[0]).toEqual({
      type: "thinking",
      thinking: "hmm",
      signature: "SIG_1",
    });
    expect(body.messages[2].content[0].type).toBe("tool_result");
    expect(body.messages[2].content[0].tool_use_id).toBe("toolu_9");
  });

  async function sent(
    id: string,
    opts: { thinkingLevel?: string; madeBy?: string; provider?: string } = {},
  ) {
    const replay = replayFetch(textCassette);
    const target: ModelInfo = { ...model, provider: opts.provider ?? "anthropic", id };
    const ctx: LlmContext = {
      messages: [
        { role: "user", content: [{ type: "text", text: "check" }], timestamp: 1 },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "hmm", signature: "SIG_1" },
            { type: "thinking", thinking: "", signature: "HIDDEN", redacted: true },
            { type: "text", text: "Checked." },
          ],
          model: opts.madeBy ?? `anthropic/${id}`,
          usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
          stopReason: "end",
          timestamp: 2,
        },
        { role: "user", content: [{ type: "text", text: "go on" }], timestamp: 3 },
      ],
    };
    await streamAnthropic(target, ctx, {
      apiKey: "test",
      fetch: replay.fetch,
      ...(opts.thinkingLevel ? { thinkingLevel: opts.thinkingLevel } : {}),
    }).result();
    const call = replay.calls[0];
    const body = JSON.parse(call?.body ?? "{}");
    return {
      thinking: body.thinking,
      beta: call?.headers["anthropic-beta"],
      replayed: body.messages[1].content as Record<string, unknown>[],
    };
  }

  const BETA = "thinking-binding-controls-2026-08-01";
  const DROP = { block_binding: { prefix_mismatch_behavior: "drop_block" } };

  test.each([
    "claude-opus-5-5",
    "claude-opus-5-6",
    "claude-sonnet-5-6",
    "claude-haiku-5-5",
    "claude-fable-5-1",
    "claude-fable-5-2",
    "claude-opus-5-6-20261101",
  ])("%s drops thinking whose history changed", async (id) => {
    const asked = await sent(id, { thinkingLevel: "high" });
    expect(asked.thinking).toEqual({ type: "adaptive", display: "summarized", ...DROP });
    expect(asked.beta).toBe(BETA);
    // Leaving the level out still thinks, so the check still runs.
    const unasked = await sent(id);
    expect(unasked.thinking).toEqual({ type: "adaptive", ...DROP });
    expect(unasked.beta).toBe(BETA);
  });

  test.each([
    "claude-opus-5",
    "claude-opus-5-20260723",
    "claude-opus-4-8",
    "claude-fable-5",
  ])("%s does not run the check and gets no setting", async (id) => {
    const asked = await sent(id, { thinkingLevel: "high" });
    expect(asked.thinking).toEqual({ type: "adaptive", display: "summarized" });
    expect(asked.beta).toBeUndefined();
    expect((await sent(id)).thinking).toBeUndefined();
  });

  test("adds its beta to the ones a caller asks for", async () => {
    const replay = replayFetch(textCassette);
    await streamAnthropic({ ...model, id: "claude-opus-5-6" }, baseCtx, {
      apiKey: "test",
      fetch: replay.fetch,
      headers: { "Anthropic-Beta": "context-1m" },
    }).result();
    expect(new Headers(replay.calls[0]?.headers).get("anthropic-beta")).toBe(`context-1m,${BETA}`);
  });

  test("sends no old thinking, and no setting, while thinking is off", async () => {
    const off = await sent("claude-haiku-5-5", { thinkingLevel: "off" });
    expect(off.thinking).toEqual({ type: "disabled" });
    expect(off.beta).toBeUndefined();
    expect(off.replayed).toEqual([{ type: "text", text: "Checked." }]);
  });

  test("leaves the setting out for a host not known to accept it", async () => {
    const other = await sent("claude-opus-5-6", {
      provider: "vercel-ai-gateway",
      thinkingLevel: "high",
    });
    expect(other.thinking).toEqual({ type: "adaptive", display: "summarized" });
    expect(other.beta).toBeUndefined();
  });

  test("keeps another Claude's signed thinking but not another maker's signature", async () => {
    const claude = await sent("claude-opus-5-6", { madeBy: "anthropic/claude-opus-5" });
    expect(claude.replayed.map((block) => block.type)).toEqual([
      "thinking",
      "redacted_thinking",
      "text",
    ]);
    const gpt = await sent("claude-opus-5-6", { madeBy: "openai/gpt-6-sol" });
    expect(gpt.replayed).toEqual([
      { type: "text", text: "hmm" },
      { type: "text", text: "Checked." },
    ]);
  });
});
