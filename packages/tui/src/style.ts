export type ColorDepth = "truecolor" | "ansi256" | "ansi16" | "none";

export function detectColorDepth(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): ColorDepth {
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== "") return "none";
  if (env.MU_FORCE_COLOR) return env.MU_FORCE_COLOR as ColorDepth;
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

interface Color {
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
  | "type";

interface Palette {
  // mu's accent. Headings alias it rather than having a hue of their own: a heading
  // in mu's prose is mu speaking, and no slot on the wheel clears its neighbours.
  accent: Color;
  // The user's own words: the accent's hue moved toward the foreground, so it reads
  // as text and stays apart from `mu`, which keeps the full accent.
  user: Color;
  user16: string;
  // Secondary text. Where set, `dim` takes this colour instead of the terminal's
  // faint attribute, which blends text halfway or more toward the background and
  // leaves it unreadable on light ones; it also replaces any hue dimmed text carries.
  muted?: { color: Color; ansi16: string };
  link: Color;
  code: Color;
  codeAccent: Color;
  resumeHint: Color;
  // Permissive stays off green, which reads as success rather than a mode.
  permissive: Color;
  // Action classes. A tool cell's verb is the one word that says what happened, so
  // it carries the hue and the rest of the row stays quiet.
  toolRead: Color;
  toolMutate: Color;
  // The crest of the compaction sweep: the mutate hue pushed toward the foreground.
  mutatePeak: RGB;
  toolExec: Color;
  task: Color;
  // Counsel is deliberation rather than inspection or mutation. Warm amber keeps
  // it apart from mu's identity and the cool tool-action hues.
  counsel: Color;
  path: Color;
  // The spinner rises from near the background through the accent toward the foreground.
  eaterFade: RGB;
  eaterPeak: RGB;
  // Hues are spread so no two roles land within 20° of each other, and so none
  // collides with the roles a fenced block shares its message with (link, heading,
  // fence label). Comment and variable are deliberately desaturated: one has to
  // recede, and the other is on nearly every token.
  syntax: Record<SyntaxRole, Color>;
}

const DARK_PALETTE: Palette = {
  accent: { rgb: [45, 212, 191], ansi256: 43 },
  user: { rgb: [108, 224, 209], ansi256: 116 },
  user16: "96",
  link: { rgb: [59, 130, 246], ansi256: 69 },
  code: { rgb: [212, 212, 212], ansi256: 188 },
  codeAccent: { rgb: [205, 214, 244], ansi256: 189 },
  resumeHint: { rgb: [102, 102, 102], ansi256: 241 },
  permissive: { rgb: [20, 184, 166], ansi256: 37 },
  toolRead: { rgb: [52, 175, 210], ansi256: 74 },
  toolMutate: { rgb: [230, 161, 92], ansi256: 173 },
  mutatePeak: [255, 226, 184],
  toolExec: { rgb: [59, 130, 246], ansi256: 69 },
  task: { rgb: [20, 184, 166], ansi256: 37 },
  counsel: { rgb: [230, 195, 132], ansi256: 180 },
  path: { rgb: [148, 163, 184], ansi256: 109 },
  eaterFade: [22, 48, 45],
  eaterPeak: [207, 250, 244],
  syntax: {
    comment: { rgb: [133, 139, 153], ansi256: 245 },
    keyword: { rgb: [216, 164, 234], ansi256: 182 },
    function: { rgb: [216, 227, 160], ansi256: 187 },
    variable: { rgb: [201, 209, 217], ansi256: 252 },
    string: { rgb: [167, 221, 157], ansi256: 151 },
    number: { rgb: [232, 187, 156], ansi256: 181 },
    type: { rgb: [148, 224, 224], ansi256: 116 },
  },
};

// The same hues darkened to read on a light background: every text role,
// secondary text included, reaches 4.5:1 on white, #FAFAFA and Solarized's #FDF6E3.
const LIGHT_PALETTE: Palette = {
  accent: { rgb: [15, 118, 110], ansi256: 23 },
  user: { rgb: [17, 94, 89], ansi256: 24 },
  user16: "36",
  muted: { color: { rgb: [95, 101, 114], ansi256: 242 }, ansi16: "90" },
  link: { rgb: [29, 78, 216], ansi256: 26 },
  code: { rgb: [64, 64, 64], ansi256: 238 },
  codeAccent: { rgb: [76, 79, 105], ansi256: 240 },
  resumeHint: { rgb: [95, 101, 114], ansi256: 242 },
  permissive: { rgb: [10, 127, 115], ansi256: 23 },
  toolRead: { rgb: [3, 105, 161], ansi256: 25 },
  toolMutate: { rgb: [180, 83, 9], ansi256: 130 },
  mutatePeak: [120, 53, 15],
  toolExec: { rgb: [29, 78, 216], ansi256: 26 },
  task: { rgb: [10, 127, 115], ansi256: 23 },
  counsel: { rgb: [161, 98, 7], ansi256: 94 },
  path: { rgb: [86, 101, 124], ansi256: 60 },
  eaterFade: [204, 228, 225],
  eaterPeak: [4, 47, 46],
  syntax: {
    comment: { rgb: [94, 102, 112], ansi256: 242 },
    keyword: { rgb: [130, 80, 223], ansi256: 97 },
    function: { rgb: [107, 107, 0], ansi256: 58 },
    variable: { rgb: [36, 41, 47], ansi256: 235 },
    string: { rgb: [17, 99, 41], ansi256: 22 },
    number: { rgb: [149, 56, 0], ansi256: 94 },
    type: { rgb: [14, 116, 144], ansi256: 24 },
  },
};

// ANSI-16 names a slot in the terminal's own theme, which a light theme already
// adjusts, so these stay fixed. Absent where no ANSI colour is honest.
const SYNTAX_16: Partial<Record<SyntaxRole, number>> = {
  comment: 2,
  keyword: 95,
  function: 93,
  string: 92,
  number: 91,
  type: 96,
};

interface Theme {
  palette: Palette;
  band: RGB;
  band256: number;
}

const DARK_THEME: Theme = { palette: DARK_PALETTE, band: [44, 44, 47], band256: 236 };

let theme = DARK_THEME;

const mix = (from: RGB, to: RGB, amount: number): RGB =>
  from.map((value, i) =>
    Math.round(value + ((to[i] as number) - value) * amount),
  ) as unknown as RGB;

// Nearest step of the 256-colour grey ramp (232–255).
const grey256 = (rgb: RGB) =>
  232 + Math.max(0, Math.min(23, Math.round(((rgb[0] + rgb[1] + rgb[2]) / 3 - 8) / 10)));

// Names the palette in use, for caches of rendered rows.
export function paletteName(): "dark" | "light" {
  return theme.palette === LIGHT_PALETTE ? "light" : "dark";
}

export function isLightBackground(background: RGB): boolean {
  return (0.2126 * background[0] + 0.7152 * background[1] + 0.0722 * background[2]) / 255 > 0.5;
}

// Picks the palette for the terminal's background and derives the user band from
// it. `undefined` (nothing reported) restores the dark defaults.
export function setTerminalBackground(background: RGB | undefined): void {
  if (!background) {
    theme = DARK_THEME;
    return;
  }
  const light = isLightBackground(background);
  const band = light ? mix(background, [0, 0, 0], 0.06) : mix(background, [255, 255, 255], 0.085);
  theme = { palette: light ? LIGHT_PALETTE : DARK_PALETTE, band, band256: grey256(band) };
}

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
  user?: boolean;
  link?: boolean;
  code?: boolean;
  codeAccent?: boolean;
  resumeHint?: boolean;
  permissive?: boolean;
  toolRead?: boolean;
  toolMutate?: boolean;
  toolExec?: boolean;
  task?: boolean;
  counsel?: boolean;
  path?: boolean;
  syntax?: SyntaxRole;
}

