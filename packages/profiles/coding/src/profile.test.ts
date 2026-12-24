import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelInfo } from "@mu-agent/ai";
import { type AgentMessage, evaluate } from "@mu-agent/core";
import { codingEnvironment, discoverContextFiles, environmentMessage } from "./context.ts";
import { codingProfile } from "./index.ts";
import {
  CODING_PERMISSION_DEFAULTS,
  CODING_PERMISSION_MODES,
  codingSideAccess,
  layerPermissions,
  loadProjectConfig,
  rememberAllow,
} from "./permissions.ts";
import { codingPrompt, progressReminder } from "./prompts.ts";

async function scratch(): Promise<string> {
  return mkdtemp(join(tmpdir(), "mu-profile-"));
}

describe("codingProfile", () => {
  test("shares one environment calculation between metadata and context", async () => {
    const root = await scratch();
    await writeFile(join(root, "initial.txt"), "initial\n");
    const profile = await codingProfile({ root });
    const first = await profile.environment?.();
    await writeFile(join(root, "created-after-scan.txt"), "later\n");
    const second = await profile.environment?.();
    const context = await profile.contextMessages?.();

    expect(second).toBe(first);
    expect(first?.topLevelEntries).toContain("initial.txt");
    expect(first?.topLevelEntries).not.toContain("created-after-scan.txt");
    expect(
      context?.some(
        (message) =>
          message.role === "custom" &&
          message.content.some(
            (content) =>
              content.type === "text" && content.text.includes(first?.topLevelEntries ?? ""),
          ),
      ),
    ).toBe(true);
  });

  test("ships the documented toolset", async () => {
    const profile = await codingProfile({ root: await scratch() });
    const names = profile.toolset.map((t) => t.name).sort();
    expect(names).toEqual([
      "bash",
      "edit",
      "ls",
      "read",
      "task_detach",
      "task_kill",
      "task_list",
      "task_output",
      "task_write_stdin",
      "write",
    ]);
  });

  test("read-only tools are marked concurrency-safe, mutating ones are not", async () => {
    const profile = await codingProfile({ root: await scratch() });
    const byName = new Map(profile.toolset.map((t) => [t.name, t]));
    expect(byName.get("read")?.isConcurrencySafe?.({ path: "a.txt" })).toBe(true);
    expect(byName.get("ls")?.isConcurrencySafe?.({})).toBe(true);
    for (const unsafe of ["write", "edit"]) {
      expect(byName.get(unsafe)?.isConcurrencySafe).toBeUndefined();
    }
    expect(byName.get("bash")?.isConcurrencySafe?.({ command: "rg --files" })).toBe(true);
    expect(byName.get("bash")?.isConcurrencySafe?.({ command: "npm test" })).toBe(false);
  });

  test("carryover reports the files the session touched", async () => {
    const root = await scratch();
    await writeFile(join(root, "a.txt"), "hi");
    const profile = await codingProfile({ root });
    profile.fileState.markRead(join(root, "a.txt"));
    profile.fileState.markWritten(join(root, "b.txt"));

    const carryover = profile.carryoverExtractor?.([]) as {
      readFiles: string[];
      modifiedFiles: string[];
    };
    expect(carryover.readFiles).toContain(join(root, "a.txt"));
    expect(carryover.modifiedFiles).toContain(join(root, "b.txt"));
  });

  test("scope is a stable key derived from the session root", async () => {
    const root = await scratch();
    const profile = await codingProfile({ root });
    const scope = await profile.scope?.();
    expect(scope).not.toContain("/");
    expect(scope).toBe(await (await codingProfile({ root })).scope?.());
  });
});

