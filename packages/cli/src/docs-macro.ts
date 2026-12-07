import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// A Bun macro: runs at bundle time, so the docs are inlined into every build,
// including `bun build --compile` binaries that have no files beside them.
export function embeddedDocs(): Record<string, string> {
  const dir = join(import.meta.dir, "..", "docs");
  const pages: Record<string, string> = {};
  for (const name of readdirSync(dir).sort()) {
    if (name.endsWith(".md")) pages[name] = readFileSync(join(dir, name), "utf8");
  }
  return pages;
}
