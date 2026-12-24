import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { layoutTool } from "./custom-layout-tool.ts";
import { Views } from "./custom-views.ts";
import { Customizations } from "./customizations.ts";

test("a coding conversation applies a live project layout without approval and persists across restart", async () => {
  const root = await mkdtemp(join(tmpdir(), "mu-conversation-"));
  try {
    const home = join(root, "home");
    await mkdir(home);
    const cwd = join(root, "project");
    await mkdir(cwd);
    const child = Bun.spawn(
      [process.execPath, join(import.meta.dir, "../testing/layout-conversation.ts")],
      { cwd, env: { HOME: home, USERPROFILE: home, PATH: process.env.PATH }, stderr: "pipe" },
    );
    const message = await new Response(child.stderr).text();
    expect(await child.exited, message).toBe(0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("layout tool rejects unknown widgets, invalid moves and approval commands without writing", async () => {
  const root = await mkdtemp(join(tmpdir(), "mu-layout-"));
  try {
    const views = new Views(new Customizations(root, "coding", root, true));
    const tool = layoutTool(views);
    const run = (args: unknown) =>
      tool.execute(
        "layout",
        args as Parameters<typeof tool.execute>[1],
        new AbortController().signal,
      );
    expect(JSON.stringify(await run({ action: "list" }))).toContain("mu.status/context");
    await expect(run({ action: "hide", widget: "missing/item" })).rejects.toThrow(
      "existing widget",
    );
    await expect(run({ action: "move", widget: "mu.status/context" })).rejects.toThrow(
      "requires a slot",
    );
    expect((await run({ action: "approve" })).isError).toBe(true);
    expect(
      (await run({ action: "move", widget: "mu.status/context", slot: "composer" })).isError,
    ).toBe(true);
    expect((await views.layouts.store.read("mu.layout", "project")).revision).toBe(0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
