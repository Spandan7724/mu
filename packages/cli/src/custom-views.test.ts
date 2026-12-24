import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringWidth, widgetRows } from "@mu/tui-app";
import { ExtensionHost } from "@mu-agent/agent";
import { Views } from "./custom-views.ts";
import { Customizations } from "./customizations.ts";

const data = { columns: 100, rows: 30, model: "test", tokens: 38, limit: 100, fullscreen: true };
test("reviewed meter survives layout changes, two new hosts and undo", async () => {
  const h = await mkdtemp(join(tmpdir(), "mu-view-"));
  try {
    await Bun.write(
      join(h, ".mu/extensions/meter.js"),
      Bun.file(join(import.meta.dir, "../testing/customization-v1/meter.js")),
    );
    await Bun.write(
      join(h, ".mu/layouts/base.json"),
      JSON.stringify({ version: 1, items: { "meter/usage": { slot: "composer.above" } } }),
    );
    const catalog = new Customizations(h, "coding", h, true);
    for (const id of ["meter", "base"])
      await catalog.manage(
        `approve ${id} ${(await catalog.manage(`review ${id}`)).split(" ").at(-1)}`,
      );
    for (let i = 0; i < 3; i++) {
      const host = new ExtensionHost();
      await catalog.discover();
      const views = new Views(catalog);
      await views.layouts.load();
      expect(catalog.warnings.join()).toContain("deprecated");
      await catalog.activate(host, views.wrap);
      views.switchSession("first");
      if (!i) {
        expect(views.render({ ...data, limit: 0 })["editor.above"]).toEqual([
          "Context unavailable",
        ]);
        expect(views.render(data)["editor.above"]?.[0]).toContain("38%");
        await views.command("move meter/usage footer.right");
        await views.command("collapse meter/usage");
      }
      expect(views.render({ ...data, fullscreen: i !== 1 })["footer.right"]).toEqual(["ctx 38%"]);
      expect(views.render({ ...data, rows: 4 })).toEqual({});
      if (i === 2) {
        await views.command("hide meter/usage");
        expect(views.render(data)).toEqual({});
        await views.command("undo");
        expect(views.render(data)["footer.right"]).toEqual(["ctx 38%"]);
      }
      await host.shutdown();
      expect(views.render(data)).toEqual({});
      if (i === 1) {
        const path = join(h, ".mu/extensions/meter.js");
        const original = await Bun.file(path).text();
        await rm(path);
        const absent = new Views(await catalog.discover());
        await absent.layouts.load();
        const empty = new ExtensionHost();
        await catalog.activate(empty, absent.wrap);
        expect(absent.render(data)).toEqual({});
        await empty.shutdown();
        await Bun.write(path, original);
      }
    }
  } finally {
    await rm(h, { recursive: true, force: true });
  }
});
test("reload reports a settled write failure before allowing retry", async () => {
  const h = await mkdtemp(join(tmpdir(), "mu-save-"));
  const host = new ExtensionHost();
  try {
    await Bun.write(
      join(h, ".mu/extensions/demo.js"),
      `export default {name:'demo',async activate(api){await api.state.save('project',1,'stale').catch(()=>{})}}`,
    );
    const catalog = new Customizations(h, "coding", h, true);
    await catalog.manage(`approve demo ${(await catalog.manage("review demo")).split(" ").at(-1)}`);
    const views = new Views(await catalog.discover());
    await catalog.activate(host, views.wrap);
    await expect(views.flush()).rejects.toThrow("demo: state save failed");
    await views.flush();
  } finally {
    await host.shutdown();
    await rm(h, { recursive: true, force: true });
  }
});

test("widget cells are bounded and cannot emit control sequences", () => {
  const rows = widgetRows({ type: "box", children: ["\x1b[31m中文中文", "ok"] }, 10, 1);
  expect(rows).toHaveLength(1);
  expect(rows[0]).not.toContain("\x1b");
  expect(stringWidth(rows[0] ?? "")).toBeLessThanOrEqual(10);
  expect(() => widgetRows({ type: "row", children: Array(300).fill("x") }, 10, 1)).toThrow();
});

