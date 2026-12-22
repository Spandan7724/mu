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
    }
  } finally {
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
