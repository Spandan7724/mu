import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentMessage, ExtensionHost } from "@mu-agent/core";
import type { MarkdownCommandRun } from "./markdown-commands.ts";
import {
  describeSkillCatalog,
  discoverSkills,
  loadSkill,
  projectDirectories,
  refreshedSnapshot,
  SKILLS_CONTEXT_TYPE,
  type SkillStates,
  type SkillsCommandData,
  skillListing,
  skillRoots,
  skillsExtension,
} from "./skills.ts";

async function writeSkill(dir: string, frontmatter: string, body = "Do the thing.") {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "SKILL.md"), `---\n${frontmatter}\n---\n${body}\n`);
}

async function sandbox() {
  const root = await mkdtemp(join(tmpdir(), "mu-skills-"));
  const home = join(root, "home");
  const project = join(root, "work", "repo");
  await mkdir(join(project, ".git"), { recursive: true });
  await mkdir(home, { recursive: true });
  return { root, home, project };
}

describe("skill loading", () => {
  test("reads YAML frontmatter including folded descriptions and flags", async () => {
    const { root } = await sandbox();
    const dir = join(root, "pdf");
    await writeSkill(
      dir,
      "name: pdf\ndescription: >\n  Fill and merge PDF forms.\n  Use for any PDF work.\ndisable-model-invocation: true\nallowed-tools: Bash(git status:*), Read",
    );
    const skill = await loadSkill(dir);
    if (typeof skill === "string") throw new Error(skill);
    expect(skill.name).toBe("pdf");
    expect(skill.description).toBe("Fill and merge PDF forms. Use for any PDF work.");
    expect(skill.disableModelInvocation).toBe(true);
    expect(skill.allowedTools).toEqual(["Bash(git status:*)", "Read"]);
    expect(skill.body).toBe("Do the thing.");
  });

  test("falls back to the line parser for frontmatter that is not strict YAML", async () => {
    const { root } = await sandbox();
    const dir = join(root, "loose");
    await writeSkill(dir, "name: loose\ndescription: Use when: the user asks");
    const skill = await loadSkill(dir);
    expect(typeof skill === "string" ? skill : skill.description).toBe("Use when: the user asks");
  });

  test("a skill without a description is reported, not loaded", async () => {
    const { root } = await sandbox();
    const dir = join(root, "bare");
    await writeSkill(dir, "name: bare");
    expect(await loadSkill(dir)).toContain("missing description");
  });
});

describe("skill discovery", () => {
  test("finds skills installed for other agents, project before user", async () => {
    const { home, project } = await sandbox();
    await writeSkill(
      join(home, ".claude", "skills", "review"),
      "name: review\ndescription: user claude review",
    );
    await writeSkill(
      join(project, ".agents", "skills", "review"),
      "name: review\ndescription: project review",
    );
    await writeSkill(
      join(home, ".codex", "skills", "nested", "deploy"),
      "name: deploy\ndescription: deploy it",
    );
    await writeSkill(
      join(home, ".config", "opencode", "skills", "lint"),
      "name: lint\ndescription: lint it",
    );

    const catalog = await discoverSkills(
      skillRoots({ folder: ".mu", home, projectDirs: [project] }),
    );
    expect(catalog.skills.map((s) => [s.name, s.scope, s.source])).toEqual([
      ["review", "project", "agents"],
      ["deploy", "user", "codex"],
      ["lint", "user", "opencode"],
    ]);
    expect(catalog.shadowed.map((s) => s.description)).toEqual(["user claude review"]);
  });

  test("another application's folder replaces .mu and keeps the shared ones", () => {
    const roots = skillRoots({ home: "/h", projectDirs: ["/p"], folder: ".otherapp" });
    const dirs = roots.map((r) => r.directory);
    expect(dirs[0]).toBe(join("/p", ".otherapp", "skills"));
    expect(dirs).toContain(join("/h", ".otherapp", "skills"));
    expect(dirs).toContain(join("/h", ".agents", "skills"));
    expect(dirs.some((d) => d.includes(".mu"))).toBe(false);
  });

  test("listings name another application's folder, not .mu", async () => {
    const { home } = await sandbox();
    await writeSkill(join(home, ".otherapp", "skills", "deploy"), "name: deploy\ndescription: d");
    const catalog = await discoverSkills(skillRoots({ home, folder: ".otherapp" }));
    expect(catalog.skills[0]?.label).toBe(".otherapp");
    expect(describeSkillCatalog(catalog)).toContain("user .otherapp");
    expect(
      describeSkillCatalog({ skills: [], shadowed: [], warnings: [] }, {}, ".otherapp"),
    ).toContain(".otherapp/skills");
  });

  test("a skill linked into several agents' folders is listed once", async () => {
    const { root, home } = await sandbox();
    const real = join(root, "store", "shared");
    await writeSkill(real, "name: shared\ndescription: one skill");
    await mkdir(join(home, ".agents", "skills"), { recursive: true });
    await mkdir(join(home, ".claude", "skills"), { recursive: true });
    await symlink(real, join(home, ".agents", "skills", "shared"));
    await symlink(real, join(home, ".claude", "skills", "shared"));

    const catalog = await discoverSkills(skillRoots({ folder: ".mu", home }));
    expect(catalog.skills.map((s) => s.source)).toEqual(["agents"]);
    expect(catalog.shadowed).toEqual([]);
  });

  test("project directories stop at the repository root and never include home", async () => {
    const { home, project } = await sandbox();
    const deep = join(project, "packages", "app");
    await mkdir(deep, { recursive: true });
    expect(await projectDirectories(deep, { home })).toEqual([
      deep,
      join(project, "packages"),
      project,
    ]);
    expect(await projectDirectories(home, { home })).toEqual([]);
  });
});

