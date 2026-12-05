import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeProvider, fakeModel } from "@mu-agent/core/testing";
import { z } from "zod";
import {
  Agent,
  createAgent,
  ExtensionHost,
  FileSessionStore,
  type Profile,
} from "./public/index.ts";

describe("public SDK factory", () => {
  test("creates a domain-neutral Agent when no profile is selected", async () => {
    const provider = new FakeProvider([{ content: [{ type: "text", text: "hello" }] }]);
    const agent = await createAgent({ provider, model: fakeModel });

    expect(agent).toBeInstanceOf(Agent);
    expect(agent.tools.map((candidate) => candidate.name)).toEqual([
      "task",
      "subagent_status",
      "subagent_send",
      "subagent_stop",
    ]);
    expect((await agent.run("hi")).text).toBe("hello");
    expect(provider.requests[0]?.systemPrompt?.[0]?.text).toStartWith("You are mu,");
  });

  test("/subagents keeps mu's heading", async () => {
    const extensions = new ExtensionHost();
    await createAgent({ provider: new FakeProvider([]), model: fakeModel, extensions });
    const result = await extensions.commands.execute("/subagents", {
      inject: () => {},
      print: () => {},
      getModel: () => "",
      setModel: () => {},
    });
    expect(result.message?.split("\n")[0]).toBe("Subagents — ask mu in plain language:");
  });

  test("loads the built-in coding profile explicitly", async () => {
    const root = await mkdtemp(join(tmpdir(), "mu-public-sdk-"));
    await writeFile(join(root, "note.txt"), "from the coding profile");
    const provider = new FakeProvider([
      {
        content: [
          {
            type: "toolCall",
            id: "read-1",
            name: "read",
            arguments: { path: "note.txt" },
          },
        ],
      },
      { content: [{ type: "text", text: "read it" }] },
    ]);
    const agent = await createAgent({
      profile: "coding",
      profileOptions: {
        root,
        home: root,
        instructions: { enabled: false },
      },
      provider,
      model: fakeModel,
    });

    expect(agent.tools.map((candidate) => candidate.name)).toEqual(
      expect.arrayContaining(["read", "bash", "task", "counsel", "recall"]),
    );
    const result = await agent.run("Read note.txt");
    const toolResult = result.messages.find((message) => message.role === "toolResult");
    expect(
      toolResult?.role === "toolResult" &&
        toolResult.content[0]?.type === "text" &&
        toolResult.content[0].text,
    ).toContain("from the coding profile");
    await agent.shutdown();
  });

  test("loads the built-in browser profile explicitly", async () => {
    const provider = new FakeProvider([{ content: [{ type: "text", text: "ok" }] }]);
    const agent = await createAgent({
      profile: "browser",
      profileOptions: { browserProfile: "sdk-test" },
      provider,
      model: fakeModel,
    });

    expect(agent.session.header?.profile).toBe("browser");
    expect((await agent.run("hi")).text).toBe("ok");
    await agent.shutdown();
  });

  test("does not replace a caller's tool with a managed subagent tool", async () => {
    const customTask = {
      name: "task",
      description: "custom task",
      inputSchema: z.toJSONSchema(z.object({})),
      execute: async () => ({ content: [{ type: "text" as const, text: "custom" }] }),
    };
    const agent = await createAgent({
      provider: new FakeProvider([]),
      model: fakeModel,
      tools: [customTask],
    });

    expect(agent.tools.find((candidate) => candidate.name === "task")).toBe(customTask);
    expect(agent.tools.map((candidate) => candidate.name)).toEqual(["task"]);
  });

  test("keeps counsel and recall exclusive to the coding profile", async () => {
    const profile: Profile = {
      name: "research",
      toolset: [],
      promptFor: () => [{ text: "Research carefully." }],
      permissionDefaults: [],
      subagents: { inspectionTools: [] },
    };
    const agent = await createAgent({
      profile,
      provider: new FakeProvider([]),
      model: fakeModel,
    });

    expect(agent.tools.map((candidate) => candidate.name)).toEqual([
      "task",
      "subagent_status",
      "subagent_send",
      "subagent_stop",
    ]);
  });
});

describe("saved bash output through the SDK", () => {
  const noisy = async (
    _command: string,
    _cwd: string,
    _signal: AbortSignal,
    _timeoutMs: number,
    onOutput?: (text: string, stream: "stdout" | "stderr") => void,
  ) => {
    const text = `${Array.from({ length: 2_000 }, (_, index) => `line ${index + 1}`).join("\n")}\n`;
    onOutput?.(text, "stdout");
    return { stdout: text, stderr: "", exitCode: 0, timedOut: false };
  };

  async function savedFile(
    options: Parameters<typeof createAgent>[0],
  ): Promise<string | undefined> {
    const agent = await createAgent(options);
    const bash = agent.tools.find((candidate) => candidate.name === "bash");
    const result = await bash?.execute("b1", { command: "noisy" }, new AbortController().signal);
    return (result?.details as { outputFile?: string } | undefined)?.outputFile;
  }

  async function coding(extra: Record<string, unknown> = {}) {
    const root = await mkdtemp(join(tmpdir(), "mu-public-sdk-"));
    return {
      root,
      profile: "coding" as const,
      model: fakeModel,
      provider: new FakeProvider([]),
      profileOptions: { root, home: root, checkpoints: false, spawn: noisy, ...extra },
    };
  }

  test("a file session store keeps it in the session's folder", async () => {
    const { root: _root, ...options } = await coding();
    const sessions = await mkdtemp(join(tmpdir(), "mu-public-sdk-sessions-"));
    const file = await savedFile({ ...options, session: new FileSessionStore({ root: sessions }) });
    expect(file).toStartWith(join(sessions, "output"));
  });

  test("in-memory sessions keep it only where the caller says", async () => {
    const { root: _root, ...options } = await coding();
    expect(await savedFile(options)).toBeUndefined();

    const folder = await mkdtemp(join(tmpdir(), "mu-public-sdk-out-"));
    const { root: _other, ...chosen } = await coding({ outputFolder: folder });
    const file = await savedFile(chosen);
    expect(file).toStartWith(folder);
    expect((await readFile(file ?? "", "utf8")).split("\n")).toHaveLength(2_001);
  });
});
