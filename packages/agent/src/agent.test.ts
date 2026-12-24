import { describe, expect, test } from "bun:test";
import {
  type AgentEvent,
  type AnyTool,
  customMessage,
  ExtensionHost,
  MemorySessionStore,
  type PermissionRequest,
  type ProfileRuntime,
  type ProfileRuntimeHost,
  SESSION_VERSION,
  SessionTree,
  userMessage,
} from "@mu-agent/core";
import { FakeProvider, fakeModel } from "@mu-agent/core/testing";
import { z } from "zod";
import { Agent } from "./agent.ts";
import { STRUCTURED_OUTPUT_TOOL, StructuredOutputError } from "./structured-output.ts";
import { tool } from "./tool.ts";

function agentWith(provider: FakeProvider, options = {}) {
  return new Agent({ provider, model: fakeModel, ...options });
}

describe("tool adapter", () => {
  test("scheduling predicates receive parsed defaults and fail conservatively", () => {
    const adapted = tool({
      name: "scheduled",
      description: "scheduled",
      inputSchema: z.object({ safe: z.boolean().default(false), value: z.coerce.number() }),
      isConcurrencySafe: ({ safe, value }) => {
        if (value === 99) throw new Error("predicate failure");
        return safe;
      },
      changesState: ({ safe }) => !safe,
      execute: () => "ok",
    });
    const wire = adapted as AnyTool;
    const changesState = wire.changesState;

    expect(wire.isConcurrencySafe?.({ value: "2" })).toBe(false);
    expect(wire.isConcurrencySafe?.({ safe: true, value: "2" })).toBe(true);
    expect(wire.isConcurrencySafe?.({ safe: true, value: 99 })).toBe(false);
    expect(wire.isConcurrencySafe?.({ value: "bad" })).toBe(false);
    expect(typeof changesState === "function" && changesState({ safe: true, value: "2" })).toBe(
      false,
    );
    expect(typeof changesState === "function" && changesState({ value: "bad" })).toBe(true);
  });
});

describe("Agent", () => {
  test("a provider error's message is on the run result", async () => {
    const provider = new FakeProvider([
      { content: [], stopReason: "error", errorMessage: "invalid api key" },
    ]);
    const result = await agentWith(provider).run("hi");
    expect(result.reason).toBe("error");
    expect(result.error).toBe("invalid api key");
  });

  test("run returns the assistant text and totals usage", async () => {
    const provider = new FakeProvider([{ content: [{ type: "text", text: "hello there" }] }]);
    const result = await agentWith(provider).run("hi");
    expect(result.text).toBe("hello there");
    expect(result.reason).toBe("done");
    expect(result.usage.inputTokens).toBe(10);
    expect(result.usage.costUsd).toBeGreaterThan(0);
  });

  test("resolves credentials for the provider active on each request", async () => {
    const provider = new FakeProvider([{ content: [{ type: "text", text: "ok" }] }]);
    const providers: string[] = [];
    const agent = agentWith(provider, {
      getCredentials: async (providerId: string) => {
        providers.push(providerId);
        return { type: "apiKey" as const, apiKey: "fresh" };
      },
    });
    await agent.run("go");

    expect(await provider.streamOptions[0]?.getCredentials?.()).toEqual({
      type: "apiKey",
      apiKey: "fresh",
    });
    expect(providers).toEqual(["fake"]);
  });

  test("passes the stable session id to every provider request", async () => {
    const provider = new FakeProvider([{ content: [{ type: "text", text: "ok" }] }]);
    const agent = agentWith(provider, { sessionId: "session-for-provider" });

    await agent.run("go");

    expect(provider.streamOptions[0]?.sessionId).toBe("session-for-provider");
  });

  test("a custom tool is registered in a few lines and receives validated args", async () => {
    const provider = new FakeProvider([
      { content: [{ type: "toolCall", id: "c1", name: "add", arguments: { a: 2, b: 3 } }] },
      { content: [{ type: "text", text: "the sum is 5" }] },
    ]);
    const add = tool({
      name: "add",
      description: "Add two numbers",
      inputSchema: z.object({ a: z.number(), b: z.number() }),
      execute: ({ a, b }) => `${a + b}`,
    });
    const result = await agentWith(provider, { tools: [add] }).run("add 2 and 3");
    const toolResult = result.messages.find((m) => m.role === "toolResult");
    expect(toolResult?.role === "toolResult" && toolResult.content[0]).toEqual({
      type: "text",
      text: "5",
    });
  });

  test("invalid tool args are rejected before execute runs", async () => {
    let ran = false;
    const provider = new FakeProvider([
      { content: [{ type: "toolCall", id: "c1", name: "add", arguments: { a: "x" } }] },
      { content: [{ type: "text", text: "sorry" }] },
    ]);
    const add = tool({
      name: "add",
      description: "Add two numbers",
      inputSchema: z.object({ a: z.number(), b: z.number() }),
      execute: () => {
        ran = true;
        return "never";
      },
    });
    const result = await agentWith(provider, { tools: [add] }).run("add");
    expect(ran).toBe(false);
    const toolResult = result.messages.find((m) => m.role === "toolResult");
    expect(toolResult?.role === "toolResult" && toolResult.isError).toBe(true);
    expect(
      toolResult?.role === "toolResult" &&
        toolResult.content[0]?.type === "text" &&
        toolResult.content[0].text,
    ).toContain("Invalid arguments");
  });

  test("streaming updates reach the tool's update callback", async () => {
    const provider = new FakeProvider([
      { content: [{ type: "toolCall", id: "c1", name: "chatty", arguments: {} }] },
      { content: [{ type: "text", text: "ok" }] },
    ]);
    const chatty = tool({
      name: "chatty",
      description: "Streams progress",
      inputSchema: z.object({}),
      execute: (_args, { update }) => {
        update("step 1");
        return "done";
      },
    });
    const agent = agentWith(provider, { tools: [chatty] });
    const stream = agent.stream("go");
    const seen: string[] = [];
    for await (const event of stream) {
      if (event.type === "tool_execution_update") {
        const block = event.partial[0];
        if (block?.type === "text") seen.push(block.text);
      }
    }
    await stream.result();
    expect(seen).toEqual(["step 1"]);
  });

  test("asynchronous subscribers retain publication order", async () => {
    const provider = new FakeProvider([{ content: [{ type: "text", text: "answer" }] }]);
    const agent = agentWith(provider);
    const seen: string[] = [];
    agent.subscribe(async (event) => {
      if (event.type === "agent_start") await Bun.sleep(10);
      seen.push(event.type);
    });

    await agent.run("hello");
    await Bun.sleep(20);
    expect(seen[0]).toBe("agent_start");
    expect(seen.at(-1)).toBe("agent_end");
    expect(seen.indexOf("message_start")).toBeLessThan(seen.indexOf("message_end"));
  });
});

