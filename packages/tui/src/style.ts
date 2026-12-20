export type ColorDepth = "truecolor" | "ansi256" | "ansi16" | "none";

// `force` is the application's own override (e.g. from its environment variable); NO_COLOR
// still wins over it.
export function detectColorDepth(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
  force?: ColorDepth,
): ColorDepth {
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== "") return "none";
  if (force) return force;
  const colorterm = env.COLORTERM ?? "";
  if (/truecolor|24bit/i.test(colorterm)) return "truecolor";
  // Windows Terminal never sets COLORTERM but is always truecolor-capable.
  if (env.WT_SESSION !== undefined) return "truecolor";
  const term = env.TERM ?? "";
  if (/-256(color)?$/.test(term)) return "ansi256";
  if (term === "dumb") return "none";
  if (term === "") {
    // Unix shells always set TERM; an empty TERM there means no terminal
    // capability. Windows consoles (cmd.exe, PowerShell) never set TERM at
    // all, yet still support ANSI VT sequences since Windows 10.
    return platform === "win32" ? "ansi16" : "none";
  }
  return "ansi16";
}

const ESC = "\u001b[";
export const RESET = "\u001b[0m";

export type RGB = readonly [number, number, number];

export interface Color {
  rgb: RGB;
  ansi256: number;
}

export type SyntaxRole =
  | "comment"
  | "keyword"
  | "function"
  | "variable"
  | "string"
  | "number"
  | "type"
  | "property";

export interface Palette {
  // The identity colour. Headings alias it rather than having a hue of their own.
  accent: Color & { ansi16?: string };
  // Secondary text. Where set, `dim` takes this colour instead of the terminal's
  // faint attribute, which blends text halfway or more toward the background and
  // leaves it unreadable on light ones; it also replaces any hue dimmed text carries.
  muted?: { color: Color; ansi16: string };
  link: Color;
  code: Color;
  // Inline code in Markdown prose: a hue, where `code` is neutral, so a name stands out
  // from the sentence around it.
  inlineCode: Color;
  codeAccent: Color;
  // The spinner rises from near the background through the accent toward the foreground.
  eaterFade: RGB;
  eaterPeak: RGB;
  // Hues are spread so no two roles read alike. Comment and variable are deliberately
  // desaturated: one has to recede, and the other is on nearly every token.
  syntax: Record<SyntaxRole, Color>;
}

const DARK_PALETTE: Palette = {
  accent: { rgb: [45, 212, 191], ansi256: 43 },
  link: { rgb: [59, 130, 246], ansi256: 69 },
  code: { rgb: [212, 212, 212], ansi256: 188 },
  inlineCode: { rgb: [165, 200, 240], ansi256: 153 },
  codeAccent: { rgb: [205, 214, 244], ansi256: 189 },
  eaterFade: [22, 48, 45],
  eaterPeak: [207, 250, 244],
  syntax: {
    comment: { rgb: [161, 171, 192], ansi256: 248 },
    keyword: { rgb: [192, 153, 255], ansi256: 141 },
    function: { rgb: [117, 181, 255], ansi256: 75 },
    variable: { rgb: [211, 217, 226], ansi256: 253 },
    string: { rgb: [154, 219, 139], ansi256: 114 },
    number: { rgb: [255, 159, 107], ansi256: 209 },
    type: { rgb: [242, 205, 126], ansi256: 222 },
    property: { rgb: [115, 211, 216], ansi256: 80 },
  },
};

// The same hues darkened to read on a light background: every text role,
// secondary text included, reaches 4.5:1 on white, #FAFAFA and Solarized's #FDF6E3.
const LIGHT_PALETTE: Palette = {
  accent: { rgb: [15, 118, 110], ansi256: 23 },
  muted: { color: { rgb: [95, 101, 114], ansi256: 242 }, ansi16: "90" },
  link: { rgb: [29, 78, 216], ansi256: 26 },
  code: { rgb: [64, 64, 64], ansi256: 238 },
  inlineCode: { rgb: [40, 80, 130], ansi256: 24 },
  codeAccent: { rgb: [76, 79, 105], ansi256: 240 },
  eaterFade: [204, 228, 225],
  eaterPeak: [4, 47, 46],
  syntax: {
    comment: { rgb: [94, 102, 112], ansi256: 242 },
    keyword: { rgb: [128, 56, 220], ansi256: 92 },
    function: { rgb: [27, 95, 208], ansi256: 26 },
    variable: { rgb: [36, 41, 47], ansi256: 235 },
    string: { rgb: [27, 112, 50], ansi256: 22 },
    number: { rgb: [184, 64, 10], ansi256: 94 },
    type: { rgb: [133, 96, 10], ansi256: 58 },
    property: { rgb: [11, 111, 128], ansi256: 24 },
  },
};

