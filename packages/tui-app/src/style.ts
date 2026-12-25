import {
  type ColorDepth,
  defineStyleRoles,
  isLightBackground,
  mix,
  paletteName,
  RESET,
  type RGB,
  type Style,
  styleText,
  terminalBackground,
} from "@mu-agent/tui";

export {
  type ColorDepth,
  detectColorDepth,
  eaterSpinner,
  GLYPHS,
  hyperlink,
  INDENT,
  isLightBackground,
  MARGIN,
  paletteName,
  RESET,
  type RGB,
  type Style,
  type SyntaxRole,
  setTerminalBackground,
  stripAnsi,
  styleText,
} from "@mu-agent/tui";

declare module "@mu-agent/tui" {
  interface Style {
    user?: boolean;
    resumeHint?: boolean;
    permissive?: boolean;
    toolRead?: boolean;
    toolMutate?: boolean;
    toolExec?: boolean;
    task?: boolean;
    counsel?: boolean;
    recall?: boolean;
    path?: boolean;
  }
}

defineStyleRoles({
  user: {
    dark: { rgb: [255, 255, 255], ansi256: 231, ansi16: "97" },
    light: { rgb: [17, 94, 89], ansi256: 24, ansi16: "36" },
  },
  resumeHint: {
    dark: { rgb: [102, 102, 102], ansi256: 241, ansi16: "2" },
    light: { rgb: [95, 101, 114], ansi256: 242, ansi16: "2" },
  },
  // Permissive stays off green, which reads as success rather than a mode.
  permissive: {
    dark: { rgb: [20, 184, 166], ansi256: 37, ansi16: "36" },
    light: { rgb: [10, 127, 115], ansi256: 23, ansi16: "36" },
  },
  // Action classes. A tool cell's verb is the one word that says what happened, so
  // it carries the hue and the rest of the row stays quiet.
  toolRead: {
    dark: { rgb: [52, 175, 210], ansi256: 74, ansi16: "96" },
    light: { rgb: [3, 105, 161], ansi256: 25, ansi16: "96" },
  },
  toolMutate: {
    dark: { rgb: [230, 161, 92], ansi256: 173, ansi16: "93" },
    light: { rgb: [180, 83, 9], ansi256: 130, ansi16: "93" },
  },
  toolExec: {
    dark: { rgb: [59, 130, 246], ansi256: 69, ansi16: "94" },
    light: { rgb: [29, 78, 216], ansi256: 26, ansi16: "94" },
  },
  task: {
    dark: { rgb: [20, 184, 166], ansi256: 37, ansi16: "36" },
    light: { rgb: [10, 127, 115], ansi256: 23, ansi16: "36" },
  },
  // Counsel is deliberation rather than inspection or mutation. Warm amber keeps
  // it apart from mu's identity and the cool tool-action hues.
  counsel: {
    dark: { rgb: [230, 195, 132], ansi256: 180, ansi16: "93" },
    light: { rgb: [161, 98, 7], ansi256: 94, ansi16: "93" },
  },
  // Recall reads history rather than the workspace; violet keeps it apart from task
  // and counsel in the subagent screen.
  recall: {
    dark: { rgb: [196, 172, 255], ansi256: 183, ansi16: "95" },
    light: { rgb: [111, 87, 171], ansi256: 61, ansi16: "95" },
  },
  path: {
    dark: { rgb: [148, 163, 184], ansi256: 109 },
    light: { rgb: [86, 101, 124], ansi256: 60 },
  },
});

const ESC = "\u001b[";

// The crest of the compaction sweep: the mutate hue pushed toward the foreground.
const MUTATE = {
  dark: { base: [230, 161, 92] as RGB, peak: [255, 226, 184] as RGB },
  light: { base: [180, 83, 9] as RGB, peak: [120, 53, 15] as RGB },
};

const DARK_BAND = { rgb: [44, 44, 47] as RGB, ansi256: 236 };

// Nearest step of the 256-colour grey ramp (232–255).
const grey256 = (rgb: RGB) =>
  232 + Math.max(0, Math.min(23, Math.round(((rgb[0] + rgb[1] + rgb[2]) / 3 - 8) / 10)));

let bandFor: RGB | undefined;
let band = DARK_BAND;

// The user band is derived from the terminal's background.
function currentBand(): { rgb: RGB; ansi256: number } {
  const background = terminalBackground();
  if (background === bandFor) return band;
  bandFor = background;
  if (!background) band = DARK_BAND;
  else {
    const rgb = isLightBackground(background)
      ? mix(background, [0, 0, 0], 0.06)
      : mix(background, [255, 255, 255], 0.085);
    band = { rgb, ansi256: grey256(rgb) };
  }
  return band;
}

// The fullscreen view writes the user's words in the terminal's own foreground: the
// band already marks the turn, and a hue on every prompt competes with mu's accents.
let plainUserText = false;
export function setPlainUserText(on: boolean): void {
  plainUserText = on;
}
export function userTextPlain(): boolean {
  return plainUserText;
}

// Opens the user band, or "" where background colours are unavailable.
export function userBandOpen(depth: ColorDepth): string {
  if (depth === "truecolor") return `${ESC}48;2;${currentBand().rgb.join(";")}m`;
  if (depth === "ansi256") return `${ESC}48;5;${currentBand().ansi256}m`;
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

const SGR = new RegExp(`(${ESC.replace("[", "\\[")}[0-9;]*m)`);

// Styles only what has no colour of its own, so counts and failures inside a quiet row
// keep theirs; bold alone is dropped.
export function styleUncolored(row: string, style: Style, depth: ColorDepth): string {
  let own = false;
  return row
    .split(SGR)
    .map((part) => {
      if (!part.startsWith(ESC)) {
        // Leading spaces stay bare: rows are measured and re-indented by them.
        const text = part.trimStart();
        if (own || !text) return part;
        return part.slice(0, part.length - text.length) + styleText(text, style, depth);
      }
      if (part === `${ESC}1m`) return "";
      const reset = part === RESET || part === `${ESC}m`;
      const drop = reset && !own;
      own = !reset;
      return drop ? "" : part;
    })
    .join("");
}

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
      const { base, peak } = MUTATE[paletteName()];
      for (const [index, char] of chars.entries()) {
        const lift = Math.max(0, 1 - Math.abs(start + index - head + 7) / 6);
        const [r, g, b] = mix(base, peak, lift);
        const code = `${ESC}38;2;${r};${g};${b}m`;
        const last = runs.at(-1);
        if (last?.code === code) last.text += char;
        else runs.push({ code, text: char });
      }
      return runs.map((run) => `${run.code}${run.text}${RESET}`).join("");
    })
    .join("");
}

// The agent's name, where it is named (the welcome row, the cost breakdown).
export const AGENT_LABEL = "mu";