describe("structured output", () => {
  const schema = z.object({ city: z.string(), population: z.number() });

  test("returns typed, validated data", async () => {
    const provider = new FakeProvider([
      {
        content: [
          {
            type: "toolCall",
            id: "c1",
            name: STRUCTURED_OUTPUT_TOOL,
            arguments: { city: "Paris", population: 2100000 },
          },
        ],
      },
    ]);
    const result = await agentWith(provider).run("describe Paris", { output: schema });
    expect(result.output).toEqual({ city: "Paris", population: 2100000 });
    expect(result.output.population).toBeGreaterThan(0);
  });

  test("schema violations are reported back to the model instead of resolving", async () => {
    const provider = new FakeProvider([
      {
        content: [
          {
            type: "toolCall",
            id: "c1",
            name: STRUCTURED_OUTPUT_TOOL,
            arguments: { city: "Paris", population: "lots" },
          },
        ],
      },
      {
        content: [
          {
            type: "toolCall",
            id: "c2",
            name: STRUCTURED_OUTPUT_TOOL,
            arguments: { city: "Paris", population: 2100000 },
          },
        ],
      },
    ]);
    const result = await agentWith(provider).run("describe Paris", { output: schema });
    expect(result.output).toEqual({ city: "Paris", population: 2100000 });
    const errors = result.messages.filter((m) => m.role === "toolResult" && m.isError);
    expect(errors.length).toBe(1);
  });

  test("reminds the model to report when it ends with prose instead", async () => {
    const provider = new FakeProvider([
      { content: [{ type: "text", text: "Paris has about 2.1 million people." }] },
      {
        content: [
          {
            type: "toolCall",
            id: "c1",
            name: STRUCTURED_OUTPUT_TOOL,
            arguments: { city: "Paris", population: 2100000 },
          },
        ],
      },
    ]);
    const result = await agentWith(provider).run("describe Paris", { output: schema });
    expect(result.output).toEqual({ city: "Paris", population: 2100000 });
    expect(provider.callCount).toBe(2);
    const reminder = result.messages.find((m) => m.role === "custom");
    expect(reminder?.role === "custom" && reminder.customType).toBe("system-reminder");
  });

  test("throws with the run attached when the model never reports despite reminders", async () => {
    const provider = new FakeProvider([
      { content: [{ type: "text", text: "I'd rather chat" }] },
      { content: [{ type: "text", text: "still chatting" }] },
      { content: [{ type: "text", text: "no" }] },
      { content: [{ type: "text", text: "unreachable" }] },
    ]);
    const error = await agentWith(provider)
      .run("describe Paris", { output: schema })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(StructuredOutputError);
    const failure = error as StructuredOutputError;
    expect(failure.message).toContain("never produced a valid one");
    expect(failure.message).toContain("after 2 reminders");
    expect(provider.callCount).toBe(3);
    expect(failure.result.text).toBe("no");
    expect(failure.result.messages.length).toBeGreaterThan(0);
  });

  test("a provider error is reported, not retried, and its reason survives", async () => {
    const provider = new FakeProvider([
      { content: [], stopReason: "error", errorMessage: "429 rate limited" },
    ]);
    const error = await agentWith(provider)
      .run("describe Paris", { output: schema })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(StructuredOutputError);
    expect((error as Error).message).toContain("run ended: error — 429 rate limited");
    expect((error as StructuredOutputError).result.error).toBe("429 rate limited");
    expect(provider.callCount).toBe(1);
  });
});

describe("budgets", () => {
  test("maxTurns halts with a typed reason", async () => {
    const provider = new FakeProvider(
      Array.from({ length: 6 }, (_, i) => ({
        content: [{ type: "toolCall" as const, id: `c${i}`, name: "noop", arguments: {} }],
      })),
    );
    const noop = tool({
      name: "noop",
      description: "does nothing",
      inputSchema: z.object({}),
      execute: () => "ok",
    });
    const result = await agentWith(provider, {
      tools: [noop],
      budget: { maxTurns: 3 },
    }).run("loop");
    expect(result.reason).toBe("maxTurns");
  });

  test("maxCostUsd halts with a typed reason", async () => {
    const provider = new FakeProvider(
      Array.from({ length: 6 }, (_, i) => ({
        content: [{ type: "toolCall" as const, id: `c${i}`, name: "noop", arguments: {} }],
      })),
    );
    const noop = tool({
      name: "noop",
      description: "does nothing",
      inputSchema: z.object({}),
      execute: () => "ok",
    });
    // Each fake turn costs 0.0001.
    const result = await agentWith(provider, {
      tools: [noop],
      budget: { maxCostUsd: 0.00025 },
    }).run("loop");
    expect(result.reason).toBe("maxCostUsd");
    expect(result.usage.costUsd).toBeGreaterThanOrEqual(0.00025);
  });

  test("maxTokens halts with a typed reason", async () => {
    const provider = new FakeProvider(
      Array.from({ length: 6 }, (_, i) => ({
        content: [{ type: "toolCall" as const, id: `c${i}`, name: "noop", arguments: {} }],
      })),
    );
    const noop = tool({
      name: "noop",
      description: "does nothing",
      inputSchema: z.object({}),
      execute: () => "ok",
    });
    // 15 tokens per fake turn.
    const result = await agentWith(provider, {
      tools: [noop],
      budget: { maxTokens: 30 },
    }).run("loop");
    expect(result.reason).toBe("maxTokens");
  });
});

