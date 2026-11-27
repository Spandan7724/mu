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

// mu's accent: seafoam at truecolor, bright cyan below it.
const ACCENT_RGB = [45, 212, 191] as const;
const ACCENT_256 = 43;
// Headings are mu's own colour rather than a hue of their own: a heading in mu's
// prose is mu speaking, and with eleven roles placed there is no slot left on the
// wheel that clears its neighbours. Aliased rather than copied so the two cannot
// drift apart silently.
const HEADING_RGB = ACCENT_RGB;
const HEADING_256 = ACCENT_256;
// The user's own words: the accent's hue lifted toward white so it reads as text
// and stays apart from `mu`, which keeps the full accent.
const USER_RGB = [108, 224, 209] as const;
const USER_256 = 116;

export type RGB = readonly [number, number, number];

// The palette is tuned for dark terminals. When the terminal reports its
// background, the user band is derived from it and, on a light one, the user's
// text darkens so it stays readable; every other role is unchanged.
interface UserTheme {
  band: RGB;
  band256: number;
  text: RGB;
  text256: number;
  text16: string;
}

const DARK_USER_THEME: UserTheme = {
  band: [44, 44, 47],
  band256: 236,
  text: USER_RGB,
  text256: USER_256,
  text16: "96",
};

let userTheme = DARK_USER_THEME;

const mix = (from: RGB, to: RGB, amount: number): RGB =>
  from.map((value, i) =>
    Math.round(value + ((to[i] as number) - value) * amount),
  ) as unknown as RGB;

// Nearest step of the 256-colour grey ramp (232–255).
const grey256 = (rgb: RGB) =>
  232 + Math.max(0, Math.min(23, Math.round(((rgb[0] + rgb[1] + rgb[2]) / 3 - 8) / 10)));

export function isLightBackground(background: RGB): boolean {
  return (0.2126 * background[0] + 0.7152 * background[1] + 0.0722 * background[2]) / 255 > 0.5;
}

// `undefined` restores the dark defaults.
export function setTerminalBackground(background: RGB | undefined): void {
  if (!background) {
    userTheme = DARK_USER_THEME;
    return;
  }
  if (!isLightBackground(background)) {
    const band = mix(background, [255, 255, 255], 0.085);
    userTheme = { ...DARK_USER_THEME, band, band256: grey256(band) };
    return;
  }
  const band = mix(background, [0, 0, 0], 0.06);
  userTheme = { band, band256: grey256(band), text: [15, 118, 110], text256: 30, text16: "36" };
}
const LINK_RGB = [59, 130, 246] as const;
const LINK_256 = 69;
const CODE_RGB = [212, 212, 212] as const;
const CODE_256 = 188;
const CODE_ACCENT_RGB = [205, 214, 244] as const;
const CODE_ACCENT_256 = 189;
const RESUME_HINT_RGB = [102, 102, 102] as const;
const RESUME_HINT_256 = 241;
// Permissive stays off green, which reads as success rather than a mode.
const PERMISSIVE_RGB = [20, 184, 166] as const;
const PERMISSIVE_256 = 37;
// Action classes. A tool cell's verb is the one word that says what happened, so
// it carries the hue and the rest of the row stays quiet.
const TOOL_READ_RGB = [52, 175, 210] as const;
const TOOL_READ_256 = 74;
const TOOL_MUTATE_RGB = [230, 161, 92] as const;
const TOOL_MUTATE_256 = 173;
// The peak of the compaction sweep: the mutate hue lifted toward white.
const TOOL_MUTATE_PEAK_RGB = [255, 226, 184] as const;
const TOOL_EXEC_RGB = [59, 130, 246] as const;
const TOOL_EXEC_256 = 69;
const TASK_RGB = [20, 184, 166] as const;
const TASK_256 = 37;
// Counsel is deliberation rather than inspection or mutation. Warm amber keeps
// it visually separate from mu's identity and the cool tool-action hues.
const COUNSEL_RGB = [230, 195, 132] as const;
const COUNSEL_256 = 180;
const PATH_RGB = [148, 163, 184] as const;
const PATH_256 = 109;

