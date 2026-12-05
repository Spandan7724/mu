// Sets mu and its four layer packages to one version: the manifests, each layer's VERSION
// constant (read by the duplicate-copy warning) and the standalone example's pins.
//   bun scripts/sync-version.ts 0.4.0     write the version everywhere
//   bun scripts/sync-version.ts --check   fail unless everything matches packages/cli
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

export const LAYERS = ["ai", "core", "tui", "agent"] as const;
const EXAMPLE = join("examples", "standalone-agent", "package.json");
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

interface Manifest {
  version: string;
  dependencies?: Record<string, string>;
}

const manifestPath = (name: string) =>
  join("packages", name === "mu" ? "cli" : name, "package.json");
const versionModule = (layer: string) => join("packages", layer, "src", "version.ts");
const versionSource = (version: string) =>
  `// Kept equal to package.json by scripts/sync-version.ts.\nexport const VERSION = "${version}";\n`;

async function readJson(root: string, path: string): Promise<Manifest> {
  return JSON.parse(await readFile(join(root, path), "utf8")) as Manifest;
}

async function writeJson(root: string, path: string, value: unknown): Promise<void> {
  await writeFile(join(root, path), `${JSON.stringify(value, null, 2)}\n`);
}

export async function syncVersion(root: string, version: string): Promise<void> {
  if (!VERSION_PATTERN.test(version)) throw new Error(`not a version: ${version}`);
  for (const name of ["mu", ...LAYERS]) {
    const manifest = await readJson(root, manifestPath(name));
    await writeJson(root, manifestPath(name), { ...manifest, version });
  }
  for (const layer of LAYERS)
    await writeFile(join(root, versionModule(layer)), versionSource(version));
  const example = await readJson(root, EXAMPLE);
  const dependencies = { ...example.dependencies };
  for (const name of Object.keys(dependencies))
    if (name.startsWith("@mu-agent/")) dependencies[name] = version;
  await writeJson(root, EXAMPLE, { ...example, dependencies });
}

// Every place that disagrees with mu's own version.
export async function versionMismatches(root: string): Promise<string[]> {
  const { version } = await readJson(root, manifestPath("mu"));
  const problems: string[] = [];
  for (const layer of LAYERS) {
    const manifest = await readJson(root, manifestPath(layer));
    if (manifest.version !== version)
      problems.push(`${manifestPath(layer)} is ${manifest.version}, mu is ${version}`);
    if ((await readFile(join(root, versionModule(layer)), "utf8")) !== versionSource(version))
      problems.push(`${versionModule(layer)} does not export VERSION "${version}"`);
  }
  for (const [name, range] of Object.entries((await readJson(root, EXAMPLE)).dependencies ?? {}))
    if (name.startsWith("@mu-agent/") && range !== version)
      problems.push(`${EXAMPLE} pins ${name}@${range}, mu is ${version}`);
  return problems;
}

if (import.meta.main) {
  const root = resolve(import.meta.dir, "..");
  const arg = process.argv[2];
  if (arg === "--check") {
    const problems = await versionMismatches(root);
    for (const problem of problems) console.error(problem);
    if (problems.length > 0) process.exit(1);
    console.log("mu and its layers share one version");
  } else if (arg) {
    await syncVersion(root, arg);
    console.log(`mu and its layers are at ${arg}`);
  } else {
    console.error("usage: bun scripts/sync-version.ts <version> | --check");
    process.exit(2);
  }
}
