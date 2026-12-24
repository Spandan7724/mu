import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { App, RendererRegistry } from "@mu/tui-app";
import { ExtensionHost } from "@mu-agent/agent";
import { Author } from "./custom-author.ts";
import { Roles } from "./custom-roles.ts";
import { Views } from "./custom-views.ts";
import { Customizations } from "./customizations.ts";

test("preview, review, move, reviewer panel, reopen, undo only the last source", async () => {
  const h = await mkdtemp(join(tmpdir(), "mu-author-"));
  try {
    const cwd = join(h, "project");
    await mkdir(cwd);
    const c = new Customizations(cwd, "coding", h, true);
    const author = new Author(c);
    const apply = async (command: string, id: string) => {
      const draft = await author.run(command);
      expect((await c.discover()).sources.some((e) => e.id === id)).toBe(false);
      await author.run(`apply ${draft.split(" ").at(-1)}`);
      expect((await c.discover()).sources.find((e) => e.id === id)?.status).toBe("pending");
      await c.manage(`approve ${id} ${(await c.manage(`review ${id}`)).split(" ").at(-1)}`);
    };
    await apply("meter home", "meter");
    const views = new Views(c);
    await views.command("move meter/usage footer.right");
    await apply("reviewer project parser.ts", "team.reviewer");
    await apply("findings home", "findings");
    const data = {
      fullscreen: true,
      columns: 100,
      rows: 30,
      tokens: 20,
      limit: 100,
      model: "test",
    };
    for (let i = 0; i < 2; i++) {
      const host = new ExtensionHost();
      const v = new Views(await c.discover());
      await v.layouts.load();
      expect(new Roles(c).entries.has("team.reviewer")).toBe(true);
      await c.activate(host, v.wrap);
      v.switchSession("original");
      v.result({
        type: "subagent-background-result",
        result: { type: "subagent", definition: { findings: ["parser.ts:1", "parser.ts:5"] } },
      });
      expect(v.render(data)["footer.right"]).toEqual(["Context 20%"]);
      if (!i) {
        expect(v.render(data)["sidebar.right"]?.join()).toContain("parser.ts:1");
        await v.command("open findings/review");
        v.input("down");
        expect(v.render({ ...data, columns: 44 })["editor.above"]?.join()).toContain("parser.ts:5");
        const app = new App({
          width: 100,
          height: 30,
          widgets: v,
          depth: "none",
          model: "test",
          cwd,
          registry: new RendererRegistry(),
          callbacks: { onSubmit() {}, onAbort() {}, onExit() {} },
        });
        app.editor.setText("draft");
        app.clickWidget("sidebar.right", 1);
        app.handleEvent({
          type: "permission_asked",
          request: {
            id: "p1",
            toolCallId: "c1",
            toolName: "read",
            permission: "read",
            pattern: "parser.ts",
            description: "read approved input",
          },
        });
        expect(app.widgetRows(true)).toBeUndefined();
        expect(app.renderBottom().join(" ")).toContain("allow once");
        app.handleEvent({ type: "permission_resolved", requestId: "p1", outcome: "allow" });
        app.setSize(44, 14);
        app.handleInput({
          type: "key",
          key: { name: "escape", ctrl: false, alt: false, shift: false },
        });
        expect(app.editor.text).toBe("draft");
        expect(v.input("down")).toBe(false);
        await new Author(c).run("undo");
      } else expect(v.render(data)["sidebar.right"]).toBeUndefined();
      await host.shutdown();
    }
    const path = join(h, ".mu/extensions/findings.ts");
    const proposal = await author.run("findings home");
    await author.run(`apply ${proposal.split(" ").at(-1)}`);
    await Bun.write(path, "edited");
    await expect(author.run("undo")).rejects.toThrow("changed");
    expect(await Bun.file(path).text()).toBe("edited");
  } finally {
    await rm(h, { recursive: true, force: true });
  }
});
