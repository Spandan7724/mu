import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";

// The published layers carry no mu identity and run on Node as well as Bun.
export const LAYER_DIRS = [
  "packages/ai/src",
  "packages/core/src",
  "packages/sdk/src",
  "packages/tui/src",
];

export type Rule = "identity" | "env" | "bun";

export interface Hit {
  file: string;
  line: number;
  rule: Rule;
  text: string;
}

export interface Allowed {
  file: string;
  rule: Rule;
  contains: string;
  reason: string;
}

export const ALLOWLIST: Allowed[] = [
  {
    file: "packages/sdk/src/images.ts",
    rule: "bun",
    contains: "Bun.Image",
    reason: "optional resizer; images go unresized when the runtime has none",
  },
  {
    file: "packages/ai/src/providers/openai.ts",
    rule: "identity",
    contains: 'originator: "mu"',
    reason: "L1.5",
  },
  {
    file: "packages/core/src/compaction.ts",
    rule: "identity",
    contains: '?? "mu"',
    reason: "L1.2",
  },
  { file: "packages/core/src/session.ts", rule: "identity", contains: "newer mu", reason: "L1.2" },
  { file: "packages/sdk/src/agent.ts", rule: "identity", contains: "You are mu", reason: "L1.2" },
  {
    file: "packages/sdk/src/auth-page.ts",
    rule: "identity",
    contains: 'aria-label="mu"',
    reason: "L1.5",
  },
  {
    file: "packages/sdk/src/auth-page.ts",
    rule: "identity",
    contains: "<title>mu",
    reason: "L1.5",
  },
  {
    file: "packages/sdk/src/auth.ts",
    rule: "identity",
    contains: '".mu", "auth.json"',
    reason: "L1.3",
  },
  { file: "packages/sdk/src/auth.ts", rule: "identity", contains: "Return to mu", reason: "L1.5" },
  {
    file: "packages/sdk/src/auth.ts",
    rule: "identity",
    contains: 'originator: "mu"',
    reason: "L1.5",
  },
  {
    file: "packages/sdk/src/auth.ts",
    rule: "identity",
    contains: 'referrer: "mu"',
    reason: "L1.5",
  },
  {
    file: "packages/sdk/src/extension-loader.ts",
    rule: "identity",
    contains: '?? ".mu"',
    reason: "L1.3",
  },
  {
    file: "packages/sdk/src/file-lock.ts",
    rule: "identity",
    contains: "another mu process",
    reason: "L1.2",
  },
  { file: "packages/sdk/src/file-lock.ts", rule: "bun", contains: "Bun.sleep", reason: "L1.7" },
  {
    file: "packages/sdk/src/file-store.ts",
    rule: "identity",
    contains: '".mu", "sessions"',
    reason: "L1.3",
  },
  {
    file: "packages/sdk/src/images.ts",
    rule: "identity",
    contains: "image mu can read",
    reason: "L1.2",
  },
  {
    file: "packages/sdk/src/markdown-commands.ts",
    rule: "identity",
    contains: '?? ".mu"',
    reason: "L1.3",
  },
  { file: "packages/sdk/src/mcp-config.ts", rule: "identity", contains: '"mu" |', reason: "L1.4" },
  {
    file: "packages/sdk/src/mcp-config.ts",
    rule: "identity",
    contains: "which mu cannot",
    reason: "L1.2",
  },
  {
    file: "packages/sdk/src/mcp-config.ts",
    rule: "identity",
    contains: '?? ".mu"',
    reason: "L1.3",
  },
  {
    file: "packages/sdk/src/mcp-config.ts",
    rule: "identity",
    contains: 'source: "mu"',
    reason: "L1.4",
  },
  { file: "packages/sdk/src/mcp-config.ts", rule: "bun", contains: "Bun.TOML", reason: "L1.7" },
  { file: "packages/sdk/src/mcp.ts", rule: "identity", contains: '".mu", "mcp"', reason: "L1.3" },
  { file: "packages/sdk/src/mcp.ts", rule: "identity", contains: 'name: "mu"', reason: "L1.5" },
  {
    file: "packages/sdk/src/mcp.ts",
    rule: "identity",
    contains: "~/.mu/config.json",
    reason: "L1.2",
  },
  { file: "packages/sdk/src/mcp.ts", rule: "identity", contains: '=== "mu"', reason: "L1.4" },
  { file: "packages/sdk/src/shell-hooks.ts", rule: "bun", contains: "Bun.", reason: "L1.7" },
  { file: "packages/sdk/src/skills.ts", rule: "identity", contains: '"mu"', reason: "L1.4" },
  { file: "packages/sdk/src/skills.ts", rule: "identity", contains: '".mu"', reason: "L1.3" },
  { file: "packages/sdk/src/skills.ts", rule: "bun", contains: "Bun.YAML", reason: "L1.7" },
  { file: "packages/sdk/src/subagents.ts", rule: "identity", contains: "ask mu", reason: "L1.2" },
  {
    file: "packages/sdk/src/transcript-markdown.ts",
    rule: "identity",
    contains: "Mu",
    reason: "L1.2",
  },
  {
    file: "packages/tui/src/terminal.ts",
    rule: "identity",
    contains: "mu crashed",
    reason: "L1.2",
  },
  { file: "packages/tui/src/style.ts", rule: "env", contains: "MU_FORCE_COLOR", reason: "L1.6" },
  {
    file: "packages/tui/src/terminal-background.ts",
    rule: "env",
    contains: "MU_BACKGROUND",
    reason: "L1.6",
  },
];