describe("permissions", () => {
  function dangerProvider() {
    return new FakeProvider([
      { content: [{ type: "toolCall", id: "c1", name: "danger", arguments: { x: 1 } }] },
      { content: [{ type: "text", text: "finished" }] },
    ]);
  }
  function dangerTool(onRun: () => void) {
    return tool({
      name: "danger",
      description: "does something risky",
      inputSchema: z.object({ x: z.number() }),
      execute: () => {
        onRun();
        return "ran";
      },
    });
  }

  test("user-registered tools run without permission config", async () => {
    let ran = false;
    await agentWith(dangerProvider(), {
      tools: [
        dangerTool(() => {
          ran = true;
        }),
      ],
    }).run("go");
    expect(ran).toBe(true);
  });

  test("an ask rule with no callback denies rather than hanging", async () => {
    let ran = false;
    const result = await agentWith(dangerProvider(), {
      tools: [
        dangerTool(() => {
          ran = true;
        }),
      ],
      permissions: [{ permission: "*", pattern: "*", action: "ask" }],
    }).run("go");
    expect(ran).toBe(false);
    const toolResult = result.messages.find((m) => m.role === "toolResult");
    expect(toolResult?.role === "toolResult" && toolResult.isError).toBe(true);
  });

  test("onPermission callback resolves an ask", async () => {
    let ran = false;
    const asked: string[] = [];
    await agentWith(dangerProvider(), {
      tools: [
        dangerTool(() => {
          ran = true;
        }),
      ],
      permissions: [{ permission: "*", pattern: "*", action: "ask" }],
      onPermission: async (request: PermissionRequest) => {
        asked.push(request.toolName);
        return "allow";
      },
    }).run("go");
    expect(ran).toBe(true);
    expect(asked).toEqual(["danger"]);
  });

  test("tool-owned permission details reach the approval request", async () => {
    let request: PermissionRequest | undefined;
    const danger = tool({
      name: "danger",
      description: "does something risky",
      inputSchema: z.object({ x: z.number() }),
      permissionDetails: ({ x }) => ({
        description: `Change value to ${x}`,
        preview: { kind: "text", lines: [`value: ${x}`] },
      }),
      execute: () => "ran",
    });
    await agentWith(dangerProvider(), {
      tools: [danger],
      permissions: [{ permission: "*", pattern: "*", action: "ask" }],
      onPermission: async (asked: PermissionRequest) => {
        request = asked;
        return "allow";
      },
    }).run("go");

    expect(request?.description).toBe("Change value to 1");
    expect(request?.preview).toEqual({ kind: "text", lines: ["value: 1"] });
  });

  test("onPermission denial blocks the call", async () => {
    let ran = false;
    await agentWith(dangerProvider(), {
      tools: [
        dangerTool(() => {
          ran = true;
        }),
      ],
      permissions: [{ permission: "*", pattern: "*", action: "ask" }],
      onPermission: async () => "deny",
    }).run("go");
    expect(ran).toBe(false);
  });

  test("a denial message reaches the model with the error", async () => {
    const result = await agentWith(dangerProvider(), {
      tools: [dangerTool(() => {})],
      permissions: [{ permission: "*", pattern: "*", action: "ask" }],
      onPermission: async () => ({ outcome: "deny", message: "use the staging copy" }),
    }).run("go");
    const toolResult = result.messages.find((m) => m.role === "toolResult");
    const text =
      toolResult?.role === "toolResult" && toolResult.content[0]?.type === "text"
        ? toolResult.content[0].text
        : "";
    expect(text).toContain("The user said: use the staging copy");
  });

  test("a call with several targets asks only about those not allowed", async () => {
    let request: PermissionRequest | undefined;
    let ran = false;
    const multi = tool({
      name: "danger",
      description: "runs several steps",
      inputSchema: z.object({ x: z.number() }),
      permissionTargets: () => [
        { pattern: "safe step" },
        { permission: "danger:net", pattern: "fetch a", remember: "fetch *" },
      ],
      execute: () => {
        ran = true;
        return "ran";
      },
    });
    await agentWith(dangerProvider(), {
      tools: [multi],
      permissions: [
        { permission: "*", pattern: "*", action: "ask" },
        { permission: "danger", pattern: "safe step", action: "allow" },
      ],
      onPermission: async (asked: PermissionRequest) => {
        request = asked;
        return "allow";
      },
    }).run("go");
    expect(ran).toBe(true);
    expect(request?.allowRules).toEqual([{ permission: "danger:net", pattern: "fetch *" }]);
  });

  test("a denied target blocks the call without asking", async () => {
    let asked = false;
    let ran = false;
    const multi = tool({
      name: "danger",
      description: "runs several steps",
      inputSchema: z.object({ x: z.number() }),
      permissionTargets: () => [{ pattern: "ok" }, { pattern: "bad" }],
      execute: () => {
        ran = true;
        return "ran";
      },
    });
    await agentWith(dangerProvider(), {
      tools: [multi],
      permissions: [
        { permission: "*", pattern: "*", action: "ask" },
        { permission: "danger", pattern: "bad", action: "deny" },
      ],
      onPermission: async () => {
        asked = true;
        return "allow";
      },
    }).run("go");
    expect(asked).toBe(false);
    expect(ran).toBe(false);
  });

  test("allow rules skip the callback entirely", async () => {
    let ran = false;
    let asked = false;
    await agentWith(dangerProvider(), {
      tools: [
        dangerTool(() => {
          ran = true;
        }),
      ],
      permissions: [{ permission: "*", pattern: "*", action: "allow" }],
      onPermission: async () => {
        asked = true;
        return "deny";
      },
    }).run("go");
    expect(ran).toBe(true);
    expect(asked).toBe(false);
  });

  test("tool-owned permission patterns are matched and exposed to approvals", async () => {
    let ran = false;
    let request: PermissionRequest | undefined;
    const danger = tool({
      name: "danger",
      description: "does something risky",
      inputSchema: z.object({ x: z.number() }),
      permissionPattern: ({ x }) => `value ${x}`,
      execute: () => {
        ran = true;
        return "ran";
      },
    });

    await agentWith(dangerProvider(), {
      tools: [danger],
      permissions: [{ permission: "danger", pattern: "value 1", action: "allow" }],
      onPermission: async () => "deny" as const,
    }).run("go");
    expect(ran).toBe(true);

    await agentWith(dangerProvider(), {
      tools: [danger],
      permissions: [{ permission: "danger", pattern: "value 2", action: "allow" }],
      onPermission: async (asked: PermissionRequest) => {
        request = asked;
        return "deny";
      },
    }).run("go");
    expect(request?.pattern).toBe("value 1");
  });

  test("tool-owned permission scopes retain concrete tool rule matching", async () => {
    let ran = 0;
    const inspect = tool({
      name: "danger",
      description: "inspect",
      inputSchema: z.object({ x: z.number() }),
      permissionScope: () => "danger:inspect",
      permissionPattern: ({ x }) => `inspect ${x}`,
      execute: () => {
        ran++;
        return "done";
      },
    });

    await agentWith(dangerProvider(), {
      tools: [inspect],
      permissions: [
        { permission: "*", pattern: "*", action: "ask" },
        { permission: "danger:inspect", pattern: "*", action: "allow" },
      ],
    }).run("go");
    expect(ran).toBe(1);

    let request: PermissionRequest | undefined;
    await agentWith(dangerProvider(), {
      tools: [inspect],
      permissions: [
        { permission: "danger:inspect", pattern: "*", action: "allow" },
        { permission: "danger", pattern: "*", action: "ask" },
      ],
      onPermission: async (asked: PermissionRequest) => {
        request = asked;
        return "deny";
      },
    }).run("go");
    expect(request?.toolName).toBe("danger");
    expect(request?.permission).toBe("danger:inspect");
  });

  test("deny rules block without asking", async () => {
    let asked = false;
    await agentWith(dangerProvider(), {
      tools: [dangerTool(() => {})],
      permissions: [{ permission: "danger", pattern: "*", action: "deny" }],
      onPermission: async () => {
        asked = true;
        return "allow";
      },
    }).run("go");
    expect(asked).toBe(false);
  });

  test("permission events are emitted on the stream", async () => {
    const agent = agentWith(dangerProvider(), {
      tools: [dangerTool(() => {})],
      permissions: [{ permission: "*", pattern: "*", action: "ask" }],
      onPermission: async () => "allow" as const,
    });
    const stream = agent.stream("go");
    const types: string[] = [];
    for await (const event of stream) types.push(event.type);
    await stream.result();
    expect(types).toContain("permission_asked");
    expect(types).toContain("permission_resolved");
  });

  test("permission rules can change between runs", async () => {
    let ran = false;
    const agent = agentWith(dangerProvider(), {
      tools: [
        dangerTool(() => {
          ran = true;
        }),
      ],
      permissions: [{ permission: "*", pattern: "*", action: "deny" }],
    });
    agent.setPermissions([{ permission: "*", pattern: "*", action: "allow" }]);

    await agent.run("go");
    expect(ran).toBe(true);
    expect(agent.permissions).toEqual([{ permission: "*", pattern: "*", action: "allow" }]);
  });

  test("permission rules can change while a run is active", async () => {
    let releaseFirst!: () => void;
    let markFirstStarted!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      markFirstStarted = resolve;
    });
    const holdFirst = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const executed: number[] = [];
    const danger = tool({
      name: "danger",
      description: "does something risky",
      inputSchema: z.object({ step: z.number() }),
      execute: async ({ step }) => {
        executed.push(step);
        if (step === 1) {
          markFirstStarted();
          await holdFirst;
        }
        return "ran";
      },
    });
    const provider = new FakeProvider([
      {
        content: [{ type: "toolCall", id: "c1", name: "danger", arguments: { step: 1 } }],
      },
      {
        content: [{ type: "toolCall", id: "c2", name: "danger", arguments: { step: 2 } }],
      },
      { content: [{ type: "text", text: "finished" }] },
    ]);
    const agent = agentWith(provider, {
      tools: [danger],
      permissions: [{ permission: "*", pattern: "*", action: "allow" }],
    });

    const running = agent.run("go");
    await firstStarted;
    agent.setPermissions([{ permission: "*", pattern: "*", action: "deny" }]);
    releaseFirst();
    const result = await running;

    expect(executed).toEqual([1]);
    expect(agent.permissions).toEqual([{ permission: "*", pattern: "*", action: "deny" }]);
    const secondResult = result.messages.find(
      (message) => message.role === "toolResult" && message.toolCallId === "c2",
    );
    expect(secondResult?.role === "toolResult" && secondResult.isError).toBe(true);
  });

  test("an allowed request can add a rule for later calls in the same run", async () => {
    let asked = 0;
    let agent: Agent;
    const provider = new FakeProvider([
      { content: [{ type: "toolCall", id: "c1", name: "danger", arguments: { x: 1 } }] },
      { content: [{ type: "toolCall", id: "c2", name: "danger", arguments: { x: 1 } }] },
      { content: [{ type: "text", text: "finished" }] },
    ]);
    agent = agentWith(provider, {
      tools: [dangerTool(() => {})],
      permissions: [{ permission: "*", pattern: "*", action: "ask" }],
      onPermission: async (request: PermissionRequest) => {
        asked++;
        agent.addPermissionRule({
          permission: request.permission,
          pattern: request.pattern,
          action: "allow",
        });
        return "allow";
      },
    });

    await agent.run("go");
    expect(asked).toBe(1);
  });

  test("abort releases an onPermission callback that never settles", async () => {
    const provider = new FakeProvider([
      { content: [{ type: "toolCall", id: "c1", name: "danger", arguments: { x: 1 } }] },
    ]);
    let permissionAsked!: () => void;
    const asked = new Promise<void>((resolve) => {
      permissionAsked = resolve;
    });
    const agent = agentWith(provider, {
      tools: [dangerTool(() => {})],
      permissions: [{ permission: "*", pattern: "*", action: "ask" }],
      onPermission: () => {
        permissionAsked();
        return new Promise<"allow" | "deny">(() => {});
      },
    });

    const running = agent.run("go");
    await asked;
    agent.abort();
    const result = await Promise.race([
      running,
      Bun.sleep(500).then(() => {
        throw new Error("abort did not release the pending permission");
      }),
    ]);
    expect(result.reason).toBe("aborted");
  });
});

