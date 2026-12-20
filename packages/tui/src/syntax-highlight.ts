import hljs from "./highlight-js.js";
import { type ColorDepth, type Style, styleText } from "./style.ts";

// Text no scope claims takes the variable colour, so a fence has one base colour.
const BASE: Style = { syntax: "variable" };

const SCOPE_STYLES: Record<string, Style> = {
  keyword: { syntax: "keyword" },
  name: { syntax: "keyword" },
  "selector-tag": { syntax: "keyword" },
  "selector-pseudo": { syntax: "keyword" },
  bullet: { syntax: "keyword" },
  meta: { syntax: "function" },
  section: { syntax: "function" },
  string: { syntax: "string" },
  regexp: { syntax: "string" },
  code: { syntax: "string" },
  link: { syntax: "string" },
  number: { syntax: "number" },
  literal: { syntax: "number" },
  symbol: { syntax: "number" },
  type: { syntax: "type" },
  "selector-class": { syntax: "type" },
  "selector-id": { syntax: "type" },
  // Keys where they are declared. highlight.js' own `property` scope is every `a.b`
  // access, which stays in the base colour.
  attr: { syntax: "property" },
  attribute: { syntax: "property" },
  "selector-attr": { syntax: "property" },
  comment: { syntax: "comment" },
  quote: { syntax: "comment" },
  doctag: { syntax: "comment" },
  variable: BASE,
  params: BASE,
  subst: BASE,
  addition: { green: true },
  deletion: { red: true },
};

const SHELLS = new Set(["bash", "sh", "zsh"]);

interface Scope {
  name: string;
  style: Style;
  language: string;
}

// `next` is the character after the scope closes.
function openScope(classes: string[], stack: Scope[], parent: Scope, next: string): Scope {
  const embedded = classes.find((name) => name.startsWith("language-"));
  if (embedded) return { ...parent, name: "", language: embedded.slice("language-".length) };
  const name = classes.find((value) => value.startsWith("hljs-"))?.slice("hljs-".length) ?? "";
  const style = (): Style | undefined => {
    if (name === "title") {
      const isFunction =
        classes.includes("function_") ||
        (!classes.includes("class_") && stack.some((scope) => scope.name === "function"));
      return { syntax: isFunction ? "function" : "type" };
    }
    // One scope for type names (`string`) and functions (`print`).
    if (name === "built_in")
      return { syntax: next === "(" || SHELLS.has(parent.language) ? "function" : "type" };
    if (classes.includes("prompt_")) return SCOPE_STYLES.comment;
    // JSON's `true` and C's `#include` nest a keyword in the token it is part of.
    if (name === "keyword" && (parent.name === "literal" || parent.name === "meta"))
      return parent.style;
    return SCOPE_STYLES[name];
  };
  return { name, style: style() ?? parent.style, language: parent.language };
}

function spanClasses(tag: string): string[] {
  const match = /\sclass\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(tag);
  return (match?.[1] ?? match?.[2] ?? "").split(/\s+/);
}

function decodeEntity(source: string, index: number): { text: string; length: number } | undefined {
  const end = source.indexOf(";", index + 1);
  if (end < 0 || end - index > 10) return undefined;
  const entity = source.slice(index + 1, end);
  const named: Record<string, string> = {
    amp: "&",
    apos: "'",
    gt: ">",
    lt: "<",
    quot: '"',
  };
  const namedValue = named[entity];
  if (namedValue) return { text: namedValue, length: end - index + 1 };

  const numeric =
    entity.startsWith("#x") || entity.startsWith("#X")
      ? Number.parseInt(entity.slice(2), 16)
      : entity.startsWith("#")
        ? Number.parseInt(entity.slice(1), 10)
        : Number.NaN;
  if (!Number.isFinite(numeric) || numeric < 0 || numeric > 0x10ffff) return undefined;
  return { text: String.fromCodePoint(numeric), length: end - index + 1 };
}

function renderHighlightedHtml(html: string, language: string, depth: ColorDepth): string {
  let output = "";
  let text = "";
  const root: Scope = { name: "", style: BASE, language };
  const scopes: Scope[] = [];

  const flush = () => {
    if (!text) return;
    const { style } = scopes.at(-1) ?? root;
    const lines = text.split("\n");
    for (const [lineIndex, line] of lines.entries()) {
      output += styleText(line, style, depth);
      if (lineIndex < lines.length - 1) output += "\n";
    }
    text = "";
  };

  let index = 0;
  while (index < html.length) {
    if (html.startsWith("<span", index) && /[\s>]/.test(html[index + 5] ?? "")) {
      const end = html.indexOf(">", index + 5);
      if (end >= 0) {
        flush();
        const next = html[html.indexOf("</span>", end) + "</span>".length] ?? "";
        const classes = spanClasses(html.slice(index, end + 1));
        scopes.push(openScope(classes, scopes, scopes.at(-1) ?? root, next));
        index = end + 1;
        continue;
      }
    }
    if (html.startsWith("</span>", index)) {
      flush();
      scopes.pop();
      index += "</span>".length;
      continue;
    }
    if (html[index] === "&") {
      const entity = decodeEntity(html, index);
      if (entity) {
        text += entity.text;
        index += entity.length;
        continue;
      }
    }
    text += html[index] ?? "";
    index++;
  }
  flush();
  return output;
}

function fallback(code: string, depth: ColorDepth): string[] {
  return code.split("\n").map((line) => styleText(line, { code: true }, depth));
}

export function highlightCode(
  code: string,
  language: string | undefined,
  depth: ColorDepth,
): string[] {
  const normalized = language?.trim().toLowerCase();
  if (!normalized || !hljs.getLanguage(normalized)) return fallback(code, depth);
  try {
    const html = hljs.highlight(code, {
      language: normalized,
      ignoreIllegals: true,
    }).value;
    return renderHighlightedHtml(html, normalized, depth).split("\n");
  } catch {
    return fallback(code, depth);
  }
}
