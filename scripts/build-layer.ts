// Builds the layer package in the working directory to unbundled ESM with declarations in dist/.
import { cp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";

const root = process.cwd();
const src = join(root, "src");
const dist = join(root, "dist");
const tsc = join(import.meta.dir, "..", "node_modules", "typescript", "bin", "tsc");

async function files(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries.filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));
}

// tsc rewrites relative `.ts` specifiers in JavaScript but leaves them in declarations,
// which Node16 resolution cannot follow.
export function rewriteDeclaration(text: string): string {
  return text.replace(
    /((?:from\s+|import\(\s*)["'])(\.{1,2}\/[^"']+)\.ts(["'])/g,
    (_, before: string, path: string, after: string) => `${before}${path}.js${after}`,
  );
}

if (import.meta.main) {
  await rm(dist, { recursive: true, force: true });
  const build = Bun.spawnSync([process.execPath, tsc, "-p", "tsconfig.build.json"], {
    cwd: root,
    stdout: "inherit",
    stderr: "inherit",
  });
  if (build.exitCode !== 0) process.exit(build.exitCode ?? 1);

  for (const file of await files(src)) {
    if (file.endsWith(".js")) await cp(file, join(dist, relative(src, file)));
  }
  for (const file of await files(dist)) {
    if (!file.endsWith(".d.ts")) continue;
    const text = await readFile(file, "utf8");
    const rewritten = rewriteDeclaration(text);
    if (rewritten !== text) await writeFile(file, rewritten);
  }
}