describe("permission defaults", () => {
  test("read-only tools are allowed without asking", () => {
    for (const tool of ["read", "ls"]) {
      expect(evaluate(CODING_PERMISSION_DEFAULTS, tool, "anything")).toBe("allow");
    }
  });

  test("writes and execution ask", () => {
    for (const tool of ["write", "edit", "bash"]) {
      expect(evaluate(CODING_PERMISSION_DEFAULTS, tool, "anything")).toBe("ask");
    }
  });

  test("proven shell inspection is allowed without allowing ordinary bash", () => {
    expect(evaluate(CODING_PERMISSION_DEFAULTS, ["bash", "bash:inspect"], "rg --files")).toBe(
      "allow",
    );
    expect(evaluate(CODING_PERMISSION_DEFAULTS, "bash", "npm test")).toBe("ask");
  });

  test("task inspection is allowed while task mutation still asks", () => {
    expect(evaluate(CODING_PERMISSION_DEFAULTS, "task_output", '{"taskId":"t1"}')).toBe("allow");
    expect(evaluate(CODING_PERMISSION_DEFAULTS, "task_list", "{}")).toBe("allow");
    expect(evaluate(CODING_PERMISSION_DEFAULTS, "task_write_stdin", '{"taskId":"t1"}')).toBe("ask");
    expect(evaluate(CODING_PERMISSION_DEFAULTS, "task_kill", '{"taskId":"t1"}')).toBe("ask");
  });

  test("named permission modes layer over configured defaults", () => {
    const rules = (id: string) => [
      ...CODING_PERMISSION_DEFAULTS,
      ...(CODING_PERMISSION_MODES.find((mode) => mode.id === id)?.rules ?? []),
    ];

    expect(evaluate(rules("accept-edits"), "write", "{}")).toBe("allow");
    expect(evaluate(rules("accept-edits"), "bash", "{}")).toBe("ask");
    expect(evaluate(rules("plan-readonly"), "read", "{}")).toBe("allow");
    expect(evaluate(rules("plan-readonly"), "write", "{}")).toBe("deny");
    expect(evaluate(rules("plan-readonly"), "bash", "{}")).toBe("deny");
    expect(evaluate(rules("plan-readonly"), ["bash", "bash:inspect"], "git status --short")).toBe(
      "allow",
    );
    expect(evaluate(rules("yolo"), "bash", "{}")).toBe("allow");
  });

  test("side conversations read and inspect but never ask", () => {
    const access = codingSideAccess([
      { permission: "bash", pattern: "bun test*", action: "allow" },
      { permission: "read", pattern: ".env", action: "deny" },
    ]);
    const decide = (permission: string | string[], pattern: string) =>
      evaluate(access.permissions, permission, pattern);

    expect(access.tools).toEqual(["read", "ls", "bash", "task_output", "task_list"]);
    expect(decide("read", "src/a.ts")).toBe("allow");
    expect(decide("read", ".env")).toBe("deny");
    expect(decide(["bash", "bash:inspect"], "git status --short")).toBe("allow");
    expect(decide("bash", "bun test")).toBe("deny");
    expect(decide("write", "src/a.ts")).toBe("deny");
    expect(decide("task_kill", "{}")).toBe("deny");
    expect(decide("task", "{}")).toBe("deny");
    expect(decide("skill", "{}")).toBe("deny");
    expect(decide("mcp_call", "{}")).toBe("deny");
  });

  test("project config layers over the profile defaults", () => {
    const layered = layerPermissions(CODING_PERMISSION_DEFAULTS, [
      { permission: "bash", pattern: "npm test*", action: "allow" },
    ]);
    expect(evaluate(layered, "bash", "npm test")).toBe("allow");
    expect(evaluate(layered, "bash", "rm -rf /")).toBe("ask");
  });

  test("bash projects its command for permission matching", async () => {
    const profile = await codingProfile({ root: await scratch() });
    const bash = profile.toolset.find((candidate) => candidate.name === "bash");

    expect(bash?.permissionPattern?.({ command: "npm test", description: "Run tests" })).toBe(
      "npm test",
    );
  });

  test("bash derives inspection scope only for proven foreground inspection", async () => {
    const profile = await codingProfile({ root: await scratch() });
    const bash = profile.toolset.find((candidate) => candidate.name === "bash");

    expect(bash?.permissionScope?.({ command: "rg --files | head -20" })).toBe("bash:inspect");
    expect(bash?.permissionScope?.({ command: "rg --files > files.txt" })).toBe("bash");
    expect(bash?.permissionScope?.({ command: "rg --files", run_in_background: true })).toBe(
      "bash",
    );
  });

  test("read reaches every session's saved bash output in the project, write does not", async () => {
    const root = await scratch();
    const output = join(await scratch(), "sessions", "output");
    const profile = await codingProfile({
      root,
      home: root,
      checkpoints: false,
      outputFolder: () => ({ write: join(output, "first"), read: output }),
      spawn: async (_command, _cwd, _signal, _timeoutMs, onOutput) => {
        const lines = Array.from({ length: 2_000 }, (_, index) => `line ${index + 1}`).join("\n");
        onOutput?.(`${lines}\n`, "stdout");
        return { stdout: `${lines}\n`, stderr: "", exitCode: 0, timedOut: false };
      },
    });
    const tool = (name: string) => {
      const found = profile.toolset.find((candidate) => candidate.name === name);
      if (!found) throw new Error(name);
      return found;
    };
    const signal = new AbortController().signal;
    const result = await tool("bash").execute("t1", { command: "noisy" }, signal);
    const file = (result.details as { outputFile?: string }).outputFile ?? "";
    expect(file).toStartWith(join(output, "first"));

    const read = await tool("read").execute("t2", { path: file, offset: 1000, limit: 2 }, signal);
    expect(read.isError).toBeFalsy();
    expect(JSON.stringify(read.content)).toContain("line 1000");
    await expect(
      Promise.resolve(tool("write").execute("t3", { path: file, content: "x" }, signal)),
    ).rejects.toThrow("outside the folders");

    await profile.runtime?.shutdown?.();
    const resumed = await codingProfile({
      root,
      home: root,
      checkpoints: false,
      outputFolder: () => ({ write: join(output, "forked"), read: output }),
    });
    const reread = await resumed.toolset
      .find((candidate) => candidate.name === "read")
      ?.execute("t4", { path: file, offset: 2000, limit: 1 }, signal);
    expect(JSON.stringify(reread?.content)).toContain("line 2000");
  });

  test("read and ls reach the documentation folder, write and edit do not, and the prompt names it", async () => {
    const root = await scratch();
    const docs = await scratch();
    await writeFile(join(docs, "README.md"), "# Index\n");
    await writeFile(join(docs, "mcp.md"), "# MCP servers\n\nAdd servers under mcpServers.\n");
    const profile = await codingProfile({
      root,
      home: root,
      checkpoints: false,
      documentation: docs,
    });
    const tool = (name: string) => {
      const found = profile.toolset.find((candidate) => candidate.name === name);
      if (!found) throw new Error(name);
      return found;
    };
    const signal = new AbortController().signal;
    const page = join(docs, "mcp.md");

    const read = await tool("read").execute("t1", { path: page }, signal);
    expect(JSON.stringify(read.content)).toContain("mcpServers");
    const listed = await tool("ls").execute("t2", { path: docs }, signal);
    expect(JSON.stringify(listed.content)).toContain("mcp.md");
    await expect(
      Promise.resolve(tool("write").execute("t3", { path: page, content: "x" }, signal)),
    ).rejects.toThrow("outside the folders");
    await expect(
      Promise.resolve(
        tool("edit").execute(
          "t4",
          { path: page, edits: [{ oldString: "MCP", newString: "x" }] },
          signal,
        ),
      ),
    ).rejects.toThrow("outside the folders");

    const prompt = profile
      .promptFor("anthropic/claude-opus-5", claude)
      .map((section) => section.text)
      .join("\n");
    expect(prompt).toContain(`documentation is in ${docs}`);
    expect(prompt).toContain("The pages are mcp.md.");

    const plain = await codingProfile({ root, home: root, checkpoints: false });
    const plainPrompt = plain
      .promptFor("anthropic/claude-opus-5", claude)
      .map((section) => section.text)
      .join("\n");
    expect(plainPrompt).not.toContain("documentation is in");
    await profile.runtime?.shutdown?.();
    await plain.runtime?.shutdown?.();
  });

  test("project config is read from .mu/config.json", async () => {
    const root = await scratch();
    await mkdir(join(root, ".mu"), { recursive: true });
    await writeFile(
      join(root, ".mu", "config.json"),
      JSON.stringify({ permissions: [{ permission: "bash", pattern: "ls*", action: "allow" }] }),
    );
    const config = await loadProjectConfig(root);
    expect(config.permissions?.[0]?.pattern).toBe("ls*");

    const profile = await codingProfile({ root });
    expect(evaluate(profile.permissionDefaults, "bash", "ls -la")).toBe("allow");
    expect(evaluate(profile.permissionDefaults, "bash", "curl evil.com")).toBe("ask");
  });

  test("a malformed config is diagnosed and cannot be overwritten silently", async () => {
    const root = await scratch();
    await mkdir(join(root, ".mu"), { recursive: true });
    await writeFile(join(root, ".mu", "config.json"), "{ not json");
    await writeFile(join(root, ".mu", "config.local.json"), "{ not json");
    await expect(loadProjectConfig(root)).rejects.toThrow();
    const profile = await codingProfile({ root });
    expect(profile.diagnostics?.some((message) => message.includes("JSON Parse error"))).toBe(true);
    expect(profile.diagnostics?.some((message) => message.includes("config.local.json"))).toBe(
      true,
    );
    await expect(rememberAllow(root, "bash", "ls*")).rejects.toThrow();
  });

  test("invalid nested permission rules fail closed with a path diagnostic", async () => {
    const root = await scratch();
    await mkdir(join(root, ".mu"), { recursive: true });
    await writeFile(
      join(root, ".mu", "config.json"),
      JSON.stringify({ permissions: [{ permission: "bash", pattern: 42, action: "allow" }] }),
    );

    await expect(loadProjectConfig(root)).rejects.toThrow("permissions.0.pattern");
    const profile = await codingProfile({ root });
    expect(profile.diagnostics?.some((message) => message.includes("permissions.0.pattern"))).toBe(
      true,
    );
    expect(evaluate(profile.permissionDefaults, "bash", "anything")).toBe("ask");
  });

  test("always-allow persists to the ignored local config", async () => {
    const root = await scratch();
    const local = join(root, ".mu", "config.local.json");
    await rememberAllow(root, "bash", "npm test *");

    expect(JSON.parse(await readFile(local, "utf8")).permissions).toEqual([
      { permission: "bash", pattern: "npm test *", action: "allow" },
    ]);
    expect(await readFile(join(root, ".mu", ".gitignore"), "utf8")).toBe("config.local.json\n");
    expect((await loadProjectConfig(root)).permissions).toBeUndefined();

    // Recording the same rule twice must not duplicate it.
    await rememberAllow(root, "bash", "npm test *");
    expect(JSON.parse(await readFile(local, "utf8")).permissions.length).toBe(1);

    // And it takes effect on the next session.
    const profile = await codingProfile({ root });
    expect(evaluate(profile.permissionDefaults, "bash", "npm test -- --watch")).toBe("allow");
    expect(evaluate(profile.permissionDefaults, "bash", "npm test")).toBe("allow");
  });

  test("answers saved at the same time are all kept", async () => {
    const root = await scratch();
    const patterns = Array.from({ length: 12 }, (_, index) => `tool-${index} *`);
    await Promise.all(patterns.map((pattern) => rememberAllow(root, "bash", pattern)));
    const saved = JSON.parse(await readFile(join(root, ".mu", "config.local.json"), "utf8"));
    expect(saved.permissions.map((rule: { pattern: string }) => rule.pattern).sort()).toEqual(
      [...patterns].sort(),
    );
  });

  test("remembering preserves other keys of the local config", async () => {
    const root = await scratch();
    const local = join(root, ".mu", "config.local.json");
    await mkdir(join(root, ".mu"), { recursive: true });
    await writeFile(local, JSON.stringify({ note: "mine" }));
    await rememberAllow(root, "write", "*");
    const config = JSON.parse(await readFile(local, "utf8"));
    expect(config.note).toBe("mine");
    expect(config.permissions.length).toBe(1);
  });

  test("user, project and local rules layer in that order and can be forgotten", async () => {
    const root = await scratch();
    const home = await scratch();
    await mkdir(join(home, ".mu"), { recursive: true });
    await mkdir(join(root, ".mu"), { recursive: true });
    await writeFile(
      join(home, ".mu", "config.json"),
      JSON.stringify({
        model: "openai/gpt-5.1",
        permissions: [{ permission: "bash", pattern: "git *", action: "allow" }],
      }),
    );
    await writeFile(
      join(root, ".mu", "config.json"),
      JSON.stringify({
        permissions: [{ permission: "bash", pattern: "git push *", action: "ask" }],
      }),
    );
    await rememberAllow(root, "bash", "git push origin *");

    const profile = await codingProfile({ root, home });
    expect(evaluate(profile.permissionDefaults, "bash", "git status")).toBe("allow");
    expect(evaluate(profile.permissionDefaults, "bash", "git push upstream x")).toBe("ask");
    expect(evaluate(profile.permissionDefaults, "bash", "git push origin main")).toBe("allow");

    const saved = (await profile.savedPermissions?.()) ?? [];
    expect(saved.map((rule) => [rule.pattern, rule.source])).toEqual([
      ["git *", join(home, ".mu", "config.json")],
      ["git push *", join(root, ".mu", "config.json")],
      ["git push origin *", join(root, ".mu", "config.local.json")],
    ]);
    const user = saved[0];
    if (!user) throw new Error("missing user rule");
    await profile.forgetPermission?.(user);
    const userConfig = JSON.parse(await readFile(join(home, ".mu", "config.json"), "utf8"));
    expect(userConfig).toEqual({ model: "openai/gpt-5.1" });
  });

  test("configured denies hold in every mode, full access included", async () => {
    const root = await scratch();
    await mkdir(join(root, ".mu"), { recursive: true });
    await writeFile(
      join(root, ".mu", "config.json"),
      JSON.stringify({
        permissions: [{ permission: "bash", pattern: "git push *", action: "deny" }],
      }),
    );
    const profile = await codingProfile({ root, home: await scratch() });
    for (const mode of profile.permissionModes ?? []) {
      const rules = [...profile.permissionDefaults, ...mode.rules];
      expect(evaluate(rules, "bash", "git push origin main")).toBe("deny");
    }
    const yolo = profile.permissionModes?.find((mode) => mode.id === "yolo");
    expect(evaluate([...profile.permissionDefaults, ...(yolo?.rules ?? [])], "bash", "ls")).toBe(
      "allow",
    );
  });
});

