// Checks that every relative link in the public Markdown points at a file that exists and,
// when it names a heading, at a heading that exists, using GitHub's anchor rules.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const repo = resolve(import.meta.dir, "..");

export function publicMarkdown(root = repo): string[] {
  const files = [join(root, "README.md")];
  for (const pkg of readdirSync(join(root, "packages"))) {
    const readme = join(root, "packages", pkg, "README.md");
    if (existsSync(readme)) files.push(readme);
  }
  const docs = join(root, "packages", "cli", "docs");
  for (const name of readdirSync(docs)) if (name.endsWith(".md")) files.push(join(docs, name));
  return files;
}

// Fenced blocks and inline code hold example syntax, not links.
function prose(markdown: string): string {
  return markdown.replace(/^(```|~~~)[^\n]*\n[\s\S]*?^\1[^\n]*$/gm, "").replace(/`[^`\n]*`/g, "");
}

export function githubSlug(heading: string): string {
  return heading
    .trim()
    .toLowerCase()
    .replace(/<[^>]+>/g, "")
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-");
}

export function anchors(markdown: string): Set<string> {
  const seen = new Map<string, number>();
  const result = new Set<string>();
  const withoutFences = markdown.replace(/^(```|~~~)[^\n]*\n[\s\S]*?^\1[^\n]*$/gm, "");
  for (const match of withoutFences.matchAll(/^#{1,6}\s+(.+?)\s*#*\s*$/gm)) {
    const base = githubSlug(match[1] ?? "");
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    result.add(count === 0 ? base : `${base}-${count}`);
  }
  return result;
}

export function brokenLinks(file: string): string[] {
  const problems: string[] = [];
  for (const match of prose(readFileSync(file, "utf8")).matchAll(/\]\(([^)\s]+)\)/g)) {
    const target = match[1] ?? "";
    if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
    const [path = "", anchor] = target.split("#", 2);
    const destination = path ? resolve(dirname(file), decodeURIComponent(path)) : file;
    if (!existsSync(destination)) {
      problems.push(`${target}: no such file`);
    } else if (anchor && destination.endsWith(".md")) {
      if (!anchors(readFileSync(destination, "utf8")).has(anchor)) {
        problems.push(`${target}: no heading with that anchor`);
      }
    }
  }
  return problems;
}

if (import.meta.main) {
  let failures = 0;
  for (const file of publicMarkdown()) {
    for (const problem of brokenLinks(file)) {
      console.error(`${relative(repo, file)}: ${problem}`);
      failures++;
    }
  }
  if (failures > 0) {
    console.error(`${failures} broken link${failures === 1 ? "" : "s"}`);
    process.exit(1);
  }
  console.log("docs links check passed");
}