export function styleText(text: string, style: Style, depth: ColorDepth): string {
  if (depth === "none" || text.length === 0) return text;
  const codes: string[] = [];
  const muted = style.dim ? theme.palette.muted : undefined;
  if (style.bold) codes.push("1");
  if (style.dim && !muted) codes.push("2");
  if (style.italic) codes.push("3");
  if (style.underline) codes.push("4");
  if (style.strikethrough) codes.push("9");
  const palette = theme.palette;
  // Truecolor and 256 take the palette's colour; ANSI-16 the theme slot, if any.
  const color = (value: Color, ansi16?: string) => {
    if (depth === "truecolor") codes.push(`38;2;${value.rgb.join(";")}`);
    else if (depth === "ansi256") codes.push(`38;5;${value.ansi256}`);
    else if (ansi16 !== undefined) codes.push(ansi16);
  };
  if (style.accent) color(palette.accent, "96");
  if (style.green) codes.push("32");
  if (style.red) codes.push("31");
  if (style.heading) color(palette.accent, "96");
  if (style.user) color(palette.user, palette.user16);
  if (style.link) color(palette.link, "94");
  if (style.code) color(palette.code);
  if (style.codeAccent) color(palette.codeAccent);
  if (style.resumeHint) color(palette.resumeHint, "2");
  if (style.permissive) color(palette.permissive, "36");
  if (style.toolRead) color(palette.toolRead, "96");
  if (style.toolMutate) color(palette.toolMutate, "93");
  if (style.toolExec) color(palette.toolExec, "94");
  if (style.task) color(palette.task, "36");
  if (style.counsel) color(palette.counsel, "93");
  if (style.path) color(palette.path);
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

// Opens the user band, or "" where background colours are unavailable.
export function userBandOpen(depth: ColorDepth): string {
  if (depth === "truecolor") return `${ESC}48;2;${theme.band.join(";")}m`;
  if (depth === "ansi256") return `${ESC}48;5;${theme.band256}m`;
  return "";
}

// Paints a row on the user band, then `fill` more cells of band after it. The
// fill is erased in the band colour (ECH) rather than written as spaces, so native
// selection copies only the text.
export function userBand(row: string, fill: number, depth: ColorDepth): string {
  const open = userBandOpen(depth);
  if (!open) return row;
  const erase = fill > 0 ? `${ESC}${fill}X` : "";
  return `${open}${row.replaceAll(RESET, RESET + open)}${erase}${RESET}`;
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
  // The background block is the one bracketed region: it holds several tasks
  // above the composer.
  bracketOpen: "╭",
  bracket: "│",
  bracketClose: "╰",
  subagentSpinner: ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"],
} as const;

export type ShimmerPart = { text: string; glow: true } | { text: string; style: Style };

// One soft highlight sweeping left to right through the glowing parts of a span,
// two cells per tick; the other parts keep its timing continuous. Truecolor only:
// below it glowing parts take the plain mutate colour.
export function mutateShimmer(
  parts: readonly ShimmerPart[],
  tick: number,
  depth: ColorDepth,
): string {
  const total = parts.reduce((sum, part) => sum + [...part.text].length, 0);
  const head = (tick * 2) % (total + 14);
  let offset = 0;
  return parts
    .map((part) => {
      const chars = [...part.text];
      const start = offset;
      offset += chars.length;
      if (!("glow" in part)) return styleText(part.text, part.style, depth);
      if (depth !== "truecolor") return styleText(part.text, { toolMutate: true }, depth);
      // Each same-coloured run closes with a reset: wrapping accumulates every code
      // since the last reset and replays them per character, so unclosed codes grow
      // the row quadratically.
      const runs: { code: string; text: string }[] = [];
      for (const [index, char] of chars.entries()) {
        const lift = Math.max(0, 1 - Math.abs(start + index - head + 7) / 6);
        const { toolMutate, mutatePeak } = theme.palette;
        const [r, g, b] = mix(toolMutate.rgb, mutatePeak, lift);
        const code = `${ESC}38;2;${r};${g};${b}m`;
        const last = runs.at(-1);
        if (last?.code === code) last.text += char;
        else runs.push({ code, text: char });
      }
      return runs.map((run) => `${run.code}${run.text}${RESET}`).join("");
    })
    .join("");
}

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
  const { eaterFade, accent, eaterPeak } = theme.palette;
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
export const AGENT_LABEL = "mu";
// "mu" + two spaces, so continuation lines hang under the text.
export const AGENT_INDENT = " ".repeat(AGENT_LABEL.length + 2);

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