describe("project context discovery", () => {
  test("walks up collecting context files, nearest last", async () => {
    const root = await scratch();
    const nested = join(root, "packages", "app");
    await mkdir(nested, { recursive: true });
    await writeFile(join(root, "AGENTS.md"), "root rules");
    await writeFile(join(nested, "AGENTS.md"), "package rules");

    const found = await discoverContextFiles(nested, root);
    expect(found.length).toBe(2);
    expect(found[0]).toBe(join(root, "AGENTS.md"));
    expect(found[1]).toBe(join(nested, "AGENTS.md"));
  });

  test("CLAUDE.md is discovered too", async () => {
    const root = await scratch();
    await writeFile(join(root, "CLAUDE.md"), "conventions");
    const found = await discoverContextFiles(root, root);
    expect(found.some((f) => f.endsWith("CLAUDE.md"))).toBe(true);
  });

  test("no context files is not an error", async () => {
    const root = await scratch();
    expect(await discoverContextFiles(root, root)).toEqual([]);
  });

  test("context enters as typed messages, never the system prompt", async () => {
    const root = await scratch();
    await writeFile(join(root, "AGENTS.md"), "always use tabs");
    const profile = await codingProfile({ root });

    const initial = (await profile.contextMessages?.()) ?? [];
    const messages = [
      ...initial,
      ...((await profile.refreshContext?.(initial, { sessionId: "test-session" })) ?? []),
    ];
    expect(messages.length).toBeGreaterThanOrEqual(2); // environment + AGENTS.md
    for (const message of messages) expect(message.role).toBe("custom");
    const joined = messages
      .map((m) => (m.role === "custom" && m.content[0]?.type === "text" ? m.content[0].text : ""))
      .join("\n");
    expect(joined).toContain("always use tabs");

    // The system prompt must not carry any of it.
    const prompt = profile
      .promptFor("anthropic/claude-opus-5", claude)
      .map((s) => s.text)
      .join("\n");
    expect(prompt).not.toContain("always use tabs");
  });
});