export type SyntaxRole =
  | "comment"
  | "keyword"
  | "function"
  | "variable"
  | "string"
  | "number"
  | "type";

// Hues are spread so no two roles land within 20° of each other, and so none
// collides with the roles a fenced block shares its message with (link, heading,
// fence label). Comment and variable are deliberately desaturated: one has to
// recede, and the other is on nearly every token — colouring it would turn the
// block into a rainbow. `ansi16` is omitted where no ANSI colour is honest.
const SYNTAX_COLORS: Record<
  SyntaxRole,
  { rgb: readonly [number, number, number]; ansi256: number; ansi16?: number }
> = {
  comment: { rgb: [133, 139, 153], ansi256: 245, ansi16: 2 },
  keyword: { rgb: [216, 164, 234], ansi256: 182, ansi16: 95 },
  function: { rgb: [216, 227, 160], ansi256: 187, ansi16: 93 },
  variable: { rgb: [201, 209, 217], ansi256: 252 },
  string: { rgb: [167, 221, 157], ansi256: 151, ansi16: 92 },
  number: { rgb: [232, 187, 156], ansi256: 181, ansi16: 91 },
  type: { rgb: [148, 224, 224], ansi256: 116, ansi16: 96 },
};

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
  if (style.bold) codes.push("1");
  if (style.dim) codes.push("2");
  if (style.italic) codes.push("3");
  if (style.underline) codes.push("4");
  if (style.strikethrough) codes.push("9");
  if (style.accent) {
    if (depth === "truecolor")
      codes.push(`38;2;${ACCENT_RGB[0]};${ACCENT_RGB[1]};${ACCENT_RGB[2]}`);
    else if (depth === "ansi256") codes.push(`38;5;${ACCENT_256}`);
    else codes.push("96");
  }
  if (style.green) codes.push("32");
  if (style.red) codes.push("31");
  if (style.heading) {
    if (depth === "truecolor")
      codes.push(`38;2;${HEADING_RGB[0]};${HEADING_RGB[1]};${HEADING_RGB[2]}`);
    else if (depth === "ansi256") codes.push(`38;5;${HEADING_256}`);
    else codes.push("96");
  }
  if (style.user) {
    if (depth === "truecolor") codes.push(`38;2;${userTheme.text.join(";")}`);
    else if (depth === "ansi256") codes.push(`38;5;${userTheme.text256}`);
    else codes.push(userTheme.text16);
  }
  if (style.link) {
    if (depth === "truecolor") codes.push(`38;2;${LINK_RGB[0]};${LINK_RGB[1]};${LINK_RGB[2]}`);
    else if (depth === "ansi256") codes.push(`38;5;${LINK_256}`);
    else codes.push("94");
  }
  if (style.code) {
    if (depth === "truecolor") codes.push(`38;2;${CODE_RGB[0]};${CODE_RGB[1]};${CODE_RGB[2]}`);
    else if (depth === "ansi256") codes.push(`38;5;${CODE_256}`);
  }
  if (style.codeAccent) {
    if (depth === "truecolor")
      codes.push(`38;2;${CODE_ACCENT_RGB[0]};${CODE_ACCENT_RGB[1]};${CODE_ACCENT_RGB[2]}`);
    else if (depth === "ansi256") codes.push(`38;5;${CODE_ACCENT_256}`);
  }
  if (style.resumeHint) {
    if (depth === "truecolor")
      codes.push(`38;2;${RESUME_HINT_RGB[0]};${RESUME_HINT_RGB[1]};${RESUME_HINT_RGB[2]}`);
    else if (depth === "ansi256") codes.push(`38;5;${RESUME_HINT_256}`);
    else codes.push("2");
  }
  if (style.permissive) {
    if (depth === "truecolor")
      codes.push(`38;2;${PERMISSIVE_RGB[0]};${PERMISSIVE_RGB[1]};${PERMISSIVE_RGB[2]}`);
    else if (depth === "ansi256") codes.push(`38;5;${PERMISSIVE_256}`);
    else codes.push("36");
  }
  if (style.toolRead) {
    if (depth === "truecolor")
      codes.push(`38;2;${TOOL_READ_RGB[0]};${TOOL_READ_RGB[1]};${TOOL_READ_RGB[2]}`);
    else if (depth === "ansi256") codes.push(`38;5;${TOOL_READ_256}`);
    else codes.push("96");
  }
  if (style.toolMutate) {
    if (depth === "truecolor")
      codes.push(`38;2;${TOOL_MUTATE_RGB[0]};${TOOL_MUTATE_RGB[1]};${TOOL_MUTATE_RGB[2]}`);
    else if (depth === "ansi256") codes.push(`38;5;${TOOL_MUTATE_256}`);
    else codes.push("93");
  }
  if (style.toolExec) {
    if (depth === "truecolor")
      codes.push(`38;2;${TOOL_EXEC_RGB[0]};${TOOL_EXEC_RGB[1]};${TOOL_EXEC_RGB[2]}`);
    else if (depth === "ansi256") codes.push(`38;5;${TOOL_EXEC_256}`);
    else codes.push("94");
  }
  if (style.task) {
    if (depth === "truecolor") codes.push(`38;2;${TASK_RGB[0]};${TASK_RGB[1]};${TASK_RGB[2]}`);
    else if (depth === "ansi256") codes.push(`38;5;${TASK_256}`);
    else codes.push("36");
  }
  if (style.counsel) {
    if (depth === "truecolor")
      codes.push(`38;2;${COUNSEL_RGB[0]};${COUNSEL_RGB[1]};${COUNSEL_RGB[2]}`);
    else if (depth === "ansi256") codes.push(`38;5;${COUNSEL_256}`);
    else codes.push("93");
  }
  // No ANSI-16 gray exists that is not `dim`, which paths are not; they fall
  // back to the terminal's own foreground rather than borrowing another role.
  if (style.path) {
    if (depth === "truecolor") codes.push(`38;2;${PATH_RGB[0]};${PATH_RGB[1]};${PATH_RGB[2]}`);
    else if (depth === "ansi256") codes.push(`38;5;${PATH_256}`);
  }
  if (style.syntax) {
    const color = SYNTAX_COLORS[style.syntax];
    if (depth === "truecolor") codes.push(`38;2;${color.rgb[0]};${color.rgb[1]};${color.rgb[2]}`);
    else if (depth === "ansi256") codes.push(`38;5;${color.ansi256}`);
    else if (color.ansi16 !== undefined) codes.push(String(color.ansi16));
  }
  if (codes.length === 0) return text;
  return `${ESC}${codes.join(";")}m${text}${RESET}`;
}

// Opens the user band, or "" where background colours are unavailable.
export function userBandOpen(depth: ColorDepth): string {
  if (depth === "truecolor") return `${ESC}48;2;${userTheme.band.join(";")}m`;
  if (depth === "ansi256") return `${ESC}48;5;${userTheme.band256}m`;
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
  userMarker: "▸",
  ok: "✓",
  error: "✗",
  // Not started yet: the hollow twin of the user marker.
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
        const [r, g, b] = TOOL_MUTATE_RGB.map((value, channel) =>
          Math.round(value + ((TOOL_MUTATE_PEAK_RGB[channel] ?? value) - value) * lift),
        );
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
// Truecolor brightens with tail length, from a dimmed accent up toward near-white.
const EATER_FADE_RGB = [22, 48, 45] as const;
const EATER_PEAK_RGB = [207, 250, 244] as const;

function eaterRgb(level: number): readonly number[] {
  const [from, to, t] =
    level < 0.75
      ? [EATER_FADE_RGB, ACCENT_RGB, level / 0.75]
      : [ACCENT_RGB, EATER_PEAK_RGB, (level - 0.75) / 0.25];
  return from.map((value, channel) => Math.round(value + ((to[channel] ?? value) - value) * t));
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
