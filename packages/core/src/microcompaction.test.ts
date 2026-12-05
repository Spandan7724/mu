import { describe, expect, test } from "bun:test";
import { AiError } from "@mu-agent/ai";
import { estimateTokens } from "./compaction.ts";
import { type AgentMessage, userMessage } from "./messages.ts";
import { IMAGE_TOMBSTONE, microcompact, TOMBSTONE } from "./microcompaction.ts";
import { isContextTooLongError, isContextTooLongResult, withContextRecovery } from "./recovery.ts";

function toolResult(text: string, overrides: Partial<AgentMessage> = {}): AgentMessage {
  return {
    role: "toolResult",
    toolCallId: "c1",
    toolName: "read",
    content: [{ type: "text", text }],
    isError: false,
    timestamp: 1,
    ...overrides,
  } as AgentMessage;
}

function imageResult(): AgentMessage {
  return {
    role: "toolResult",
    toolCallId: "c1",
    toolName: "capture_image",
    content: [{ type: "image", mimeType: "image/png", data: "x".repeat(2000) }],
    isError: false,
    timestamp: 1,
  };
}

describe("microcompaction", () => {
  test("clears exact duplicates while retaining their newest text", () => {
    const messages: AgentMessage[] = [
      ...Array.from({ length: 10 }, () => toolResult("a lot of file content ".repeat(20))),
      userMessage("recent"),
    ];
    const result = microcompact(messages, { keepRecent: 2 });

    expect(result.evicted).toBeGreaterThan(0);
    expect(result.tokensFreed).toBeGreaterThan(0);
    const first = result.messages[0];
    expect(first?.role === "toolResult" && first.evicted).toBe(true);
    expect(
      first?.role === "toolResult" && first.content[0]?.type === "text" && first.content[0].text,
    ).toContain("identical text retained");
    expect(result.messages[9]).toBe(messages[9]);
  });

  test("images are evicted before text", () => {
    const messages: AgentMessage[] = [
      imageResult(),
      toolResult("short text"),
      userMessage("recent"),
    ];
    // A target that only needs the image gone.
    const result = microcompact(messages, { keepRecent: 1, targetTokens: 60 });

    const image = result.messages[0];
    expect(
      image?.role === "toolResult" && image.content[0]?.type === "text" && image.content[0].text,
    ).toBe(IMAGE_TOMBSTONE);
  });

  test("an image pinned with evictable:false is kept", () => {
    const pinned: AgentMessage = {
      role: "toolResult",
      toolCallId: "c1",
      toolName: "capture_image",
      content: [{ type: "image", mimeType: "image/png", data: "x".repeat(2000), evictable: false }],
      isError: false,
      timestamp: 1,
    };
    const result = microcompact([pinned, userMessage("recent")], { keepRecent: 1 });
    const kept = result.messages[0];
    expect(kept?.role === "toolResult" && kept.content[0]?.type).toBe("image");
  });

  test("recent messages are never touched", () => {
    const messages: AgentMessage[] = [
      toolResult("old content ".repeat(50)),
      toolResult("recent content ".repeat(50)),
    ];
    const result = microcompact(messages, { keepRecent: 1 });
    const recent = result.messages[1];
    expect(recent?.role === "toolResult" && recent.evicted).toBeUndefined();
  });

  test("user and assistant messages are never evicted", () => {
    const messages: AgentMessage[] = [
      userMessage("the original request ".repeat(30)),
      {
        role: "assistant",
        content: [{ type: "text", text: "reasoning ".repeat(30) }],
        model: "fake/fake-1",
        usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
        stopReason: "end",
        timestamp: 1,
      },
      userMessage("recent"),
    ];
    const result = microcompact(messages, { keepRecent: 0, targetTokens: 1 });
    expect(result.evicted).toBe(0);
    expect(result.messages).toEqual(messages);
  });

  test("error results are kept so failures are not retried blindly", () => {
    const messages: AgentMessage[] = [
      toolResult("command not found: fooo ".repeat(20), { isError: true }),
      userMessage("recent"),
    ];
    const result = microcompact(messages, { keepRecent: 0, targetTokens: 1 });
    const error = result.messages[0];
    expect(error?.role === "toolResult" && error.evicted).toBeUndefined();
  });

  test("stops once the target is reached", () => {
    const messages: AgentMessage[] = Array.from({ length: 20 }, () =>
      toolResult("content ".repeat(40)),
    );
    const target = Math.floor(estimateTokens(messages) / 2);
    const result = microcompact(messages, { keepRecent: 0, targetTokens: target });

    expect(estimateTokens(result.messages)).toBeLessThanOrEqual(target + 100);
    // It did not evict everything — it stopped when it had done enough.
    expect(result.evicted).toBeLessThan(messages.length);
  });

  test("an already-evicted message is not evicted twice", () => {
    const evicted = toolResult(TOMBSTONE, { evicted: true });
    const result = microcompact([evicted, userMessage("recent")], { keepRecent: 0 });
    expect(result.evicted).toBe(0);
  });
});