describe("steering, follow-ups and abort", () => {
  test("send injects a message before the next LLM call", async () => {
    const provider = new FakeProvider([
      { content: [{ type: "toolCall", id: "c1", name: "noop", arguments: {} }], delayMs: 20 },
      { content: [{ type: "text", text: "ok" }] },
    ]);
    const noop = tool({
      name: "noop",
      description: "noop",
      inputSchema: z.object({}),
      execute: () => "ok",
    });
    const agent = agentWith(provider, { tools: [noop] });
    const running = agent.run("start");
    await Bun.sleep(5);
    agent.send("changed my mind");
    await running;

    const second = provider.requests[1];
    const texts = second?.messages.flatMap((m) =>
      m.role === "user" ? m.content.filter((c) => c.type === "text").map((c) => c.text) : [],
    );
    expect(texts).toContain("changed my mind");
  });

  test("followUp wakes a run that would otherwise stop", async () => {
    const provider = new FakeProvider([
      { content: [{ type: "text", text: "first" }], delayMs: 10 },
      { content: [{ type: "text", text: "second" }] },
    ]);
    const agent = agentWith(provider);
    const running = agent.run("go");
    await Bun.sleep(3);
    agent.followUp("actually, continue");
    const result = await running;
    expect(provider.callCount).toBe(2);
    expect(result.text).toBe("second");
  });

  test("steering and follow-ups can carry images", async () => {
    const provider = new FakeProvider([
      { content: [{ type: "text", text: "first" }], delayMs: 20 },
      { content: [{ type: "text", text: "second" }] },
      { content: [{ type: "text", text: "third" }] },
    ]);
    const agent = new Agent({
      provider,
      model: { ...fakeModel, modalities: ["text", "image"] },
    });
    expect(agent.acceptsImages).toBe(true);
    const image = { type: "image" as const, mimeType: "image/png", data: "AAAA" };
    const running = agent.run("go");
    await Bun.sleep(3);
    agent.send([{ type: "text", text: "steer [image 1 · 1×1]" }, image]);
    agent.followUp([{ type: "text", text: "later [image 2 · 1×1]" }, image]);
    await running;
    const users = (provider.requests[2]?.messages ?? []).filter((m) => m.role === "user");
    expect(users.map((m) => m.content.filter((block) => block.type === "image").length)).toEqual([
      0, 1, 1,
    ]);
    expect(new Agent({ provider, model: fakeModel }).acceptsImages).toBe(false);
  });

  test("multiple follow-ups are delivered one at a time in queue order", async () => {
    const provider = new FakeProvider([
      { content: [{ type: "text", text: "initial" }], delayMs: 20 },
      { content: [{ type: "text", text: "first follow-up answer" }] },
      { content: [{ type: "text", text: "second follow-up answer" }] },
    ]);
    const agent = agentWith(provider);
    const running = agent.run("go");
    await Bun.sleep(3);
    agent.followUp("first queued message");
    agent.followUp("second queued message");

    const result = await running;

    expect(provider.callCount).toBe(3);
    const secondRequest = JSON.stringify(provider.requests[1]?.messages);
    expect(secondRequest).toContain("first queued message");
    expect(secondRequest).not.toContain("second queued message");
    const thirdRequest = JSON.stringify(provider.requests[2]?.messages);
    expect(thirdRequest).toContain("first queued message");
    expect(thirdRequest).toContain("second queued message");
    expect(result.text).toBe("second follow-up answer");
  });

  test("a queued message can be removed before the loop delivers it", async () => {
    const provider = new FakeProvider([
      { content: [{ type: "text", text: "first" }], delayMs: 20 },
      { content: [{ type: "text", text: "second" }] },
    ]);
    const agent = agentWith(provider);
    const running = agent.run("go");
    await Bun.sleep(3);
    agent.followUp("keep this");
    agent.followUp("edit this");

    expect(agent.removeQueuedMessage("follow-up", "edit this")).toBe(true);
    expect(agent.removeQueuedMessage("follow-up", "not queued")).toBe(false);
    await running;

    expect(provider.callCount).toBe(2);
    const delivered = provider.requests[1]?.messages
      .filter((message) => message.role === "user")
      .flatMap((message) =>
        message.content.filter((block) => block.type === "text").map((block) => block.text),
      );
    expect(delivered).toContain("keep this");
    expect(delivered).not.toContain("edit this");
  });

  test("a queued follow-up sent now joins the running turn, images included", async () => {
    const provider = new FakeProvider([
      { content: [{ type: "text", text: "first" }], delayMs: 20 },
      { content: [{ type: "text", text: "second" }] },
      { content: [{ type: "text", text: "third" }] },
    ]);
    const agent = new Agent({ provider, model: { ...fakeModel, modalities: ["text", "image"] } });
    const image = { type: "image" as const, mimeType: "image/png", data: "AAAA" };
    expect(agent.sendQueuedNow("nothing runs")).toBe(false);
    const running = agent.run("go");
    await Bun.sleep(3);
    agent.followUp("later");
    agent.followUp([{ type: "text", text: "urgent [image 1 · 1×1]" }, image]);

    expect(agent.sendQueuedNow("not queued")).toBe(false);
    expect(agent.sendQueuedNow("urgent [image 1 · 1×1]")).toBe(true);
    expect(agent.removeQueuedMessage("follow-up", "urgent [image 1 · 1×1]")).toBe(false);
    await running;

    const users = (index: number) =>
      (provider.requests[index]?.messages ?? []).filter((message) => message.role === "user");
    expect(JSON.stringify(users(1))).toContain("urgent");
    expect(JSON.stringify(users(1))).not.toContain("later");
    expect(
      users(1)
        .at(-1)
        ?.content.some((block) => block.type === "image"),
    ).toBe(true);
    expect(JSON.stringify(users(2))).toContain("later");
  });

  test("abort ends the run with reason aborted", async () => {
    const provider = new FakeProvider([{ content: [{ type: "text", text: "slow" }], delayMs: 60 }]);
    const agent = agentWith(provider);
    const running = agent.run("go");
    setTimeout(() => agent.abort(), 10);
    const result = await running;
    expect(result.reason).toBe("aborted");
  });

  test("the next run is told the user interrupted the last one", async () => {
    const provider = new FakeProvider([
      { content: [{ type: "text", text: "slow" }], delayMs: 60 },
      { content: [{ type: "text", text: "you stopped me" }] },
    ]);
    const agent = agentWith(provider);
    const running = agent.run("go");
    setTimeout(() => agent.abort({ by: "user", via: "esc" }), 10);
    await running;

    const recorded = agent.session
      .activePath()
      .flatMap((entry) => (entry.type === "message" ? [entry.message] : []))
      .at(-1);
    expect(recorded).toMatchObject({
      customType: "interrupted",
      details: { by: "user", via: "esc" },
    });

    await agent.run("what happened");
    const sent = provider.requests[1]?.messages.flatMap((message) =>
      message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])),
    );
    expect(sent?.at(-2)).toStartWith("<interrupted>\nThe user interrupted this run");
    expect(sent?.at(-1)).toBe("what happened");
  });

  test("a profile follow-up starts a new run while the agent is idle", async () => {
    const provider = new FakeProvider([
      { content: [{ type: "text", text: "waiting" }] },
      { content: [{ type: "text", text: "background work handled" }] },
    ]);
    let host: ProfileRuntimeHost | undefined;
    const runtime: ProfileRuntime = {
      attach: (attached) => {
        host = attached;
      },
    };
    const agent = agentWith(provider, { runtime });
    const events: AgentEvent[] = [];
    agent.subscribe((event) => {
      events.push(event);
    });

    await agent.run("start work");
    expect(agent.isRunning).toBe(false);

    host?.emit({
      type: "task_exited",
      taskId: "task_1",
      exitCode: 0,
      status: "exited",
    });
    host?.followUp("Background task task_1 finished successfully.");
    await agent.waitForIdle();

    expect(provider.callCount).toBe(2);
    expect(events.some((event) => event.type === "task_exited")).toBe(true);
    expect(
      provider.requests[1]?.messages.some(
        (message) =>
          message.role === "user" &&
          message.content.some(
            (content) =>
              content.type === "text" && content.text.includes("task_1 finished successfully"),
          ),
      ),
    ).toBe(true);
    await agent.shutdown();
  });

  describe("background notices", () => {
    const sees = (provider: FakeProvider, call: number, text: string) =>
      JSON.stringify(provider.requests[call]?.messages ?? []).includes(text);
    const gatedTool = (name: string, calls: string[], gate?: Promise<void>) =>
      tool({
        name,
        description: name,
        inputSchema: z.object({}),
        execute: async () => {
          calls.push(name);
          await gate;
          return `${name} done`;
        },
      });
    const hostOf = () => {
      let host: ProfileRuntimeHost | undefined;
      const runtime: ProfileRuntime = {
        attach: (attached) => {
          host = attached;
        },
      };
      return { runtime, host: () => host as ProfileRuntimeHost };
    };

    test("a notice mid-run reaches the next model call and planned tool calls still run", async () => {
      let open = () => {};
      const gate = new Promise<void>((resolve) => {
        open = resolve;
      });
      const calls: string[] = [];
      const provider = new FakeProvider([
        {
          content: [
            { type: "toolCall", id: "c1", name: "slow", arguments: {} },
            { type: "toolCall", id: "c2", name: "quick", arguments: {} },
          ],
        },
        { content: [{ type: "text", text: "noted" }] },
      ]);
      const { runtime, host } = hostOf();
      const agent = agentWith(provider, {
        runtime,
        tools: [gatedTool("slow", calls, gate), gatedTool("quick", calls)] as AnyTool[],
      });
      const running = agent.run("work");
      while (calls.length === 0) await Bun.sleep(1);
      host().notify?.(customMessage("background_task", "task_1 exited with code 0"));
      open();
      await running;
      await agent.waitForIdle();

      expect(calls).toEqual(["slow", "quick"]);
      expect(provider.callCount).toBe(2);
      expect(sees(provider, 1, "task_1 exited with code 0")).toBe(true);
      await agent.shutdown();
    });

    test("a notice while idle wakes the agent", async () => {
      const provider = new FakeProvider([
        { content: [{ type: "text", text: "started" }] },
        { content: [{ type: "text", text: "saw it" }] },
      ]);
      const { runtime, host } = hostOf();
      const agent = agentWith(provider, { runtime });
      await agent.run("start");
      host().notify?.(customMessage("background_task", "task_1 exited with code 0"));
      await agent.waitForIdle();
      expect(provider.callCount).toBe(2);
      expect(sees(provider, 1, "task_1 exited with code 0")).toBe(true);
      await agent.shutdown();
    });

    test("after a user abort, notices wait for the user's next message", async () => {
      let open = () => {};
      const gate = new Promise<void>((resolve) => {
        open = resolve;
      });
      const calls: string[] = [];
      const provider = new FakeProvider([
        { content: [{ type: "toolCall", id: "c1", name: "slow", arguments: {} }] },
        { content: [{ type: "text", text: "next answer" }] },
      ]);
      const { runtime, host } = hostOf();
      const agent = agentWith(provider, {
        runtime,
        tools: [gatedTool("slow", calls, gate)] as AnyTool[],
      });
      const held: number[] = [];
      agent.subscribe((event) => {
        if (event.type === "notices_held") held.push(event.count);
      });
      const running = agent.run("work");
      while (calls.length === 0) await Bun.sleep(1);
      agent.abort();
      host().notify?.(customMessage("background_task", "task_1 exited during the abort"));
      open();
      await running;
      host().notify?.(customMessage("background_task", "task_2 exited afterwards"));
      await agent.waitForIdle();
      await Bun.sleep(5);
      expect(provider.callCount).toBe(1);

      await agent.run("what happened?");
      expect(provider.callCount).toBe(2);
      expect(sees(provider, 1, "task_1 exited during the abort")).toBe(true);
      expect(sees(provider, 1, "task_2 exited afterwards")).toBe(true);
      expect(held).toEqual([1, 2, 0]);
      await agent.shutdown();
    });

    test("a user follow-up after an abort releases held notices", async () => {
      const provider = new FakeProvider([
        { content: [{ type: "text", text: "first" }], delayMs: 50 },
        { content: [{ type: "text", text: "second" }] },
      ]);
      const { runtime, host } = hostOf();
      const agent = agentWith(provider, { runtime });
      const running = agent.run("work");
      await Bun.sleep(5);
      agent.abort();
      await running;
      host().notify?.(customMessage("background_task", "task_1 exited with code 0"));
      await agent.waitForIdle();
      expect(provider.callCount).toBe(1);

      agent.followUp("continue");
      await agent.waitForIdle();
      expect(provider.callCount).toBe(2);
      expect(sees(provider, 1, "task_1 exited with code 0")).toBe(true);
      await agent.shutdown();
    });
  });

  test("resize, stop, and awaited shutdown are owned by the agent", async () => {
    const calls: string[] = [];
    let release!: () => void;
    const exited = new Promise<void>((resolve) => {
      release = resolve;
    });
    const runtime: ProfileRuntime = {
      attach: () => calls.push("attach"),
      resize: (cols, rows) => calls.push(`resize:${cols}x${rows}`),
      stop: () => calls.push("stop"),
      shutdown: async () => {
        calls.push("shutdown:start");
        await exited;
        calls.push("shutdown:end");
      },
    };
    const agent = agentWith(new FakeProvider([{ content: [{ type: "text", text: "unused" }] }]), {
      runtime,
    });

    agent.resize(120, 40);
    const shuttingDown = agent.shutdown();
    await Bun.sleep(0);
    expect(calls).toEqual(["attach", "resize:120x40", "stop", "shutdown:start"]);
    release();
    await shuttingDown;
    expect(calls.at(-1)).toBe("shutdown:end");
  });
});