const NAME = /(^|[^\w@/-])\.?mu(?![\w-])/i;
const ENV = /\bMU_[A-Z]/;

function isModuleSpecifier(node: ts.Node): boolean {
  const parent = node.parent;
  return (
    (ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)) &&
    parent.moduleSpecifier === node
  );
}

export function scan(file: string, source: string): Hit[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const lines = source.split("\n");
  const hits: Hit[] = [];
  const add = (node: ts.Node, rule: Rule, pattern?: RegExp) => {
    const start = node.getStart(sf);
    const offset = pattern?.exec(source.slice(start, node.getEnd()))?.index ?? 0;
    const line = sf.getLineAndCharacterOfPosition(start + offset).line;
    if (hits.some((hit) => hit.line === line + 1 && hit.rule === rule)) return;
    hits.push({ file, line: line + 1, rule, text: (lines[line] ?? "").trim() });
  };
  const visit = (node: ts.Node) => {
    if (
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
    ) {
      if (isModuleSpecifier(node)) {
        if (node.text.startsWith("bun:")) add(node, "bun");
      } else {
        if (NAME.test(node.text)) add(node, "identity", NAME);
        if (ENV.test(node.text)) add(node, "env", ENV);
      }
    } else if (ts.isIdentifier(node)) {
      if (node.text === "Bun") add(node, "bun");
      else if (ENV.test(node.text)) add(node, "env");
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

function* walk(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (name !== "testing") yield* walk(path);
    } else if (path.endsWith(".ts") && !path.endsWith(".test.ts")) yield path;
  }
}

export function check(root: string, allowlist = ALLOWLIST): { hits: Hit[]; stale: Allowed[] } {
  const used = new Set<Allowed>();
  const hits: Hit[] = [];
  for (const dir of LAYER_DIRS) {
    for (const path of walk(join(root, dir))) {
      const file = relative(root, path);
      for (const hit of scan(file, readFileSync(path, "utf8"))) {
        const allowed = allowlist.find(
          (entry) =>
            entry.file === hit.file && entry.rule === hit.rule && hit.text.includes(entry.contains),
        );
        if (allowed) used.add(allowed);
        else hits.push(hit);
      }
    }
  }
  return { hits, stale: allowlist.filter((entry) => !used.has(entry)) };
}

if (import.meta.main) {
  const { hits, stale } = check(join(import.meta.dir, ".."));
  for (const hit of hits) console.error(`${hit.file}:${hit.line} ${hit.rule}: ${hit.text}`);
  for (const entry of stale) {
    console.error(`stale allowlist entry: ${entry.file} ${entry.rule} "${entry.contains}"`);
  }
  if (hits.length > 0 || stale.length > 0) {
    console.error(`\nlayer identity check FAILED: ${hits.length} hit(s), ${stale.length} stale`);
    process.exit(1);
  }
  console.log("layer identity check passed");
}