describe("tool-result retention", () => {
  function observation(key: string, text: string, image = false): AgentMessage {
    return toolResult(text, {
      content: [
        { type: "text", text },
        ...(image
          ? [{ type: "image" as const, mimeType: "image/jpeg", data: "x".repeat(200) }]
          : []),
      ],
      retention: { key, summary: `summary of ${text}` },
    } as Partial<AgentMessage>);
  }

  test("keeps only the newest result per key verbatim, even inside the recent window", () => {
    const messages: AgentMessage[] = [
      observation("state", "first", true),
      toolResult("unrelated"),
      observation("state", "second", true),
      observation("other", "independent"),
      observation("state", "third", true),
    ];
    const result = microcompact(messages, { keepRecent: 10, imagesOnly: true });

    expect(result.messages[0]).toMatchObject({
      content: [{ type: "text", text: "summary of first" }],
    });
    expect(result.messages[0]).not.toHaveProperty("retention");
    expect(result.messages[2]).toMatchObject({
      content: [{ type: "text", text: "summary of second" }],
    });
    expect(result.messages[1]).toBe(messages[1]);
    expect(result.messages[3]).toBe(messages[3]);
    expect(result.messages[4]).toBe(messages[4]);
    expect(result.evicted).toBe(2);
  });

  test("superseded results keep their error flag and details", () => {
    const failed = { ...observation("state", "failed"), isError: true, details: { ms: 3 } };
    const result = microcompact([failed as AgentMessage, observation("state", "next")]);

    expect(result.messages[0]).toMatchObject({ isError: true, details: { ms: 3 } });
    expect(result.messages[0]?.content).toEqual([{ type: "text", text: "summary of failed" }]);
  });

  const turn = (id: string): AgentMessage =>
    ({
      role: "assistant",
      content: [{ type: "toolCall", id, name: "tool", arguments: {} }],
      timestamp: 1,
    }) as unknown as AgentMessage;
  const text = (message: AgentMessage | undefined) =>
    message?.content[0]?.type === "text" ? message.content[0].text : undefined;

  test("below pressure, a superseded result is shortened only within the last two turns", () => {
    const messages: AgentMessage[] = [
      userMessage("task"),
      turn("1"),
      observation("read", "page one"),
      turn("2"),
      observation("state", "after click"),
      turn("3"),
      observation("state", "after type"),
      turn("4"),
      observation("read", "page two"),
    ];
    const result = microcompact(messages, { imagesOnly: true, supersedeWithinTurns: 2 });

    expect(result.messages[2]).toBe(messages[2]);
    expect(text(result.messages[4])).toBe("summary of after click");
    expect(result.messages[6]).toBe(messages[6]);
    expect(result.evicted).toBe(1);
    const pressured = microcompact(result.messages, { imagesOnly: false });
    expect(text(pressured.messages[2])).toBe("summary of page one");
  });

  test("a growing session never rewrites a message more than two turns back", () => {
    const keys = ["state", "read", "state", "state", "read", "state", "find", "state", "read"];
    let messages: AgentMessage[] = [userMessage("task")];
    let previous = messages;
    keys.forEach((key, index) => {
      messages = [...messages, turn(String(index)), observation(key, `${key} ${index}`)];
      messages = microcompact(messages, { imagesOnly: true, supersedeWithinTurns: 2 }).messages;
      const changed = previous.findIndex((message, at) => messages[at] !== message);
      const assistants = messages.flatMap((message, at) =>
        message.role === "assistant" ? [at] : [],
      );
      if (changed >= 0) expect(changed).toBeGreaterThan(assistants.at(-3) ?? -1);
      previous = messages;
    });
    expect(text(messages[4])).toBe("read 1");
    expect(text(messages[10])).toBe("read 4");
  });

  test("superseded context snapshots are still replaced at once", () => {
    const snapshot = (body: string): AgentMessage =>
      ({
        role: "custom",
        customType: "instructions",
        content: [{ type: "text", text: body }],
        display: false,
        timestamp: 1,
        retention: { key: "instructions" },
      }) as AgentMessage;
    const messages: AgentMessage[] = [
      snapshot("old rules"),
      turn("1"),
      toolResult("work"),
      turn("2"),
      toolResult("more work"),
      turn("3"),
      snapshot("new rules"),
    ];
    const result = microcompact(messages, { imagesOnly: true, supersedeWithinTurns: 2 });
    expect(text(result.messages[0])).toBe("[Context snapshot superseded: instructions]");
  });

  test("a second pass over already-superseded results changes nothing", () => {
    const first = microcompact([observation("state", "a"), observation("state", "b")]);
    const second = microcompact(first.messages);

    expect(second.evicted).toBe(0);
    second.messages.forEach((message, index) => {
      expect(message).toBe(first.messages[index] as AgentMessage);
    });
  });
});