describe("session persistence", () => {
  test("commits the initiating prompt before waiting on the provider", async () => {
    const store = new MemorySessionStore();
    const provider = new FakeProvider([
      { content: [{ type: "text", text: "eventual answer" }], delayMs: 80 },
    ]);
    const agent = agentWith(provider, { sessionId: "prompt-boundary", session: store });
    const running = agent.run("durable prompt");
    while (provider.callCount === 0) await Bun.sleep(1);

    const committed = await store.load("prompt-boundary");
    expect(committed?.messagesAt().map((message) => message.role)).toEqual(["user"]);
    await running;
  });

  test("commits every completed assistant and tool turn before starting the next provider call", async () => {
    const store = new MemorySessionStore();
    const provider = new FakeProvider([
      { content: [{ type: "toolCall", id: "c1", name: "inspect", arguments: {} }] },
      { content: [{ type: "text", text: "finished" }], delayMs: 80 },
    ]);
    const agent = agentWith(provider, {
      sessionId: "turn-boundary",
      session: store,
      tools: [
        {
          name: "inspect",
          description: "inspect",
          inputSchema: { type: "object" },
          execute: async () => ({ content: [{ type: "text" as const, text: "observed" }] }),
        },
      ],
    });
    const running = agent.run("inspect now");
    while (provider.callCount < 2) await Bun.sleep(1);

    const committed = await store.load("turn-boundary");
    expect(committed?.messagesAt().map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "toolResult",
    ]);
    await running;
  });

  test("messages are written to the pluggable store and reload", async () => {
    const provider = new FakeProvider([{ content: [{ type: "text", text: "remembered" }] }]);
    const agent = agentWith(provider, { sessionId: "fixed-id" });
    await agent.run("hi");

    expect(agent.sessionId).toBe("fixed-id");
    const messages = agent.session.messagesAt();
    expect(messages.length).toBe(2); // user prompt + assistant reply
    expect(messages[0]?.role).toBe("user");
    expect(messages[1]?.role).toBe("assistant");
  });

  test("a second run continues the same transcript", async () => {
    const provider = new FakeProvider([
      { content: [{ type: "text", text: "one" }] },
      { content: [{ type: "text", text: "two" }] },
    ]);
    const agent = agentWith(provider);
    await agent.run("first");
    await agent.run("second");

    // The second request must carry the first exchange.
    const secondRequest = provider.requests[1];
    expect(secondRequest?.messages.length).toBeGreaterThanOrEqual(3);
    expect(agent.session.messagesAt().length).toBe(4);
  });

  test("profile context refreshes once, persists, and runs again after resume", async () => {
    const provider = new FakeProvider([
      { content: [{ type: "text", text: "one" }] },
      { content: [{ type: "text", text: "two" }] },
      { content: [{ type: "text", text: "three" }] },
    ]);
    let revision = "one";
    const refreshContext = (messages: import("@mu-agent/core").AgentMessage[]) => {
      const type = `instructions-${revision}`;
      return messages.some((message) => message.role === "custom" && message.customType === type)
        ? []
        : [customMessage(type, revision)];
    };
    const first = agentWith(provider, { refreshContext });
    await first.run("first");
    await first.run("second");

    expect(
      provider.requests[0]?.messages.filter((message) => message.role === "user"),
    ).toHaveLength(2);
    expect(first.session.messagesAt().filter((message) => message.role === "custom")).toHaveLength(
      1,
    );

    revision = "two";
    const resumed = agentWith(provider, { refreshContext });
    resumed.resume(first.session);
    await resumed.run("third");
    const custom = resumed.session.messagesAt().filter((message) => message.role === "custom");
    expect(custom).toHaveLength(2);
    const latest = custom.at(-1);
    expect(
      latest?.role === "custom" && latest.content[0]?.type === "text" && latest.content[0].text,
    ).toBe("two");
  });
});

