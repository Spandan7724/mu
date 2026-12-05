import { describe, expect, test } from "bun:test";
import type { AssistantMessage } from "@mu-agent/ai";
import {
  customMessage,
  interruptionMessage,
  isCustomMessage,
  isInterruption,
  renderCustomMessage,
  toAiMessages,
  userMessage,
} from "./messages.ts";
import { evaluate, evaluateTargets, type PermissionRule, permissionOutcome } from "./permission.ts";

describe("messages", () => {
  test("custom messages render as tagged user content, never system prompt edits", () => {
    const message = customMessage("system-reminder", "be careful");
    const rendered = renderCustomMessage(message);
    expect(rendered.role).toBe("user");
    expect(rendered.content[0]?.type === "text" && rendered.content[0].text).toBe(
      "<system-reminder>\nbe careful\n</system-reminder>",
    );
  });

  test("toAiMessages converts custom entries and leaves the rest alone", () => {
    const user = userMessage("hello");
    const converted = toAiMessages([user, customMessage("task-notification", "build done")]);
    expect(converted[0]).toBe(user);
    expect(converted[1]?.role).toBe("user");
    expect(converted.every((m) => m.role !== ("custom" as never))).toBe(true);
  });

  test("every tool call sent to a provider has a result", () => {
    const assistant = (stopReason: "toolUse" | "aborted", ids: string[]) => ({
      role: "assistant" as const,
      content: [
        { type: "text" as const, text: "working" },
        ...ids.map((id) => ({ type: "toolCall" as const, id, name: "read", arguments: {} })),
      ],
      model: "fake/fake-1",
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      stopReason,
      timestamp: 2,
    });
    const result = (toolCallId: string) => ({
      role: "toolResult" as const,
      toolCallId,
      toolName: "read",
      content: [{ type: "text" as const, text: "ok" }],
      isError: false,
      timestamp: 3,
    });
    const shape = (messages: Parameters<typeof toAiMessages>[0]) =>
      toAiMessages(messages).map((m) =>
        m.role === "assistant"
          ? `assistant:${m.content.flatMap((b) => (b.type === "toolCall" ? [b.id] : [])).join(",")}`
          : m.role === "toolResult"
            ? `result:${m.toolCallId}:${m.isError}`
            : m.content.some((b) => b.type === "text" && b.text.startsWith("<interrupted>"))
              ? "interrupted"
              : m.role,
      );
    const user = userMessage("next");

    expect(shape([assistant("toolUse", ["c1", "c2"]), result("c1"), user])).toEqual([
      "assistant:c1,c2",
      "result:c1:false",
      "result:c2:true",
      "user",
    ]);
    expect(shape([assistant("aborted", ["c1", "c2"]), result("c1"), user])).toEqual([
      "assistant:c1",
      "result:c1:false",
      "interrupted",
      "user",
    ]);
    const complete = [assistant("toolUse", ["c1"]), result("c1"), user];
    expect(toAiMessages(complete)).toEqual(complete);
    expect(
      shape([
        { ...assistant("aborted", ["c1"]), content: assistant("aborted", ["c1"]).content.slice(1) },
        user,
      ]),
    ).toEqual(["interrupted", "user"]);
  });

  test("an interrupted run tells the model it was cut off, once", () => {
    const aborted = (content: AssistantMessage["content"]): AssistantMessage => ({
      role: "assistant",
      content,
      model: "fake/fake-1",
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      stopReason: "aborted",
      errorMessage: "Request aborted",
      timestamp: 2,
    });
    const user = userMessage("what happened");
    const marker = interruptionMessage({ by: "user", via: "esc" }, 3);
    const texts = (messages: Parameters<typeof toAiMessages>[0]) =>
      toAiMessages(messages).map((m) =>
        m.content.map((b) => (b.type === "text" ? b.text : b.type)).join("|"),
      );

    const recorded = texts([aborted([]), marker, user]);
    expect(recorded).toHaveLength(2);
    expect(recorded[0]).toStartWith("<interrupted>\nThe user interrupted this run");
    expect(recorded[1]).toBe("what happened");

    const legacy = texts([aborted([{ type: "text", text: "Here is" }]), user]);
    expect(legacy).toHaveLength(3);
    expect(legacy[0]).toBe("Here is");
    expect(legacy[1]).toStartWith("<interrupted>\nThis run was interrupted here");

    expect(texts([interruptionMessage({ by: "host" })])[0]).toStartWith(
      "<interrupted>\nThe program running this agent stopped",
    );
    expect(interruptionMessage(undefined).details).toBeUndefined();
    expect(isInterruption({ by: "user", via: "esc" })).toBe(true);
    expect(isInterruption({ by: "user", via: 1 })).toBe(false);
    expect(isInterruption(new DOMException("aborted", "AbortError"))).toBe(false);
  });

  test("failed assistant attempts stay out of the request", () => {
    const user = userMessage("hello");
    const failed = {
      role: "assistant" as const,
      content: [{ type: "toolCall" as const, id: "c1", name: "read", arguments: {} }],
      model: "fake/fake-1",
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      stopReason: "error" as const,
      errorMessage: "overloaded",
      timestamp: 2,
    };
    expect(toAiMessages([user, failed])).toEqual([user]);
  });

  test("images pass through custom message rendering unchanged", () => {
    const message = {
      role: "custom" as const,
      customType: "attachment",
      content: [{ type: "image" as const, mimeType: "image/png", data: "aWJvcg==" }],
      timestamp: 1,
    };
    expect(renderCustomMessage(message).content[0]).toEqual(message.content[0]);
  });

  test("isCustomMessage narrows correctly", () => {
    expect(isCustomMessage(customMessage("x", "y"))).toBe(true);
    expect(isCustomMessage(userMessage("y"))).toBe(false);
  });
});