// ANSI-16 names a slot in the terminal's own theme, which a light theme already
// adjusts, so these stay fixed. Absent where no ANSI colour is honest.
const SYNTAX_16: Partial<Record<SyntaxRole, number>> = {
  comment: 2,
  keyword: 95,
  function: 94,
  string: 92,
  number: 91,
  type: 93,
  property: 96,
};

// A colour an application adds to `Style` (declare it on the `Style` interface too).
// `ansi16` is the terminal theme slot used below 256 colours; absent, none is set.
export interface RoleColor extends Color {
  ansi16?: string;
}
export interface StyleRole {
  dark: RoleColor;
  light: RoleColor;
}

const palettes = { dark: DARK_PALETTE, light: LIGHT_PALETTE };
const roles = new Map<string, StyleRole>();
let light = false;
let background: RGB | undefined;

// Puts the built-in palettes back (a view that set its own look is closing).
export function resetPalette(): void {
  palettes.dark = DARK_PALETTE;
  palettes.light = LIGHT_PALETTE;
}

// Replaces palette entries, for an application with its own look.
export function setPalette(overrides: { dark?: Partial<Palette>; light?: Partial<Palette> }): void {
  palettes.dark = { ...palettes.dark, ...overrides.dark };
  palettes.light = { ...palettes.light, ...overrides.light };
}

// Roles apply in the order they were first defined, after the built-in hues and
// before `syntax` and `dim`, so the last one a style sets wins.
export function defineStyleRoles(defs: Record<string, StyleRole>): void {
  for (const [name, role] of Object.entries(defs)) roles.set(name, role);
}

export function palette(): Palette {
  return light ? palettes.light : palettes.dark;
}

export const mix = (from: RGB, to: RGB, amount: number): RGB =>
  from.map((value, i) =>
    Math.round(value + ((to[i] as number) - value) * amount),
  ) as unknown as RGB;

// Names the palette in use, for caches of rendered rows.
export function paletteName(): "dark" | "light" {
  return light ? "light" : "dark";
}

export function isLightBackground(background: RGB): boolean {
  return (0.2126 * background[0] + 0.7152 * background[1] + 0.0722 * background[2]) / 255 > 0.5;
}

// Picks the palette for the terminal's background. `undefined` (nothing reported)
// restores the dark defaults.
export function setTerminalBackground(value: RGB | undefined): void {
  background = value;
  light = value ? isLightBackground(value) : false;
}

export function terminalBackground(): RGB | undefined {
  return background;
}

// Applications add their own colour roles by declaring them here
// (module augmentation of `Style`) and in defineStyleRoles.
export interface Style {
  accent?: boolean;
  dim?: boolean;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strikethrough?: boolean;
  green?: boolean;
  red?: boolean;
  heading?: boolean;
  link?: boolean;
  code?: boolean;
  inlineCode?: boolean;
  codeAccent?: boolean;
  syntax?: SyntaxRole;
}