describe("skills extension", () => {
  async function setup() {
    const { home, project } = await sandbox();
    await writeSkill(
      join(home, ".mu", "skills", "release"),
      "name: release\ndescription: Cut a release",
      "Bump, tag, push.",
    );
    await writeSkill(
      join(home, ".mu", "skills", "secret"),
      "name: secret\ndescription: Only by hand\ndisable-model-invocation: true",
    );
    await writeSkill(
      join(home, ".mu", "skills", "help"),
      "name: help\ndescription: Shadows nothing",
    );
    const host = new ExtensionHost();
    host.commands.register({
      name: "help",
      description: "core help",
      run: () => ({ handled: true }),
    });
    await host.register(
      skillsExtension({
        roots: skillRoots({ folder: ".mu", home, projectDirs: [project] }),
      }),
    );
    return { host, home };
  }

  test("the listing is a persisted snapshot that is only re-sent when it changes", async () => {
    const { host } = await setup();
    const first = await host.runContextProviders([], { sessionId: "s" });
    expect(first).toHaveLength(1);
    const listing = first[0] as AgentMessage & { customType: string; content: { text: string }[] };
    expect(listing.customType).toBe(SKILLS_CONTEXT_TYPE);
    expect(listing.content[0]?.text).toContain("- release: Cut a release");
    expect(listing.content[0]?.text).not.toContain("secret");
    expect(await host.runContextProviders(first, { sessionId: "s" })).toEqual([]);
  });

  test("the skill tool returns the body and base directory; hidden skills are refused", async () => {
    const { host, home } = await setup();
    const tool = host.tools.get("skill");
    const result = await tool?.execute("1", { name: "release" }, new AbortController().signal);
    const text = result?.content[0]?.type === "text" ? result.content[0].text : "";
    expect(text).toContain("Bump, tag, push.");
    expect(text).toContain(join(home, ".mu", "skills", "release"));
    const hidden = await tool?.execute("2", { name: "secret" }, new AbortController().signal);
    expect(hidden?.isError).toBe(true);
  });

  test("user-invocable skills become commands without replacing existing ones", async () => {
    const { host } = await setup();
    expect(host.commands.get("help")?.description).toBe("core help");
    const command = host.commands.get("secret");
    const result = await command?.run({
      args: "for v2",
      inject: () => {},
      print: () => {},
      getModel: () => "m",
      setModel: () => {},
    });
    const data = (result as { data?: MarkdownCommandRun }).data;
    expect(data?.kind).toBe("markdown-command");
    expect(data?.prompt).toBe("/secret for v2");
    const instructions = data?.context?.[0]?.content[0];
    expect(instructions?.type === "text" && instructions.text).toContain(
      'invoked the skill "secret"',
    );
  });

  test("$name mentions keep the text and attach the skill body once", async () => {
    const { host } = await setup();
    const directive = await host.runInputHooks("ship $release, then $release again");
    expect(directive?.text).toBeUndefined();
    expect(directive?.context).toHaveLength(1);
    const body = directive?.context?.[0];
    expect(body?.role === "custom" && body.customType).toBe("skill");
    const text = body?.content[0];
    expect(text?.type === "text" && text.text).toContain("with $release");
    expect(text?.type === "text" && text.text).toContain("Bump, tag, push.");
    const userOnly = (await host.runInputHooks("use $secret"))?.context?.[0]?.content[0];
    expect(userOnly?.type === "text" && userOnly.text).toContain('invoked the skill "secret"');
    expect(await host.runInputHooks("costs $5")).toBeUndefined();
  });
});