describe("permission engine", () => {
  const rules: PermissionRule[] = [
    { permission: "*", pattern: "*", action: "allow" },
    { permission: "bash", pattern: "rm *", action: "deny" },
    { permission: "bash", pattern: "publish *", action: "ask" },
  ];

  test("last matching rule wins", () => {
    expect(evaluate(rules, "bash", "rm -rf /")).toBe("deny");
    expect(evaluate(rules, "bash", "publish to remote")).toBe("ask");
    expect(evaluate(rules, "bash", "ls")).toBe("allow");
  });

  test("defaults to ask when nothing matches", () => {
    expect(evaluate([], "bash", "ls")).toBe("ask");
    expect(evaluate([{ permission: "read", pattern: "*", action: "allow" }], "bash", "ls")).toBe(
      "ask",
    );
  });

  test("wildcards match permission categories", () => {
    const mcp: PermissionRule[] = [{ permission: "mcp_*", pattern: "*", action: "deny" }];
    expect(evaluate(mcp, "mcp_github", "anything")).toBe("deny");
    expect(evaluate(mcp, "bash", "anything")).toBe("ask");
  });

  test("derived scopes and concrete tool names are both rule targets", () => {
    const scoped: PermissionRule[] = [
      { permission: "*", pattern: "*", action: "ask" },
      { permission: "bash:inspect", pattern: "*", action: "allow" },
      { permission: "bash", pattern: "special status", action: "deny" },
    ];
    expect(evaluate(scoped, ["bash", "bash:inspect"], "rg --files")).toBe("allow");
    expect(evaluate(scoped, ["bash", "bash:inspect"], "special status")).toBe("deny");
  });

  test("patterns are anchored, not substring matches", () => {
    const anchored: PermissionRule[] = [{ permission: "bash", pattern: "ls", action: "allow" }];
    expect(evaluate(anchored, "bash", "ls")).toBe("allow");
    expect(evaluate(anchored, "bash", "ls -la")).toBe("ask");
  });

  test("regex metacharacters in patterns are literal", () => {
    const dotted: PermissionRule[] = [{ permission: "read", pattern: "a.txt", action: "allow" }];
    expect(evaluate(dotted, "read", "a.txt")).toBe("allow");
    expect(evaluate(dotted, "read", "axtxt")).toBe("ask");
  });

  test("wildcards span newlines in multi-line commands", () => {
    const multi: PermissionRule[] = [{ permission: "bash", pattern: "rm *", action: "deny" }];
    expect(evaluate(multi, "bash", "rm -rf x\ny")).toBe("deny");
  });

  test("a trailing ' *' also matches the bare prefix, but not a longer word", () => {
    const prefix: PermissionRule[] = [
      { permission: "bash", pattern: "publish draft *", action: "allow" },
    ];
    expect(evaluate(prefix, "bash", "publish draft")).toBe("allow");
    expect(evaluate(prefix, "bash", "publish draft --now")).toBe("allow");
    expect(evaluate(prefix, "bash", "publish draftx")).toBe("ask");
  });

  test("an exact target matches only an identical pattern or a lone *", () => {
    const prefix: PermissionRule[] = [{ permission: "bash", pattern: "echo *", action: "allow" }];
    expect(evaluate(prefix, "bash", "echo $(id)", { exact: true })).toBe("ask");
    expect(
      evaluate(
        [{ permission: "bash", pattern: "echo $(id)", action: "allow" }],
        "bash",
        "echo $(id)",
        { exact: true },
      ),
    ).toBe("allow");
    expect(
      evaluate([{ permission: "*", pattern: "*", action: "allow" }], "bash", "echo $(id)", {
        exact: true,
      }),
    ).toBe("allow");
  });

  test("targets: any deny denies, all allowed allows, the rest are asked about", () => {
    const targets: PermissionRule[] = [
      { permission: "*", pattern: "*", action: "ask" },
      { permission: "bash:inspect", pattern: "*", action: "allow" },
      { permission: "bash", pattern: "npm test *", action: "allow" },
      { permission: "bash", pattern: "rm *", action: "deny" },
    ];
    expect(
      evaluateTargets(targets, "bash", [
        { permission: "bash", pattern: "npm test" },
        { permission: "bash:inspect", pattern: "tail -5" },
      ]).action,
    ).toBe("allow");
    const asked = evaluateTargets(targets, "bash", [
      { permission: "bash", pattern: "npm test" },
      { permission: "bash", pattern: "curl x", remember: "curl *" },
    ]);
    expect(asked.action).toBe("ask");
    expect(asked.asked.map((target) => target.pattern)).toEqual(["curl x"]);
    expect(
      evaluateTargets(targets, "bash", [
        { permission: "bash", pattern: "curl x" },
        { permission: "bash", pattern: "rm -rf y" },
      ]),
    ).toEqual({ action: "deny", asked: [] });
  });

  test("a reply message is trimmed and kept only when present", () => {
    expect(permissionOutcome("allow")).toEqual({ outcome: "allow" });
    expect(permissionOutcome({ outcome: "deny", message: "  use pnpm  " })).toEqual({
      outcome: "deny",
      message: "use pnpm",
    });
    expect(permissionOutcome({ outcome: "deny", message: " " })).toEqual({ outcome: "deny" });
  });
});