describe("environment", () => {
  test("reports the directory and platform", async () => {
    const root = await scratch();
    const env = await codingEnvironment(root);
    expect(env.directory).toBe(root);
    expect(env.platform).toBe(process.platform);
    expect(env.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  test("renders as a custom message", async () => {
    const message = environmentMessage({ directory: "/x", platform: "linux" });
    expect(message.role).toBe("custom");
    if (message.role === "custom") {
      expect(message.customType).toBe("environment");
      expect(message.content[0]?.type === "text" && message.content[0].text).toContain("/x");
    }
  });
});

function modelOf(ref: string, family?: string): ModelInfo {
  const slash = ref.indexOf("/");
  return {
    provider: ref.slice(0, slash),
    id: ref.slice(slash + 1),
    ...(family ? { family } : {}),
    contextWindow: 1,
    maxOutput: 1,
    modalities: ["text"],
    pricing: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
}
const claude = modelOf("anthropic/claude-opus-5", "claude-opus");
const promptOf = (model: ModelInfo) => codingPrompt(`${model.provider}/${model.id}`, model);
const baseText = () => promptOf(claude)[0]?.text ?? "";

describe("prompts", () => {
  test("the base prompt is model-independent and small", () => {
    const sections = promptOf(claude);
    expect(sections.length).toBe(1);
    expect(sections[0]?.text.split("\n").length).toBeLessThan(35);
  });

  test("the base prompt requires grounded file and line citations", () => {
    const base = baseText();
    expect(base).toContain("workspace-relative `path:line`");
    expect(base).toContain("1-based starting");
    expect(base).toContain("never invent a line number");
    expect(base).toContain("exact definition, assertion, or evidence line");
    expect(base).toContain("Provider citation markup is only for hosted web sources");
  });

  test("the base prompt names nothing from mu's own repository or history", () => {
    const base = baseText();
    for (const fragment of ["packages/", "modelFor", "journal replay", "SQLite", "compaction"])
      expect(base).not.toContain(fragment);
  });

  test("tool rules come with the tools, not the base prompt", async () => {
    const base = baseText();
    for (const rule of ["rg --files", "single edit call", "Use task only", "counsel", "Recall"])
      expect(base).not.toContain(rule);
    const profile = await codingProfile({ root: await scratch() });
    const guidelines = (name: string) =>
      (profile.toolset.find((tool) => tool.name === name)?.promptGuidelines ?? []).join("\n");
    expect(guidelines("bash")).toContain(
      "Use rg for content search and rg --files for file discovery",
    );
    expect(guidelines("bash")).toContain("Use rg --sort path, --no-messages, and repeated -e");
    expect(guidelines("bash")).toContain("never splice quote characters inside a shell regex");
    const bash = profile.toolset.find((tool) => tool.name === "bash")?.description;
    expect(bash).toContain("Prefer edit for targeted changes");
    expect(bash).toContain("use shell commands or Python scripts when more efficient");
    expect(bash).toContain("Inspect the resulting diff and verify scripted changes");
    expect(guidelines("edit")).toContain("single edit call carrying multiple edits");
    expect(guidelines("write")).toContain("Read a file before editing or overwriting it");
  });

  test("the GPT variant follows the catalog family wherever the model is served", () => {
    for (const model of [
      modelOf("openai/gpt-5.1", "gpt"),
      modelOf("openrouter/openai/gpt-6-sol", "gpt-sol"),
      modelOf("github-copilot/gpt-5.3-codex", "gpt-codex"),
      modelOf("github-copilot/o4-mini", "o-mini"),
      modelOf("openai-codex/gpt-9-new"),
    ]) {
      const sections = promptOf(model);
      expect(sections.length).toBe(2);
      expect(sections[1]?.text).toContain("explicit and literal");
    }
  });

  test("a long silent stretch earns one reminder, and speaking starts the count again", () => {
    const step = (calls: number, text = "") =>
      ({
        role: "assistant",
        content: [
          { type: "thinking", thinking: "hidden from the user" },
          ...(text ? [{ type: "text", text }] : []),
          ...Array.from({ length: calls }, (_, at) => ({ type: "toolCall", id: `${at}` })),
        ],
      }) as unknown as AgentMessage;
    const user = { role: "user", content: [], timestamp: 0 } as AgentMessage;

    expect(progressReminder([user, step(1, "Starting."), step(9)])).toEqual([]);
    const silent = [user, step(1, "Starting."), step(4), step(6)];
    const reminder = progressReminder(silent);
    expect(reminder).toHaveLength(1);
    expect(JSON.stringify(reminder)).toContain("10 tool calls");

    expect(progressReminder([...silent, ...reminder, step(3)])).toEqual([]);
    expect(progressReminder([...silent, ...reminder, step(10)])).toHaveLength(1);
    expect(progressReminder([...silent, step(1, "Found it."), step(5)])).toEqual([]);
    expect(progressReminder([step(12), user, step(2)])).toEqual([]);
  });

  test("the Gemini variant is for Gemini models only", () => {
    const gemini = promptOf(modelOf("openrouter/google/gemini-2.5-pro", "gemini-pro"));
    expect(gemini.length).toBe(2);
    expect(gemini[1]?.text).toContain("When using edit, reproduce the exact surrounding text");
    for (const model of [
      modelOf("google-vertex/claude-opus-5@default", "claude-opus"),
      modelOf("google/gemma-4-31b-it", "gemma"),
      modelOf("amazon-bedrock/google.gemma-4-31b", "gemma"),
      modelOf("openrouter/some-gpt-merge"),
    ])
      expect(promptOf(model).length).toBe(1);
  });

  test("all variants share the same first section, so the cached prefix is stable", () => {
    const base = baseText();
    expect(promptOf(modelOf("openai/gpt-5.1", "gpt"))[0]?.text).toBe(base);
    expect(promptOf(modelOf("google/gemini-2.5-pro", "gemini-pro"))[0]?.text).toBe(base);
  });
});
