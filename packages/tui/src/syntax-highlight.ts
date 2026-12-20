import hljs from "./highlight-js.js";
import { type ColorDepth, type Style, styleText } from "./style.ts";

// Text no scope claims takes the variable colour, so a fence has one base colour.
const BASE: Style = { syntax: "variable" };
const FUNCTION: Style = { syntax: "function" };
const TYPE: Style = { syntax: "type" };

const SCOPE_STYLES: Record<string, Style> = {
  keyword: { syntax: "keyword" },
  name: { syntax: "keyword" },
  "selector-tag": { syntax: "keyword" },
  "selector-pseudo": { syntax: "keyword" },
  bullet: { syntax: "keyword" },
  meta: FUNCTION,
  section: FUNCTION,
  string: { syntax: "string" },
  regexp: { syntax: "string" },
  code: { syntax: "string" },
  link: { syntax: "string" },
  number: { syntax: "number" },
  literal: { syntax: "number" },
  symbol: { syntax: "number" },
  type: TYPE,
  "selector-class": TYPE,
  "selector-id": TYPE,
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

// `isCall` tells whether a parenthesis follows the scope.
function openScope(classes: string[], stack: Scope[], parent: Scope, isCall: () => boolean): Scope {
  const embedded = classes.find((name) => name.startsWith("language-"));
  if (embedded) return { ...parent, name: "", language: embedded.slice("language-".length) };
  const name = classes.find((value) => value.startsWith("hljs-"))?.slice("hljs-".length) ?? "";
  const style = (): Style | undefined => {
    if (name === "title") {
      const isFunction =
        classes.includes("function_") ||
        (!classes.includes("class_") && stack.some((scope) => scope.name === "function"));
      return isFunction ? FUNCTION : TYPE;
    }
    // One scope for type names (`string`) and functions (`print`).
    if (name === "built_in") return SHELLS.has(parent.language) || isCall() ? FUNCTION : TYPE;
    if (classes.includes("prompt_")) return SCOPE_STYLES.comment;
    // JSON's `true` and C's `#include` nest a keyword in the token it is part of.
    if (name === "keyword" && (parent.name === "literal" || parent.name === "meta"))
      return parent.style;
    return SCOPE_STYLES[name];
  };
  return { name, style: style() ?? parent.style, language: parent.language };
}

const ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#x27;": "'",
};
const SPAN_OPEN = '<span class="';
const SPAN_CLOSE = "</span>";

// highlight.js escapes `<` in text, so every one left opens or closes a span.
function renderHighlightedHtml(html: string, language: string, depth: ColorDepth): string[] {
  const root: Scope = { name: "", style: BASE, language };
  const scopes: Scope[] = [];
  const lines: string[] = [];
  let line = "";
  let run = "";
  let runStyle = BASE;
  const endRun = () => {
    line += styleText(run, runStyle, depth);
    run = "";
  };

  let index = 0;
  while (index < html.length) {
    if (html[index] === "<") {
      const end = html.indexOf(">", index) + 1;
      if (html[index + 1] === "/") scopes.pop();
      else {
        const classes = html.slice(index + SPAN_OPEN.length, end - 2).split(" ");
        const isCall = () => {
          let next = html.indexOf(SPAN_CLOSE, end) + SPAN_CLOSE.length;
          while (html[next] === " " || html[next] === "\t") next++;
          return html[next] === "(";
        };
        scopes.push(openScope(classes, scopes, scopes.at(-1) ?? root, isCall));
      }
      index = end;
      continue;
    }
    const tag = html.indexOf("<", index);
    const end = tag < 0 ? html.length : tag;
    const escaped = html.slice(index, end);
    const text = escaped.includes("&")
      ? escaped.replace(/&(?:amp|lt|gt|quot|#x27);/g, (entity) => ENTITIES[entity] ?? entity)
      : escaped;
    index = end;

    const { style } = scopes.at(-1) ?? root;
    if (style !== runStyle) {
      endRun();
      runStyle = style;
    }
    let start = 0;
    for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", start)) {
      run += text.slice(start, at);
      endRun();
      lines.push(line);
      line = "";
      start = at + 1;
    }
    run += text.slice(start);
  }
  endRun();
  lines.push(line);
  return lines;
}

function fallback(code: string, depth: ColorDepth): string[] {
  return code.split("\n").map((line) => styleText(line, { code: true }, depth));
}

export function highlightCode(
  code: string,
  language: string | undefined,
  depth: ColorDepth,
): string[] {
  return highlightCodePart(code, language, depth).lines;
}

// A part may stand alone only when the final mode is the language root. If the
// parser stops reporting its mode, keep the source together.
export function highlightCodePart(
  code: string,
  language: string | undefined,
  depth: ColorDepth,
): { lines: string[]; closed: boolean } {
  const normalized = language?.trim().toLowerCase();
  const root = depth !== "none" && normalized && hljs.getLanguage(normalized);
  if (!normalized || !root) return { lines: fallback(code, depth), closed: true };
  try {
    const result = hljs.highlight(code, { language: normalized, ignoreIllegals: true });
    return {
      lines: renderHighlightedHtml(result.value, normalized, depth),
      closed: result._top === root,
    };
  } catch {
    return { lines: fallback(code, depth), closed: false };
  }
}

// Identical colours on both sides of a cut don't prove that the parser left a scope.
// Include the newline so that line comments end.
function canSplit(head: string, tail: string, language: string | undefined): boolean {
  const prefix = highlightCodePart(`${head}\n`, language, "truecolor");
  if (!prefix.closed) return false;
  prefix.lines.pop();
  const apart = prefix.lines.concat(highlightCode(tail, language, "truecolor"));
  const whole = highlightCode(`${head}\n${tail}`, language, "truecolor");
  return whole.every((line, index) => line === apart[index]);
}

const PART_LINES = 40;
const PART_LOOKAHEAD = 8;
const GROWING_LIMIT = 8;

interface GrowingCode {
  parts: string[];
  settled: string;
  tryAt: number;
}

const growing = new Map<string, GrowingCode>();

function keepGrowing(key: string, state: GrowingCode): void {
  growing.delete(key);
  growing.set(key, state);
  if (growing.size > GROWING_LIMIT) growing.delete(growing.keys().next().value ?? "");
}

// Code still being written, cut into parts that highlight the same alone as in place. Every
// part but the last stays as it is while the code grows, so each is highlighted once.
export function growingCodeParts(code: string, language: string | undefined): string[] {
  const key = `${language ?? ""}\u0000${code.slice(0, 200)}`;
  const state = growing.get(key);
  if (!state || !code.startsWith(state.settled)) {
    // Cut only once the same start comes back: a sliding view of long code never repeats
    // one, and trying each time would cost more than highlighting it.
    const isLong = code.split("\n", PART_LINES).length === PART_LINES;
    if (isLong) keepGrowing(key, { parts: [], settled: "", tryAt: PART_LINES });
    return [code];
  }
  const rest = code.slice(state.settled.length);
  const lines = rest.split("\n");
  if (lines.length < state.tryAt) return [...state.parts, rest];

  const cut = lines.length - PART_LOOKAHEAD;
  const head = lines.slice(0, cut).join("\n");
  const tail = lines.slice(cut).join("\n");
  const same = canSplit(head, tail, language);
  if (same) {
    state.parts.push(head);
    state.settled += `${head}\n`;
  }
  // Inside one long comment or string the next try waits for the code to grow by half.
  state.tryAt = same ? PART_LINES : Math.ceil(lines.length * 1.5);
  keepGrowing(key, state);
  return [...state.parts, same ? tail : rest];
}
