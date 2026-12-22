import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExtensionHost } from "@mu-agent/agent";
import { Customizations } from "./customizations.ts";

const roots: string[] = [];
afterEach(async () => {
  for (const path of roots.splice(0)) await rm(path, { recursive: true, force: true });
});
async function sandbox() {
  const home = await mkdtemp(join(tmpdir(), "custom-"));
  roots.push(home);
  const cwd = join(home, "project");
  await mkdir(cwd);
  const path = join(cwd, ".mu/extensions/demo.ts");
  const marker = join(home, "ran");
  const source = `await Bun.write(${JSON.stringify(marker)},'yes'); export default {name:'demo',activate(api){api.registerRenderer('demo',{render:()=>['ok']})}}`;
  await Bun.write(path, source);
  return {
    home,
    cwd,
    path,
    marker,
    source,
    catalog: new Customizations(cwd, "coding", home, true),
  };
}
test("pending, reviewed, edited and revoked code are distinguished before import", async () => {
  const { catalog, marker, path, source, home, cwd } = await sandbox();
  const host = new ExtensionHost();
  await catalog.discover();
  await catalog.activate(host);
  expect(await Bun.file(marker).exists()).toBe(false);
  const token = (await catalog.manage("review demo")).split(" ").at(-1);
  await Bun.write(path, `${source}\n`);
  await expect(catalog.manage(`approve demo ${token}`)).rejects.toThrow("Review");
  await catalog.manage(`approve demo ${(await catalog.manage("review demo")).split(" ").at(-1)}`);
  expect((await new Customizations(cwd, "browser", home).discover()).sources[0]?.status).toBe(
    "pending",
  );
  await catalog.discover();
  await Bun.write(path, 'throw new Error("swapped")');
  await catalog.activate(host);
  expect(host.renderers.has("demo")).toBe(true);
  await catalog.discover();
  expect(catalog.sources[0]?.status).toBe("pending");
  await catalog.manage("disable demo");
  await catalog.discover();
  expect(catalog.sources[0]?.status).toBe("disabled");
  await host.shutdown();
});
test("reject conflicting, incompatible and linked entries before import", async () => {
  const { catalog, path, home, source, marker } = await sandbox();
  await Bun.write(`${path}.mu.json`, JSON.stringify({ id: "demo", apiVersion: 99 }));
  await catalog.discover();
  expect(catalog.sources[0]?.status).toBe("incompatible");
  await rm(`${path}.mu.json`);
  await Bun.write(join(home, ".mu/extensions/demo.js"), source);
  await catalog.discover();
  expect(catalog.sources.map((e) => e.status)).toEqual(["failed", "failed"]);
  if (process.platform !== "win32") {
    await symlink(path, join(home, ".mu/extensions/alias.ts"));
    await catalog.discover();
    expect(catalog.sources.find((e) => e.id === "alias")?.reason).toContain("linked");
  }
  await catalog.activate(new ExtensionHost());
  expect(await Bun.file(marker).exists()).toBe(false);
});
test("unbundled imports do not execute mutable helpers", async () => {
  const { catalog, path, source, marker } = await sandbox();
  await Bun.write(path, `import './helper.mjs';${source}`);
  await catalog.manage(`approve demo ${(await catalog.manage("review demo")).split(" ").at(-1)}`);
  await catalog.discover();
  await catalog.activate(new ExtensionHost());
  expect(catalog.diagnostics().join(" ")).toContain("Bundle");
  expect(await Bun.file(marker).exists()).toBe(false);
});