export function styleText(text: string, style: Style, depth: ColorDepth): string {
  if (depth === "none" || text.length === 0) return text;
  const codes: string[] = [];
  const palette = light ? palettes.light : palettes.dark;
  const muted = style.dim ? palette.muted : undefined;
  if (style.bold) codes.push("1");
  if (style.dim && !muted) codes.push("2");
  if (style.italic) codes.push("3");
  if (style.underline) codes.push("4");
  if (style.strikethrough) codes.push("9");
  // Truecolor and 256 take the palette's colour; ANSI-16 the theme slot, if any.
  const color = (value: Color, ansi16?: string) => {
    if (depth === "truecolor") codes.push(`38;2;${value.rgb.join(";")}`);
    else if (depth === "ansi256") codes.push(`38;5;${value.ansi256}`);
    else if (ansi16 !== undefined) codes.push(ansi16);
  };
  if (style.accent) color(palette.accent, palette.accent.ansi16 ?? "96");
  if (style.green) codes.push("32");
  if (style.red) codes.push("31");
  if (style.heading) color(palette.accent, palette.accent.ansi16 ?? "96");
  if (style.link) color(palette.link, "94");
  if (style.code) color(palette.code);
  if (style.inlineCode) color(palette.inlineCode);
  if (style.codeAccent) color(palette.codeAccent);
  if (roles.size > 0) {
    const set = style as Record<string, unknown>;
    for (const [name, role] of roles) {
      if (!set[name]) continue;
      const value = light ? role.light : role.dark;
      color(value, value.ansi16);
    }
  }
  if (style.syntax) {
    const ansi16 = SYNTAX_16[style.syntax];
    color(palette.syntax[style.syntax], ansi16 === undefined ? undefined : String(ansi16));
  }
  if (muted) {
    // The muted colour is the last foreground code, so it wins over any hue.
    color(muted.color, muted.ansi16);
  }
  if (codes.length === 0) return text;
  return `${ESC}${codes.join(";")}m${text}${RESET}`;
}

export const GLYPHS = {
  // The prompt, and whatever is selected: a picker row or a review node.
  pointer: "❯",
  ok: "✓",
  error: "✗",
  // Not started yet.
  pending: "▹",
  bullet: "•",
  separator: "·",
  // Between two hunks of a diff, where unchanged lines are skipped.
  hunkGap: "⋮",
  subagentSpinner: ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"],
} as const;

// The running spinner: a braille "eater" circling one cell. A frame depends on the tick alone.
// Braille dot bits in clockwise order round one cell, from the top-left dot.
const EATER_RING = [0x01, 0x08, 0x10, 0x20, 0x80, 0x40, 0x04, 0x02] as const;
// The tail grows a dot every half lap until one gap is left, then shrinks back.
const EATER_STEP = 4;
const EATER_PERIOD = 12 * EATER_STEP;
const EATER_FRAMES: readonly { readonly glyph: string; readonly level: number }[] = Array.from(
  { length: EATER_PERIOD },
  (_, tick) => {
    const phase = Math.floor(tick / EATER_STEP);
    const length = phase < 6 ? phase + 1 : 12 - phase;
    let bits = 0;
    for (let age = 0; age <= length; age++) bits |= EATER_RING[(((tick - age) % 8) + 8) % 8] ?? 0;
    return { glyph: String.fromCharCode(0x2800 + bits), level: 0.6 + (0.4 * length) / 7 };
  },
);
// Truecolor strengthens with tail length, from near the background through the
// accent toward the foreground.
function eaterRgb(level: number): RGB {
  const { eaterFade, accent, eaterPeak } = palette();
  return level < 0.75
    ? mix(eaterFade, accent.rgb, level / 0.75)
    : mix(accent.rgb, eaterPeak, (level - 0.75) / 0.25);
}

export function eaterSpinner(tick: number, depth: ColorDepth): string {
  const frame = EATER_FRAMES[tick % EATER_PERIOD] ?? { glyph: "⠁", level: 1 };
  if (depth !== "truecolor") return styleText(frame.glyph, { accent: true }, depth);
  const [r, g, b] = eaterRgb(frame.level);
  return `${ESC}38;2;${r};${g};${b}m${frame.glyph}${RESET}`;
}

export const MARGIN = "  ";
// A header's body steps in two columns under it. Whitespace groups the rows;
// there is no rail (D7).
export const INDENT = "  ";

export function stripAnsi(text: string): string {
  return (
    text
      // biome-ignore lint/suspicious/noControlCharactersInRegex: parsing terminal output requires it
      .replace(/\u001b\]8;[^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
      // biome-ignore lint/suspicious/noControlCharactersInRegex: parsing terminal output requires it
      .replace(/\u001b\[[0-9;]*[A-Za-z]/g, "")
  );
}

export function hyperlink(url: string, text = url): string {
  // A control character in the payload would end the OSC early and let the
  // rest of the string run as a separate terminal command.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: that is the check
  if (url.length === 0 || /[\u0000-\u001f\u007f-\u009f]/.test(url)) return text;
  return `\u001b]8;;${url}\u0007${text}\u001b]8;;\u0007`;
}
