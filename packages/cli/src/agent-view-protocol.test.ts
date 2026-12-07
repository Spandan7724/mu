import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { builtinProviderConfigs } from "@mu-agent/agent";
import { parseWorkerOutput } from "./agent-supervisor.ts";
import {
  MANAGED_ENVIRONMENT_KEYS,
  MAX_AGENT_VIEW_COMMAND_DESCRIPTION_CHARS,
  parseAgentViewRequest,
  parseAgentViewResponse,
} from "./agent-view-protocol.ts";
import { snapshotCommandDescription } from "./agent-worker.ts";

describe("agent-view protocol", () => {
  test("requires a matching versioned hello", () => {
    expect(
      parseAgentViewRequest(
        JSON.stringify({ type: "hello", id: "1", version: 1, scope: "project", cwd: "/work" }),
      ),
    ).toMatchObject({ type: "hello", version: 1 });
    expect(() =>
      parseAgentViewRequest(
        JSON.stringify({ type: "hello", id: "1", version: 2, scope: "project", cwd: "/work" }),
      ),
    ).toThrow();
  });

  test("rejects unknown operations and unbounded dispatch environment", () => {
    expect(() =>
      parseAgentViewRequest(JSON.stringify({ type: "delete_everything", id: "1" })),
    ).toThrow();
    expect(() =>
      parseAgentViewRequest(
        JSON.stringify({
          type: "dispatch",
          id: "1",
          prompt: "work",
          cwd: "/work",
          profile: "coding",
          environment: Object.fromEntries(
            Array.from({ length: 65 }, (_, index) => [`KEY_${index}`, "value"]),
          ),
        }),
      ),
    ).toThrow("too many entries");
    expect(() =>
      parseAgentViewRequest(
        JSON.stringify({
          type: "dispatch",
          id: "1",
          prompt: "work",
          cwd: "/work",
          profile: "coding",
          environment: { HOME: "/do/not/forward" },
        }),
      ),
    ).toThrow("do not accept");
  });

  test("accepts a strict supervisor shutdown operation", () => {
    expect(parseAgentViewRequest(JSON.stringify({ type: "shutdown", id: "stop" }))).toEqual({
      type: "shutdown",
      id: "stop",
    });
    expect(() =>
      parseAgentViewRequest(JSON.stringify({ type: "shutdown", id: "stop", force: true })),
    ).toThrow();
  });

  test("allows every canonical built-in provider credential in the ephemeral handoff", () => {
    const providerKeys = [...builtinProviderConfigs.values()].flatMap((provider) => provider.env);
    expect(providerKeys.length).toBeGreaterThan(0);
    expect(providerKeys.every((key) => MANAGED_ENVIRONMENT_KEYS.includes(key))).toBe(true);
  });

  test("hands workers every variable the provider clients read", () => {
    const sources = join(import.meta.dir, "..", "..", "ai", "src");
    const read = new Set<string>();
    for (const file of readdirSync(sources, { recursive: true, encoding: "utf8" })) {
      if (!file.endsWith(".ts") || file.endsWith(".test.ts")) continue;
      const text = readFileSync(join(sources, file), "utf8");
      for (const match of text.matchAll(/env(?:\.([A-Z][A-Z0-9_]+)|\["([A-Z][A-Z0-9_]+)"\])/g)) {
        read.add((match[1] ?? match[2]) as string);
      }
    }
    expect(read.size).toBeGreaterThan(5);
    expect([...read].filter((key) => !MANAGED_ENVIRONMENT_KEYS.includes(key))).toEqual([]);
  });

  test("allows namespaced custom-profile environment without exposing process identity", () => {
    expect(
      parseAgentViewRequest(
        JSON.stringify({
          type: "dispatch",
          id: "profile-env",
          prompt: "work",
          cwd: "/work",
          profile: "custom",
          environment: { MU_PROFILE_FIXTURE_VALUE: "custom-value" },
        }),
      ),
    ).toMatchObject({ environment: { MU_PROFILE_FIXTURE_VALUE: "custom-value" } });
    expect(() =>
      parseAgentViewRequest(
        JSON.stringify({
          type: "dispatch",
          id: "bad-profile-env",
          prompt: "work",
          cwd: "/work",
          profile: "custom",
          environment: { MU_PROFILE_bad: "not-canonical" },
        }),
      ),
    ).toThrow("do not accept");
  });

  test("validates supervisor output before a client adopts it", () => {
    expect(parseAgentViewResponse(JSON.stringify({ type: "hello", version: 1, pid: 42 }))).toEqual({
      type: "hello",
      version: 1,
      pid: 42,
    });
    expect(() =>
      parseAgentViewResponse(JSON.stringify({ type: "record", record: { sessionId: "only" } })),
    ).toThrow();
    expect(() =>
      parseAgentViewResponse(
        JSON.stringify({
          type: "event",
          sessionId: "s1",
          event: { type: "task_started", taskId: 42, command: "bun test", background: true },
        }),
      ),
    ).toThrow();
  });

  test("accepts native web search activity from a managed worker", () => {
    const response = {
      type: "event",
      sessionId: "s1",
      event: {
        type: "web_search_end",
        search: {
          type: "webSearch",
          id: "ws_1",
          status: "completed",
          action: { type: "search", query: "mu agent" },
        },
      },
    } as const;

    expect(parseAgentViewResponse(JSON.stringify(response))).toEqual(response);
  });

  test("carries compaction progress facts and rejects unknown fields in them", () => {
    const progress = {
      sourceTokens: 182_804,
      sourceChars: 731_216,
      summarizedChars: 0,
      request: 1,
      requestChars: 731_216,
      outputChars: 1_445,
      expectedOutputChars: 6_800,
    };
    const response = {
      type: "event",
      sessionId: "s1",
      event: { type: "compaction_update", layer: 2, stage: "summarizing", progress },
    } as const;

    expect(parseAgentViewResponse(JSON.stringify(response))).toEqual(response);
    expect(() =>
      parseAgentViewResponse(
        JSON.stringify({
          ...response,
          event: { ...response.event, progress: { ...progress, percent: 40 } },
        }),
      ),
    ).toThrow();
  });
});