describe("skill states", () => {
  async function setupStates(states: SkillStates) {
    const { home } = await sandbox();
    await writeSkill(
      join(home, ".mu", "skills", "release"),
      "name: release\ndescription: Cut a release",
    );
    await writeSkill(
      join(home, ".mu", "skills", "secret"),
      "name: secret\ndescription: Only by hand\ndisable-model-invocation: true",
    );
    const host = new ExtensionHost();
    const current = { ...states };
    await host.register(
      skillsExtension({ roots: skillRoots({ folder: ".mu", home }), states: () => current }),
    );
    return { host, current };
  }
  const ctx = {
    args: "",
    inject: () => {},
    print: () => {},
    getModel: () => "m",
    setModel: () => {},
  };
  const listed = async (host: ExtensionHost) => {
    const [listing] = await host.runContextProviders([], { sessionId: "s" });
    const block = listing?.role === "custom" ? listing.content[0] : undefined;
    return block?.type === "text" ? block.text : "";
  };

  test("off hides a skill from the model, the menu, $name and its command", async () => {
    const { host } = await setupStates({ release: "off" });
    expect(await listed(host)).not.toContain("release");
    const tool = await host.tools
      .get("skill")
      ?.execute("1", { name: "release" }, new AbortController().signal);
    expect(tool?.isError).toBe(true);
    expect(await host.runInputHooks("use $release")).toBeUndefined();
    expect(host.commands.list().map((command) => command.name)).not.toContain("release");
    expect(host.commands.all().map((command) => command.name)).toContain("release");
    const run = await host.commands.get("release")?.run(ctx);
    expect(run && "message" in run ? run.message : "").toContain("is off");
  });

  test("manual keeps a skill out of the listing but /name and $name still run it", async () => {
    const { host } = await setupStates({ release: "manual" });
    expect(await listed(host)).not.toContain("release");
    expect(host.commands.list().map((command) => command.name)).toContain("release");
    const run = await host.commands.get("release")?.run(ctx);
    expect((run as { data?: MarkdownCommandRun }).data?.kind).toBe("markdown-command");
    expect((await host.runInputHooks("use $release"))?.context).toHaveLength(1);
  });

  test("on overrides a skill's own disable-model-invocation; changes apply without restart", async () => {
    const { host, current } = await setupStates({ secret: "on" });
    expect(await listed(host)).toContain("- secret: Only by hand");
    current.secret = "off";
    expect(host.commands.list().map((command) => command.name)).not.toContain("secret");
  });

  test("/skills returns each skill's state and its own default", async () => {
    const { host } = await setupStates({ release: "manual" });
    const result = await host.commands.get("skills")?.run(ctx);
    const data = (result as { data?: SkillsCommandData }).data;
    expect(
      data?.skills.map(({ name, state, defaultState }) => ({ name, state, defaultState })),
    ).toEqual([
      { name: "release", state: "manual", defaultState: "on" },
      { name: "secret", state: "manual", defaultState: "manual" },
    ]);
    expect(result && "message" in result ? result.message : "").toContain("manual");
  });
});

describe("snapshots", () => {
  test("an emptied listing is replaced rather than left stale", () => {
    const first = refreshedSnapshot([], "x", "a");
    expect(refreshedSnapshot(first, "x", "")[0]?.role).toBe("custom");
    expect(skillListing([])).toBe("");
  });
});
