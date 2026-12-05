import { expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { LAYERS, syncVersion, versionMismatches } from "./sync-version.ts";

const repo = resolve(import.meta.dir, "..");

async function copyOfRepo(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "mu-sync-"));
  for (const dir of ["cli", ...LAYERS]) {
    await mkdir(join(root, "packages", dir, "src"), { recursive: true });
    await cp(
      join(repo, "packages", dir, "package.json"),
      join(root, "packages", dir, "package.json"),
    );
  }
  for (const layer of LAYERS)
    await cp(
      join(repo, "packages", layer, "src", "version.ts"),
      join(root, "packages", layer, "src", "version.ts"),
    );
  await mkdir(join(root, "examples", "standalone-agent"), { recursive: true });
  await cp(
    join(repo, "examples", "standalone-agent", "package.json"),
    join(root, "examples", "standalone-agent", "package.json"),
  );
  return root;
}

test("the repository keeps mu, its layers and the example on one version", async () => {
  expect(await versionMismatches(repo)).toEqual([]);
});

test("a sync moves all five packages, the VERSION constants and the example pins", async () => {
  const root = await copyOfRepo();
  await syncVersion(root, "9.8.7-rc.1");
  expect(await versionMismatches(root)).toEqual([]);
  for (const dir of ["cli", ...LAYERS]) {
    const manifest = JSON.parse(
      await readFile(join(root, "packages", dir, "package.json"), "utf8"),
    );
    expect(manifest.version).toBe("9.8.7-rc.1");
  }
  const core = JSON.parse(await readFile(join(root, "packages", "core", "package.json"), "utf8"));
  expect(core.dependencies["@mu-agent/ai"]).toBe("workspace:*");
  const example = JSON.parse(
    await readFile(join(root, "examples", "standalone-agent", "package.json"), "utf8"),
  );
  expect(example.dependencies).toEqual({
    "@mu-agent/agent": "9.8.7-rc.1",
    "@mu-agent/tui": "9.8.7-rc.1",
    zod: "4.4.3",
  });
});

test("a layer left behind is reported", async () => {
  const root = await copyOfRepo();
  await syncVersion(root, "1.0.0");
  const tui = join(root, "packages", "tui", "package.json");
  const manifest = JSON.parse(await readFile(tui, "utf8"));
  await Bun.write(tui, JSON.stringify({ ...manifest, version: "0.9.0" }));
  expect(await versionMismatches(root)).toEqual([
    "packages/tui/package.json is 0.9.0, mu is 1.0.0",
  ]);
  await expect(syncVersion(root, "next")).rejects.toThrow("not a version");
});