describe("worker snapshots", () => {
  const token = "10000000-0000-4000-8000-000000000000";
  const snapshotLine = (description: string) =>
    JSON.stringify({
      type: "snapshot",
      ownershipToken: token,
      snapshot: {
        sessionId: "s1",
        messages: [],
        model: "fake/fake-1",
        contextWindow: 10_000,
        thinking: "off",
        thinkingLevels: ["off"],
        usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
        contextPercent: 0,
        isRunning: false,
        commands: [{ label: "docx", description, kind: "skill" }],
      },
    });

  test("a skill description at the skill limit is shortened to one the supervisor accepts", () => {
    const long = "word ".repeat(205).slice(0, 1024);
    expect(() => parseWorkerOutput(snapshotLine(long), token)).toThrow();

    const sent = snapshotCommandDescription(long);
    expect(sent.length).toBeLessThanOrEqual(MAX_AGENT_VIEW_COMMAND_DESCRIPTION_CHARS);
    expect(sent.endsWith("…")).toBe(true);
    expect(() => parseWorkerOutput(snapshotLine(sent), token)).not.toThrow();
    expect(snapshotCommandDescription("short")).toBe("short");
  });

  test("snapshot models carry their reasoning levels for the /model submenu", () => {
    const line = (model: Record<string, unknown>) => {
      const parsed = JSON.parse(snapshotLine("short"));
      parsed.snapshot.models = [model];
      return JSON.stringify(parsed);
    };
    const model = {
      label: "fake/deep",
      description: "Deep · API key",
      thinkingLevels: ["low", "medium", "high"],
      defaultThinking: "medium",
    };
    expect(() => parseWorkerOutput(line(model), token)).not.toThrow();
    expect(() => parseWorkerOutput(line({ ...model, thinkingLevels: [""] }), token)).toThrow();
    expect(() => parseWorkerOutput(line({ ...model, extra: true }), token)).toThrow();
  });
});