test("managed presentation only imports approved UI-only artifacts", async () => {
  const { rendererRegistryForManagedProfile } = await import("./agents-app.ts");
  const h = await mkdtemp(join(tmpdir(), "mu-attach-"));
  try {
    const catalog = new Customizations(h, "coding", h, true);
    const path = join(h, ".mu/extensions/meter.js");
    const marker = join(h, "worker");
    await Bun.write(path, Bun.file(join(import.meta.dir, "../testing/customization-v1/meter.js")));
    await Bun.write(
      `${path}.mu.json`,
      JSON.stringify({ id: "meter", apiVersion: 1, uiOnly: true }),
    );
    await Bun.write(
      join(h, ".mu/extensions/mixed.ts"),
      `await Bun.write(${JSON.stringify(marker)},'worker');export default {name:'mixed',activate(){}}`,
    );
    for (const id of ["meter", "mixed"])
      await catalog.manage(
        `approve ${id} ${(await catalog.manage(`review ${id}`)).split(" ").at(-1)}`,
      );
    const result = await rendererRegistryForManagedProfile(
      { workingCwd: h, profile: "coding" },
      undefined,
      await catalog.discover(),
    );
    expect(result.views?.render(data)["editor.above"]?.[0]).toContain("38%");
    expect(await Bun.file(marker).exists()).toBe(false);
    await result.dispose();
    expect(result.views?.render(data)).toEqual({});
  } finally {
    await rm(h, { recursive: true, force: true });
  }
});

test("moving a status item, theme fallback and a throwing replacement preserve host controls", async () => {
  const h = await mkdtemp(join(tmpdir(), "mu-widgets-"));
  try {
    const catalog = new Customizations(h, "coding", h, true);
    await Bun.write(
      join(h, ".mu/extensions/status.ts"),
      `export default {name:'status',activate(api){api.ui.registerWidget({id:'broken',slot:'footer.right',create(){return {render(){throw Error('broken')}}}});api.ui.registerWidget({id:'colors',slot:'header',create(){return {render(s){return s.colors.accent+' '+s.colors.muted}}}})}}`,
    );
    await Bun.write(
      join(h, ".mu/themes/night.json"),
      JSON.stringify({ version: 1, tokens: { accent: "#112233" } }),
    );
    for (const id of ["status", "night"])
      await catalog.manage(
        `approve ${id} ${(await catalog.manage(`review ${id}`)).split(" ").at(-1)}`,
      );
    const v = new Views(await catalog.discover());
    await v.layouts.load();
    const host = new ExtensionHost();
    await catalog.activate(host, v.wrap);
    await v.command("theme night");
    await v.command("replace status/broken");
    const frame = v.render(data);
    expect(frame.hideContext).toBeUndefined();
    expect(frame.header).toEqual(["#112233 #888888"]);
    expect(catalog.warnings.join()).toContain("status/broken");
    await v.command("move mu.status/context editor.above");
    const moved = v.render(data);
    expect(moved.hideContext).toBe(true);
    expect(moved["editor.above"]?.[0]).toContain("38%");
    await v.command("reset");
    expect(v.render(data).hideContext).toBeUndefined();
    await host.shutdown();
  } finally {
    await rm(h, { recursive: true, force: true });
  }
});

test("only opted-in namespaced display messages render, live and on replay", async () => {
  const { App, RendererRegistry } = await import("@mu/tui-app");
  const h = await mkdtemp(join(tmpdir(), "mu-message-"));
  try {
    const catalog = new Customizations(h, "coding", h, true);
    await Bun.write(
      join(h, ".mu/extensions/demo.ts"),
      `export default {name:'demo',activate(api){api.ui.registerMessage('notice',text=>'notice: '+text)}}`,
    );
    await catalog.manage(`approve demo ${(await catalog.manage("review demo")).split(" ").at(-1)}`);
    const widgets = new Views(await catalog.discover());
    const host = new ExtensionHost();
    await catalog.activate(host, widgets.wrap);
    const app = new App({
      width: 80,
      height: 24,
      widgets,
      depth: "none",
      model: "test",
      cwd: "test",
      registry: new RendererRegistry(),
      callbacks: { onSubmit() {}, onExit() {}, onAbort() {} },
    });
    const msg = {
      role: "custom" as const,
      customType: "demo/notice",
      content: [{ type: "text" as const, text: "ok" }],
      timestamp: 1,
      display: true,
    };
    expect(app.handleEvent({ type: "message_end", message: msg })).toEqual(["notice: ok"]);
    app.replaceTranscript([
      msg,
      { ...msg, display: false, content: [{ type: "text", text: "secret" }] },
    ]);
    const screen = app.renderScreen().join("\n");
    expect(screen).toContain("notice: ok");
    expect(screen).not.toContain("secret");
    await host.shutdown();
    expect(widgets.message("demo/notice", "test", 20)).toBeUndefined();
  } finally {
    await rm(h, { recursive: true, force: true });
  }
});