describe("reactive recovery", () => {
  test("recognizes a typed context-too-long error", () => {
    expect(isContextTooLongError(new AiError("context_too_long", "prompt is too long"))).toBe(true);
    expect(isContextTooLongError(new AiError("rate_limit", "429"))).toBe(false);
  });

  test("recognizes it from a message when untyped", () => {
    expect(isContextTooLongError(new Error("prompt is too long: 300000 tokens"))).toBe(true);
    expect(isContextTooLongError(new Error("connection reset"))).toBe(false);
  });

  test("recognizes it from a failed assistant turn", () => {
    expect(
      isContextTooLongResult({
        stopReason: "error",
        errorMessage: "prompt is too long: 250000 tokens > 200000 maximum",
      }),
    ).toBe(true);
    expect(isContextTooLongResult({ stopReason: "error", errorMessage: "auth failed" })).toBe(
      false,
    );
    expect(isContextTooLongResult({ stopReason: "end" })).toBe(false);
  });

  test("compacts once and retries", async () => {
    let attempts = 0;
    let recovered = 0;
    const result = await withContextRecovery({
      run: async () => {
        attempts++;
        return attempts === 1 ? "too long" : "ok";
      },
      recover: async () => {
        recovered++;
      },
      isRecoverable: (value) => value === "too long",
    });

    expect(result.value).toBe("ok");
    expect(result.recovered).toBe(true);
    expect(attempts).toBe(2);
    expect(recovered).toBe(1);
  });

  test("retries exactly once — a persistent failure surfaces", async () => {
    let attempts = 0;
    const result = await withContextRecovery({
      run: async () => {
        attempts++;
        return "too long";
      },
      recover: async () => {},
      isRecoverable: (value) => value === "too long",
    });

    expect(attempts).toBe(2);
    expect(result.value).toBe("too long"); // the real failure is not hidden
  });

  test("a successful call does not compact", async () => {
    let recovered = 0;
    const result = await withContextRecovery({
      run: async () => "ok",
      recover: async () => {
        recovered++;
      },
      isRecoverable: () => false,
    });
    expect(recovered).toBe(0);
    expect(result.recovered).toBe(false);
  });
});