describe("context between turns", () => {
  const echo = tool({
    name: "echo",
    description: "echo",
    inputSchema: z.object({}),
    execute: () => "ok",
  });
  const call = (id: string) => ({
    content: [{ type: "toolCall" as const, id, name: "echo", arguments: {} }],
    stopReason: "toolUse" as const,
  });

  test("joins the run after tool results, and never restarts one that has answered", async () => {
    const provider = new FakeProvider([
      call("a"),
      call("b"),
      { content: [{ type: "text", text: "done" }] },
    ]);
    const seen: (string | undefined)[] = [];
    const agent = agentWith(provider, {
      tools: [echo],
      permissions: [{ permission: "*", pattern: "*", action: "allow" }],
      betweenTurns: (messages: readonly import("@mu-agent/core").AgentMessage[]) => {
        seen.push(messages.at(-1)?.role);
        return [customMessage("nudge", `after ${seen.length}`)];
      },
    });
    await agent.run("go");
    expect(seen).toEqual(["toolResult", "toolResult"]);
    expect(provider.requests).toHaveLength(3);
    expect(JSON.stringify(provider.requests[1]?.messages)).toContain("after 1");
    expect(agent.session.messagesAt().filter((message) => message.role === "custom")).toHaveLength(
      2,
    );
  });

  test("is not inherited by a child agent", async () => {
    const provider = new FakeProvider([call("a"), { content: [{ type: "text", text: "done" }] }]);
    let asked = 0;
    const parent = agentWith(provider, {
      betweenTurns: () => {
        asked++;
        return [];
      },
    });
    const child = parent.createChild({
      tools: [echo as AnyTool],
      systemPrompt: "child",
      permissions: [{ permission: "*", pattern: "*", action: "allow" }],
    } as never);
    await child.run("go");
    expect(asked).toBe(0);
  });
});

describe("runtime model and thinking changes", () => {
  test("setModel switches the model used for the next turn", async () => {
    const provider = new FakeProvider([
      { content: [{ type: "text", text: "first" }] },
      { content: [{ type: "text", text: "second" }] },
    ]);
    const agent = new Agent({ provider, model: fakeModel });
    expect(agent.modelRef).toBe("fake/fake-1");
    expect(agent.contextWindow).toBe(fakeModel.contextWindow);

    await agent.run("one");
    agent.setModel({ ...fakeModel, id: "fake-2", contextWindow: 200_000 });
    expect(agent.modelRef).toBe("fake/fake-2");
    expect(agent.contextWindow).toBe(200_000);

    const result = await agent.run("two");
    const assistants = result.messages.filter((m) => m.role === "assistant");
    expect(assistants.at(-1)?.role === "assistant" && assistants.at(-1)?.model).toBe("fake/fake-2");
  });

  test("refreshModelInfo adopts newer catalog metadata without recording a model change", async () => {
    const listed = { ...fakeModel, id: "fake-listed", contextWindow: 272_000 };
    const host = new ExtensionHost();
    const publish = (model: typeof listed) =>
      host.register({
        name: `catalog-${model.contextWindow}`,
        activate: (api) => api.registerModels([model]),
      });
    await publish(listed);
    const agent = new Agent({
      provider: new FakeProvider([]),
      model: "fake/fake-listed",
      extensions: host,
    });
    const entries = agent.session.toJsonl().length;
    expect(agent.refreshModelInfo()).toBe(false);

    await publish({ ...listed, contextWindow: 1_000_000 });
    expect(agent.refreshModelInfo()).toBe(true);
    expect(agent.modelRef).toBe("fake/fake-listed");
    expect(agent.contextWindow).toBe(1_000_000);
    expect(agent.session.toJsonl().length).toBe(entries);
  });

  test("refreshModelInfo applies a requested level the newer metadata now offers", async () => {
    const listed = { ...fakeModel, id: "fake-levels", thinking: false };
    const host = new ExtensionHost();
    await host.register({ name: "cached", activate: (api) => api.registerModels([listed]) });
    const agent = new Agent({
      provider: new FakeProvider([]),
      model: "fake/fake-levels",
      thinkingLevel: "default",
      extensions: host,
    });
    expect(agent.thinking).toBe("off");

    await host.register({
      name: "discovered",
      activate: (api) =>
        api.registerModels([
          {
            ...listed,
            thinking: true,
            thinkingLevels: ["default", "off", "high"],
            defaultThinkingLevel: "default",
          },
        ]),
    });
    expect(agent.refreshModelInfo()).toBe(true);
    expect(agent.thinking).toBe("default");
  });

  test("refreshModelInfo leaves an explicitly supplied model alone", async () => {
    const host = new ExtensionHost();
    await host.register({
      name: "catalog",
      activate: (api) => api.registerModels([{ ...fakeModel, contextWindow: 1_000_000 }]),
    });
    const agent = new Agent({ provider: new FakeProvider([]), model: fakeModel, extensions: host });
    expect(agent.refreshModelInfo()).toBe(false);
    expect(agent.contextWindow).toBe(fakeModel.contextWindow);
  });

  test("setThinking is applied to the next request", async () => {
    const provider = new FakeProvider([{ content: [{ type: "text", text: "ok" }] }]);
    const agent = new Agent({ provider, model: fakeModel });
    agent.setThinking("high");
    expect(agent.thinking).toBe("high");
    await agent.run("go");
  });

  test("uses model-specific defaults and supported thinking levels", async () => {
    const provider = new FakeProvider([{ content: [{ type: "text", text: "ok" }] }]);
    const agent = new Agent({
      provider,
      model: {
        ...fakeModel,
        thinkingLevels: ["low", "medium", "xhigh", "ultra"],
        defaultThinkingLevel: "low",
      },
    });

    expect(agent.thinking).toBe("low");
    expect(agent.thinkingLevels).toEqual(["low", "medium", "xhigh", "ultra"]);
    agent.setThinking("ultra");
    agent.setThinking("minimal");
    expect(agent.thinking).toBe("low");

    await agent.run("go");
    expect(provider.streamOptions[0]?.thinkingLevel).toBe("low");
  });

  test("a run warns once when the model does not offer the selected thinking level", async () => {
    const provider = new FakeProvider([
      { content: [{ type: "text", text: "one" }] },
      { content: [{ type: "text", text: "two" }] },
    ]);
    const agent = new Agent({
      provider,
      model: { ...fakeModel, inferred: true },
      thinkingLevel: "xhigh",
    });
    const notices: AgentEvent[] = [];
    agent.subscribe((event) => {
      if (event.type === "thinking_adjusted") notices.push(event);
    });

    await agent.run("first");
    await agent.run("second");

    expect(agent.thinking).toBe("high");
    expect(provider.streamOptions[0]?.thinkingLevel).toBe("high");
    expect(notices).toEqual([
      {
        type: "thinking_adjusted",
        model: "fake/fake-1",
        requested: "xhigh",
        level: "high",
        inferredModel: true,
      },
    ]);
  });

  test("model switches replace an unsupported effort with the new model's default", () => {
    const provider = new FakeProvider([]);
    const agent = new Agent({
      provider,
      model: {
        ...fakeModel,
        thinkingLevels: ["low", "medium", "xhigh", "ultra"],
        defaultThinkingLevel: "low",
      },
      thinkingLevel: "ultra",
    });

    agent.setModel({
      ...fakeModel,
      id: "fake-2",
      thinkingLevels: ["low", "medium", "high"],
      defaultThinkingLevel: "medium",
    });

    expect(agent.thinking).toBe("medium");
    expect(agent.thinkingLevels).toEqual(["low", "medium", "high"]);
  });

  test("resume adopts a stored session instead of starting fresh", async () => {
    const provider = new FakeProvider([
      { content: [{ type: "text", text: "first" }] },
      { content: [{ type: "text", text: "second" }] },
    ]);
    const first = new Agent({ provider, model: fakeModel, sessionId: "kept" });
    await first.run("original question");

    const second = new Agent({ provider, model: fakeModel });
    second.resume(first.session);
    expect(second.sessionId).toBe("kept");

    await second.run("follow up");
    // The resumed transcript carries the original exchange forward.
    const sent = provider.requests[1]?.messages ?? [];
    const texts = sent.flatMap((m) =>
      m.role === "user" ? m.content.filter((c) => c.type === "text").map((c) => c.text) : [],
    );
    expect(texts).toContain("original question");
  });

  test("resume rebuilds usage from the resumed session's history, discarding this process's own prior spend", async () => {
    const provider = new FakeProvider([
      { content: [{ type: "text", text: "old answer" }] },
      { content: [{ type: "text", text: "new answer" }] },
    ]);
    const agent = new Agent({ provider, model: fakeModel });
    await agent.run("old prompt");
    expect(agent.usage.inputTokens).toBeGreaterThan(0);

    agent.send("stale steering");
    agent.followUp("stale follow-up");
    agent.requestCompaction();
    const target = new SessionTree({
      type: "session",
      version: SESSION_VERSION,
      id: "target-session",
      createdAt: new Date(0).toISOString(),
      profile: "default",
      environment: {},
    });
    target.appendMessage(userMessage("target history"));
    target.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "target answer" }],
      model: "fake/fake-1",
      usage: { inputTokens: 500, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0 },
      stopReason: "end",
      timestamp: 1,
    });
    target.append({
      type: "settings-change",
      model: "openai/gpt-5.1",
      thinkingLevel: "high",
    });
    agent.resume(target);

    expect(agent.sessionId).toBe("target-session");
    expect(agent.modelRef).toBe("openai/gpt-5.1");
    expect(agent.thinking).toBe("high");
    // Neither zero (the old bug) nor this process's own pre-resume spend —
    // exactly the resumed session's own assistant usage.
    expect(agent.usage.inputTokens).toBe(500);
    expect(agent.usage.outputTokens).toBe(50);
    expect(agent.contextTokens).toBeGreaterThan(0);
    expect(agent.contextPercent).toBeGreaterThan(0);
    await agent.run("next prompt");

    const request = JSON.stringify(provider.requests[1]?.messages);
    expect(request).toContain("target history");
    expect(request).toContain("next prompt");
    expect(request).not.toContain("old prompt");
    expect(request).not.toContain("stale steering");
    expect(request).not.toContain("stale follow-up");
    expect(provider.callCount).toBe(2);
    expect(JSON.stringify(target.messagesAt())).not.toContain("new answer");
  });

  test("resume also folds in a past compaction's own usage, and starts at zero with no history", () => {
    const withCompaction = new Agent({ provider: new FakeProvider([]), model: fakeModel });
    const compactedTarget = new SessionTree({
      type: "session",
      version: SESSION_VERSION,
      id: "compacted-target",
      createdAt: new Date(0).toISOString(),
      profile: "default",
      environment: {},
    });
    const kept = compactedTarget.appendMessage(userMessage("kept"));
    compactedTarget.append({
      type: "compaction",
      summary: "earlier turns summarized",
      firstKeptEntryId: kept.id,
      usage: { inputTokens: 80, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
    });
    withCompaction.resume(compactedTarget);
    expect(withCompaction.usage.inputTokens).toBe(80);
    expect(withCompaction.usage.outputTokens).toBe(20);

    const fresh = new Agent({ provider: new FakeProvider([]), model: fakeModel });
    const freshTarget = new SessionTree({
      type: "session",
      version: SESSION_VERSION,
      id: "fresh-target",
      createdAt: new Date(0).toISOString(),
      profile: "default",
      environment: {},
    });
    freshTarget.appendMessage(userMessage("no reply yet"));
    fresh.resume(freshTarget);
    expect(fresh.usage.inputTokens).toBe(0);
    expect(fresh.usage.outputTokens).toBe(0);
  });

  test("resume sums usage across every branch in the tree, not just the one resumed into", () => {
    const agent = new Agent({ provider: new FakeProvider([]), model: fakeModel });
    const target = new SessionTree({
      type: "session",
      version: SESSION_VERSION,
      id: "forked-target",
      createdAt: new Date(0).toISOString(),
      profile: "default",
      environment: {},
    });
    const root = target.appendMessage(userMessage("shared root"));
    target.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "abandoned answer" }],
      model: "fake/fake-1",
      usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
      stopReason: "end",
      timestamp: 1,
    });
    // Fork back to the root and grow a second, active branch. The first
    // branch is now abandoned but its usage still represents real spend.
    target.fork(root.id);
    target.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "active answer" }],
      model: "fake/fake-1",
      usage: { inputTokens: 200, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
      stopReason: "end",
      timestamp: 2,
    });

    agent.resume(target);

    expect(agent.usage.inputTokens).toBe(300);
    expect(agent.usage.outputTokens).toBe(30);
  });

  test("resume publishes the restored context to idle subscribers", async () => {
    const provider = new FakeProvider([{ content: [{ type: "text", text: "answer" }] }]);
    const agent = new Agent({ provider, model: fakeModel });
    const usage: { contextTokens: number; contextPercent: number }[] = [];
    agent.subscribe((event) => {
      if (event.type === "usage_updated") {
        usage.push({ contextTokens: event.contextTokens, contextPercent: event.contextPercent });
      }
    });

    const target = new SessionTree({
      type: "session",
      version: SESSION_VERSION,
      id: "resumed-session",
      createdAt: new Date(0).toISOString(),
      profile: "default",
      environment: {},
    });
    target.appendMessage(userMessage("a".repeat(4000)));
    agent.resume(target);
    await Promise.resolve();

    expect(usage.at(-1)?.contextTokens).toBeGreaterThan(0);
    expect(usage.at(-1)?.contextPercent).toBeGreaterThan(0);

    agent.newSession();
    await Bun.sleep(0);
    expect(usage.at(-1)).toEqual({ contextTokens: 0, contextPercent: 0 });
  });

  test("resume and a second run are rejected while a run is active", async () => {
    const provider = new FakeProvider([
      { content: [{ type: "text", text: "active answer" }], delayMs: 40 },
    ]);
    const agent = new Agent({ provider, model: fakeModel });
    const stream = agent.stream("active prompt");
    expect(agent.isRunning).toBe(true);

    const target = new SessionTree({
      type: "session",
      version: SESSION_VERSION,
      id: "must-stay-separate",
      createdAt: new Date(0).toISOString(),
      profile: "default",
      environment: {},
    });
    target.appendMessage(userMessage("target only"));
    expect(() => agent.resume(target)).toThrow("while a run is active");
    await expect(agent.run("overlap")).rejects.toThrow("active run");

    await stream.result();
    expect(agent.isRunning).toBe(false);
    expect(agent.sessionId).not.toBe("must-stay-separate");
    expect(JSON.stringify(target.messagesAt())).not.toContain("active answer");
  });

  test("resume rejects a headerless session without changing the active one", () => {
    const agent = new Agent({ provider: new FakeProvider([]), model: fakeModel });
    const sessionId = agent.sessionId;
    expect(() => agent.resume(new SessionTree())).toThrow("invalid or unsupported");
    expect(agent.sessionId).toBe(sessionId);
  });

  test("newSession starts an independent empty conversation", async () => {
    const provider = new FakeProvider([
      { content: [{ type: "text", text: "old answer" }] },
      { content: [{ type: "text", text: "new answer" }] },
    ]);
    const agent = new Agent({ provider, model: fakeModel });
    await agent.run("old prompt");
    const oldSessionId = agent.sessionId;
    expect(agent.usage.inputTokens).toBeGreaterThan(0);

    agent.setThinking("high");
    agent.newSession("fresh-session");

    expect(agent.sessionId).toBe("fresh-session");
    expect(agent.session.messagesAt()).toEqual([]);
    expect(agent.usage.inputTokens).toBe(0);
    expect(agent.contextPercent).toBe(0);
    expect(agent.thinking).toBe("high");
    expect(agent.checkpointHistory.canUndo).toBe(false);

    await agent.run("new prompt");
    const request = JSON.stringify(provider.requests[1]?.messages);
    expect(request).toContain("new prompt");
    expect(request).not.toContain("old prompt");
    expect(await agent.sessionStore.load(oldSessionId)).toBeDefined();
  });

  test("newSession is rejected while a run is active", async () => {
    const provider = new FakeProvider([
      { content: [{ type: "text", text: "answer" }], delayMs: 40 },
    ]);
    const agent = new Agent({ provider, model: fakeModel });
    const stream = agent.stream("active prompt");

    expect(() => agent.newSession()).toThrow("while a run is active");
    await stream.result();
  });

  test("per-run model and tool restrictions fail closed and restore defaults", async () => {
    const provider = new FakeProvider([
      { content: [{ type: "text", text: "restricted" }] },
      { content: [{ type: "text", text: "default" }] },
      { content: [{ type: "text", text: "no tools" }] },
    ]);
    const read = tool({
      name: "read",
      description: "read",
      inputSchema: z.object({}),
      execute: () => "read",
    });
    const write = tool({
      name: "write",
      description: "write",
      inputSchema: z.object({}),
      execute: () => "write",
    });
    const agent = new Agent({ provider, model: fakeModel, tools: [read, write] });
    const override = { ...fakeModel, id: "command-model" };

    const restricted = await agent.run("review", {
      model: override,
      allowedTools: ["read"],
    });
    const restrictedAnswer = restricted.messages.at(-1);
    expect(restrictedAnswer?.role === "assistant" && restrictedAnswer.model).toBe(
      "fake/command-model",
    );
    expect(provider.requests[0]?.tools?.map((definition) => definition.name)).toEqual(["read"]);
    expect(agent.modelRef).toBe("fake/fake-1");

    await agent.run("normal");
    expect(provider.requests[1]?.tools?.map((definition) => definition.name)).toEqual([
      "read",
      "write",
    ]);
    await agent.run("without tools", { allowedTools: [] });
    expect(provider.requests[2]?.tools).toBeUndefined();
    await expect(agent.run("bad", { allowedTools: ["missing"] })).rejects.toThrow(
      "Unknown allowed tool",
    );
    expect(provider.callCount).toBe(3);
  });

  test("run and input-hook context reaches the model before the prompt, which stays as typed", async () => {
    const provider = new FakeProvider([{ content: [{ type: "text", text: "ok" }] }]);
    const extensions = new ExtensionHost();
    await extensions.register({
      name: "mention",
      activate: (api) =>
        api.onInput(() => ({ context: [customMessage("system-reminder", "hook note")] })),
    });
    const agent = new Agent({ provider, model: fakeModel, extensions });
    const users: string[] = [];
    agent.subscribe((event) => {
      if (event.type === "message_end" && event.message.role === "user") {
        const block = event.message.content[0];
        if (block?.type === "text") users.push(block.text);
      }
    });

    await agent.run("/shout hi", { context: [customMessage("skill", "skill body")] });

    expect(users).toEqual(["/shout hi"]);
    const sent = JSON.stringify(provider.requests[0]?.messages);
    expect(sent.indexOf("skill body")).toBeLessThan(sent.indexOf("hook note"));
    expect(sent.indexOf("hook note")).toBeLessThan(sent.indexOf("/shout hi"));
    expect(agent.session.messagesAt().map((message) => message.role)).toEqual([
      "custom",
      "custom",
      "user",
      "assistant",
    ]);
  });
});

describe("a caller's session id never replaces a stored conversation", () => {
  const answer = (text: string) => new FakeProvider([{ content: [{ type: "text", text }] }]);

  test("an Agent started under a stored id refuses to save before calling the model", async () => {
    const store = new MemorySessionStore();
    const first = new Agent({ model: fakeModel, provider: answer("one"), session: store });
    await first.run("first question");
    const id = first.sessionId;

    const provider = answer("two");
    const second = new Agent({ model: fakeModel, provider, session: store, sessionId: id });
    await expect(second.run("second question")).rejects.toThrow(
      `Session ${id} already exists in this store`,
    );
    expect(provider.requests).toHaveLength(0);
    const kept = await store.load(id);
    expect(kept?.messagesAt().map((message) => message.content[0])).toEqual([
      { type: "text", text: "first question" },
      { type: "text", text: "one" },
    ]);

    second.resume(kept as NonNullable<typeof kept>);
    await second.run("second question");
    expect((await store.load(id))?.messagesAt()).toHaveLength(4);
  });

  test("a new id of the caller's choosing saves and keeps saving", async () => {
    const store = new MemorySessionStore();
    const agent = new Agent({
      model: fakeModel,
      provider: new FakeProvider([
        { content: [{ type: "text", text: "a" }] },
        { content: [{ type: "text", text: "b" }] },
      ]),
      session: store,
      sessionId: "chosen-id",
    });
    await agent.run("one");
    await agent.run("two");
    expect((await store.load("chosen-id"))?.messagesAt()).toHaveLength(4);
  });

  test("newSession under a stored id is refused the same way", async () => {
    const store = new MemorySessionStore();
    const first = new Agent({ model: fakeModel, provider: answer("one"), session: store });
    await first.run("kept");
    const other = new Agent({ model: fakeModel, provider: answer("two"), session: store });
    other.newSession(first.sessionId);
    await expect(other.run("lost?")).rejects.toThrow("already exists in this store");
    expect((await store.load(first.sessionId))?.messagesAt()).toHaveLength(2);
  });
});
