// The fullscreen surface: mu's conversation on the alternate screen, drawn from the
// app's state (App.fullscreenFrame) with the screen engine (D106). The app keeps every
// state machine and key binding; this view lays the parts out (conversation pane,
// composer box, status line, floating menus and windows) and adds the mouse.

import type { CheckpointDiffFile } from "@mu-agent/core";
import {
  BLOCK_CURSOR_ON,
  type CellStyle,
  clipboardSequence,
  type Editor,
  type Frame,
  graphemes,
  graphemeWidth,
  type InputEvent,
  type Key,
  mix,
  type Rect,
  RowsSelection,
  renderMarkdown,
  resetPalette,
  type ScreenBuffer,
  ScreenRenderer,
  type ScrollItem,
  ScrollView,
  type SelectItem,
  SOFT_WRAP,
  SOFT_WRAP_SPACE,
  scrollbarThumb,
  setPalette,
  setRichMarkdown,
  setSoftWrapMarks,
  stringWidth,
  type Terminal,
  terminalBackground,
  truncateToWidth,
  withoutSoftWrapMarks,
  wrapText,
} from "@mu-agent/tui";
import type { App, FullscreenFrame } from "./app.ts";
import { APPROVAL_OPTIONS } from "./components.ts";
import { DiffReview, type ReviewSource } from "./diff-review.ts";
import { IMAGE_CELL, KittyImages, kittyPlaceholdersSupported, setInlineImages } from "./images.ts";
import {
  type ColorDepth,
  paletteName,
  type RGB,
  setPlainUserText,
  stripAnsi,
  styleText,
} from "./style.ts";
import {
  type ArtCell,
  type ArtColors,
  handsRows,
  LARGE_MARK,
  MARK,
  markCells,
  markLit,
  WELCOME_DONE,
  WelcomeArt,
} from "./welcome-art.ts";

// Rows a wheel notch scrolls: fewer on a short pane, so a notch never skips much of it.
const wheelRows = (height: number) => (height < 16 ? 1 : height < 30 ? 2 : 3);
const DRAFT_MIN = 3;
const DRAFT_MAX = 8;
// The welcome picture: frames a second while it opens, and the least room it needs.
const WELCOME_FRAME_MS = 1000 / 30;
const HANDS_MIN_ROWS = 8;
const HANDS_MIN_WIDTH = 60;
const RECENT_MAX = 3;
// Rows startup notices may take on the welcome screen.
const NOTICE_MAX = 6;

// ── colour ───────────────────────────────────────────────────────────────────────────

function oklch(l: number, c: number, h: number): RGB {
  const a = c * Math.cos((h * Math.PI) / 180);
  const b = c * Math.sin((h * Math.PI) / 180);
  const l_ = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m_ = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s_ = (l - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const lin = [
    4.0767416621 * l_ - 3.3077115913 * m_ + 0.2309699292 * s_,
    -1.2684380046 * l_ + 2.6097574011 * m_ - 0.3413193965 * s_,
    -0.0041960863 * l_ - 0.7034186147 * m_ + 1.707614701 * s_,
  ];
  const [r, g, bl] = lin.map((v) => {
    const x = Math.max(0, Math.min(1, v));
    return Math.round(255 * (x <= 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055));
  });
  return [r ?? 0, g ?? 0, bl ?? 0];
}

// Candidate accents for the fullscreen view, while its colour is being chosen
// (MU_ACCENT=<name>, or the preview script). Hue and chroma in OKLCH; `slot` is the
// ANSI colour below 256 colours. `mono` has no hue: the terminal's own text, brighter.
export const ACCENTS = {
  seafoam: { hue: 178, chroma: 0.13, slot: 6 },
  coral: { hue: 32, chroma: 0.14, slot: 9 },
  amber: { hue: 75, chroma: 0.13, slot: 3 },
  violet: { hue: 295, chroma: 0.13, slot: 5 },
  sky: { hue: 240, chroma: 0.11, slot: 4 },
  mono: { hue: 0, chroma: 0, slot: 7 },
} as const;
export type AccentName = keyof typeof ACCENTS;

let accentName: AccentName =
  (process.env.MU_ACCENT ?? "") in ACCENTS ? (process.env.MU_ACCENT as AccentName) : "seafoam";

// The accent's colour on the background in use.
function accentRgb(light: boolean): RGB {
  const accent = ACCENTS[accentName];
  if (accent.chroma === 0) return light ? [38, 38, 44] : [236, 238, 242];
  return oklch(light ? 0.52 : 0.8, accent.chroma, accent.hue);
}

// Rows the app draws (the `mu` label, headings) take the accent through the palette.
function applyAccentToPalette(): void {
  const ansi = (rgb: RGB) => 16 + 36 * cube(rgb[0]) + 6 * cube(rgb[1]) + cube(rgb[2]);
  const dark = accentRgb(false);
  const light = accentRgb(true);
  setPalette({
    dark: { accent: { rgb: dark, ansi256: ansi(dark) } },
    // Bright cyan disappears on a white ANSI-16 background. Use the terminal's ink.
    light: { accent: { rgb: light, ansi256: ansi(light), ansi16: "39" } },
  });
}

export function setAccent(name: AccentName): void {
  accentName = name;
  applyAccentToPalette();
}

export function currentAccent(): AccentName {
  return accentName;
}

const WELCOME_KEYS: [string, string][] = [
  ["/", "commands"],
  ["@", "files"],
  ["!", "shell"],
];

// The nearest of the 256 colours: the cube, or the grey ramp for dark and dull shades,
// where the cube's steps are too wide to shade with.
function cube256(rgb: RGB): number {
  const [r, g, b] = rgb;
  const steps = [0, 95, 135, 175, 215, 255];
  const index = 16 + 36 * cube(r) + 6 * cube(g) + cube(b);
  const off = (c: readonly number[]) =>
    (r - (c[0] as number)) ** 2 + (g - (c[1] as number)) ** 2 + (b - (c[2] as number)) ** 2;
  const grey = Math.max(0, Math.min(23, Math.round(((r + g + b) / 3 - 8) / 10)));
  const level = 8 + grey * 10;
  const nearest = [steps[cube(r)] ?? 0, steps[cube(g)] ?? 0, steps[cube(b)] ?? 0];
  return off([level, level, level]) < off(nearest) ? 232 + grey : index;
}

function cube(v: number): number {
  return v < 48 ? 0 : v < 115 ? 1 : Math.min(5, Math.floor((v - 35) / 40));
}

interface Theme {
  depth: ColorDepth;
  text: CellStyle;
  faint: CellStyle;
  frame: CellStyle;
  accent: CellStyle;
  user: CellStyle;
  link: CellStyle;
  task: CellStyle;
  mutate: CellStyle;
  ok: CellStyle;
  err: CellStyle;
  highlight: CellStyle;
  diffAdd: CellStyle;
  diffDel: CellStyle;
  // A find match that is not the current one.
  match: CellStyle;
  badge: CellStyle;
}

function makeTheme(depth: ColorDepth): Theme {
  const light = paletteName() === "light";
  const bg = terminalBackground();
  // A cell colour for an OKLCH role, or the ANSI slot below 256 colours.
  const color = (rgbValue: RGB, slot: number): number | undefined => {
    const [r, g, b] = rgbValue;
    if (depth === "truecolor") return 0x1000000 | (r << 16) | (g << 8) | b;
    if (depth === "ansi256") return 16 + 36 * cube(r) + 6 * cube(g) + cube(b);
    if (depth === "ansi16") return slot;
    return undefined;
  };
  const role = (hue: number, slot: number, bold = false): CellStyle => {
    const fg = color(oklch(light ? 0.52 : 0.8, 0.13, hue), slot);
    return { ...(fg !== undefined ? { fg } : {}), ...(bold ? { bold: true } : {}) };
  };
  const accentFg =
    light && depth === "ansi16" ? undefined : color(accentRgb(light), ACCENTS[accentName].slot);
  const accent: CellStyle = accentFg !== undefined ? { fg: accentFg } : {};
  const ink = bg ? color(bg, 0) : light ? color([255, 255, 255], 15) : color([20, 20, 24], 0);
  // The selected row: a gold bar. On light backgrounds a pale one under dark text, so
  // the text keeps its contrast (white on gold reads at about 2.5:1).
  const gold = color(oklch(light ? 0.9 : 0.8, light ? 0.08 : 0.11, 82), 3);
  const goldInk = light ? color([24, 24, 27], 0) : ink;
  const highlight: CellStyle =
    depth === "none" || gold === undefined || goldInk === undefined
      ? { inverse: true }
      : { bg: gold, fg: goldInk };
  // Secondary text in a colour of its own: the terminal's dim attribute blends toward
  // the background and leaves text unreadable on light ones. 5.6:1 on white; 6:1 on
  // near-black.
  const muted = color(light ? [95, 101, 114] : [142, 147, 158], 8);
  const tint = color(oklch(light ? 0.93 : 0.36, light ? 0.06 : 0.07, 82), 3);
  const paper = bg ?? (light ? [255, 255, 255] : [20, 20, 24]);
  const diffBg = (hue: RGB, amount: number, index: number): CellStyle => {
    // Near black, rounding a blend to the 256-color cube can lose the hue entirely.
    if (depth === "ansi256") return { bg: index };
    if (depth !== "truecolor") return {};
    const cell = color(mix(paper, hue, amount), 0);
    return cell === undefined ? {} : { bg: cell };
  };
  return {
    depth,
    text: {},
    faint: muted === undefined || depth === "ansi16" ? { dim: true } : { fg: muted },
    frame:
      depth === "none" ? {} : { fg: color(light ? [60, 60, 70] : [225, 228, 232], light ? 0 : 7) },
    accent,
    user: role(205, 5),
    link: role(250, 4),
    task: role(318, 5),
    mutate: role(62, 3),
    ok: role(148, 2),
    err: role(25, 1),
    highlight,
    diffAdd: light ? diffBg([0, 240, 100], 0.3, 157) : diffBg([0, 255, 95], 0.3, 22),
    diffDel: light ? diffBg([255, 15, 35], 0.26, 217) : diffBg([255, 20, 50], 0.36, 52),
    // Other matches: a pale tint under the text, so they read as found but not chosen.
    match:
      depth === "none" || depth === "ansi16" || tint === undefined
        ? { underline: true }
        : { bg: tint, underline: true },
    badge: { inverse: true },
  };
}

// ── surface ──────────────────────────────────────────────────────────────────────────

interface MatchingRow {
  id: string;
  item: number;
  row: number;
  first: number;
  text: string;
}

// A search belongs to one layout. Only the query changes as the user types, so keep
// the plain text until the width or transcript changes, or the user closes find.
class PaneSearch {
  private text: { rows: string[]; revealed?: string }[] = [];
  private next = 0;
  private needle = "";
  readonly matches: MatchingRow[] = [];
  readonly byRow = new Map<string, MatchingRow>();
  readonly closed: number[] = [];

  constructor(readonly transcript: FullscreenFrame["transcript"]) {}

  // Yield between batches so scrolling, editing the query and Escape remain responsive.
  scan(query: string, includeClosed: boolean): boolean {
    const needle = query.toLowerCase();
    if (this.needle !== needle) {
      this.needle = needle;
      this.matches.length = 0;
      this.closed.length = 0;
      this.byRow.clear();
      this.next = 0;
    }
    if (!needle) return true;
    const t = this.transcript;
    const deadline = performance.now() + 6;
    const end = Math.min(this.next + 2048, t.ids.length);
    while (this.next < end) {
      const item = this.next++;
      const id = t.ids[item] as string;
      this.text[item] ??= { rows: t.render(item).map((line) => stripAnsi(line)) };
      const entry = this.text[item];
      const before = this.matches.length;
      for (const [row, text] of entry.rows.entries()) {
        const lower = text.toLowerCase();
        let at = lower.indexOf(needle);
        if (at < 0) continue;
        const hit = { id, item, row, text, first: this.matches.length };
        this.byRow.set(`${id}:${row}`, hit);
        while (at >= 0) {
          this.matches.push(hit);
          at = lower.indexOf(needle, at + needle.length);
        }
      }
      if (includeClosed && before === this.matches.length) {
        entry.revealed ??= t.revealed(item);
        if (entry.revealed.includes(needle)) this.closed.push(item);
      }
      if (performance.now() >= deadline) break;
    }
    return this.next === t.ids.length;
  }
}

// What a copy came to: on the clipboard (a system tool confirmed it), sent to the
// terminal (OSC 52 or tmux; it may refuse without saying), or not copied.
export type CopyResult = { ok: true; via: "system" | "terminal" } | { ok: false; reason: string };

// What the CLI lends the surface: running a command (the status line's facts), the
// clipboard, and the system's opener for links (ctrl+click or alt+click).
export interface SurfaceHooks {
  runCommand?: (text: string) => void;
  // Without one, only the terminal is asked (OSC 52).
  copy?: (text: string) => Promise<CopyResult>;
  // "remote" when a browser would open on another machine (SSH): the link is copied.
  openLink?: (url: string) => "opened" | "remote" | "failed";
  // Plays the welcome picture once; without it the finished picture shows.
  animateWelcome?: boolean;
  resumeSession?: (id: string) => void;
}

// An earlier session offered on the welcome screen.
export interface RecentSession {
  id: string;
  title: string;
  usedAt: number;
}

// How long ago, in the largest whole unit.
export function timeAgo(then: number, now: number): string {
  const minutes = Math.floor(Math.max(0, now - then) / 60_000);
  const count = (n: number, unit: string) => `${n} ${unit}${n === 1 ? "" : "s"} ago`;
  if (minutes < 1) return "just now";
  if (minutes < 60) return count(minutes, "minute");
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return count(hours, "hour");
  const days = Math.floor(hours / 24);
  if (days < 14) return count(days, "day");
  if (days < 60) return count(Math.floor(days / 7), "week");
  if (days < 365) return count(Math.floor(days / 30), "month");
  return count(Math.floor(days / 365), "year");
}

interface Point {
  id: string;
  row: number;
  col: number;
}

// Takes the place of the inline renderer: the CLI calls the same methods, and every
// paint reads the app directly instead of the inline frame.
// The selected item's detail, wrapped to the menu: at most three rows.
function detailRows(item: SelectItem | undefined, width: number): string[] {
  if (!item?.detail || width < 8) return [];
  const rows = wrapText(item.detail, width).map(withoutSoftWrapMarks);
  return rows.length <= 3
    ? rows
    : [...rows.slice(0, 2), truncateToWidth(rows.slice(2).join(" "), width)];
}

// A composer as last painted, for the mouse and its selection.
interface Draft {
  editor: Editor;
  // Every row the editor drew, the first one on screen and where they are.
  rows: readonly string[];
  top: number;
  rect: Rect;
  // Characters that open the draft but are not shown (the `!` of shell mode).
  hidden: number;
}

// A drag in a composer: the editor and the character it started on.
interface DraftDrag {
  editor: Editor;
  start: { from: number; to: number };
}

class ConversationPane extends ScrollView {
  allOpen = false;
  leftAt: { items: number; live: number } | undefined;
  tracked: { ids: readonly string[]; count: number } | undefined;
}

export class FullscreenSurface {
  private screen: ScreenRenderer;
  private theme: Theme;
  private mainView = new ConversationPane({ rest: "bottom" });
  private subagent: ReturnType<App["conversation"]>;
  private view = this.mainView;
  private versions = new WeakMap<readonly string[], number>();
  private nextVersion = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private finished = false;
  private started = false;
  private state: FullscreenFrame | undefined;
  private paneRect: Rect = { x: 0, y: 0, width: 0, height: 0 };
  private composerRect: Rect = { x: 0, y: 0, width: 0, height: 0 };
  private menuRect: Rect | undefined;
  private menuTop = 0;
  // The selected item's preview scrolls on its own; it starts at the top for each item.
  private preview: { of: unknown; scroll: number; max: number; rect: Rect } | undefined;
  private menuHeight: number | undefined;
  private menuWidth: number | undefined;
  private sideScroll = 0;
  private live: readonly string[] = [];
  private lastPaneRect: Rect | undefined;
  private info:
    | {
        title: string;
        render: (width: number) => string[];
        keys: string;
        onKey?: (name: string) => boolean;
        onClose?: () => void;
        scroll: number;
      }
    | undefined;
  // The /diff window; hidden, it keeps the messages not sent yet and its place.
  private review: DiffReview | undefined;
  private sideMax = 0;
  // What a drag is selecting: the pane, rows a float draws, or a composer's draft.
  // The row a click just opened or closed, kept in view once its new rows are laid out.
  private clicked: { id: string; row: number } | undefined;
  private dragging: "pane" | RowsSelection | DraftDrag | undefined;
  // The composers on screen, how far each has scrolled and what the caret was at then.
  private drafts: Draft[] = [];
  private draftTops = new WeakMap<Editor, { top: number; at: string }>();
  // Selectable rows of the floats on screen, by float; a float not painted loses its own.
  private floatRows = new Map<string, RowsSelection>();
  private floatsSeen = new Set<string>();
  // Where the approval's options were drawn, for clicks on them.
  private approvalButtons: { x: number; y: number; width: number; index: number }[] = [];
  private pressedAt: { x: number; y: number; time: number; count: number } | undefined;
  private notice: { text: string; until: number } | undefined;
  // Find in the conversation (ctrl+f): matches in the pane's rows, the current one, and
  // the query whose collapsed matches were already opened.
  private find:
    | {
        query: string;
        search?: PaneSearch;
        current: number;
        searching: boolean;
        steps: number[];
        opened: boolean;
        // What find opened to show matches, by item, put back as it was when find closes
        // or moves to another query; an item the user opens or closes meanwhile stays.
        restores: Map<number, () => void>;
      }
    | undefined;
  // Find in a subagent or shell window: matches in its rows (row index, display column).
  private winFind:
    | {
        query: string;
        current: number;
        rows: readonly string[] | undefined;
        matches: { row: number; col: number; width: number }[];
      }
    | undefined;
  // Where the window's rows were drawn last: the rect, the first row shown and the total.
  private winBody: { rect: Rect; top: number; total: number } | undefined;
  // False while the terminal reports it has lost focus: animation waits (only terminals
  // that report focus ever say so).
  focused = true;
  private images: KittyImages | undefined;
  // The welcome picture, made when first drawn. `openedAt` is when it began to play, its
  // timer runs only until it is finished, and it plays once.
  private art: WelcomeArt | undefined;
  private openedAt: number | undefined;
  private openTimer: ReturnType<typeof setInterval> | undefined;
  private opened = false;
  private recent: readonly RecentSession[] = [];
  // The recent session Tab selected, and where each was drawn for clicks.
  private recentAt: number | undefined;
  private recentRows: { y: number; x: number; width: number; id: string }[] = [];

  constructor(
    private terminal: Terminal,
    private app: () => App,
    private depth: ColorDepth,
    private throttleMs = 16,
    private hooks: SurfaceHooks = {},
  ) {
    this.screen = new ScreenRenderer(terminal, throttleMs);
    this.theme = makeTheme(depth);
    // Rows become cells here, so wraps can mark themselves for copying (see wrap.ts).
    setSoftWrapMarks(true);
    setPlainUserText(true);
    setRichMarkdown(true);
    applyAccentToPalette();
    // Images draw as cells where the terminal supports kitty's placeholders.
    if (depth === "truecolor" && kittyPlaceholdersSupported(process.env)) {
      this.images = new KittyImages(process.env.TMUX !== undefined);
      setInlineImages(this.images);
    }
    // Secondary text takes a colour on dark backgrounds too, as the theme's faint does.
    setPalette({ dark: { muted: { color: { rgb: [142, 147, 158], ansi256: 246 }, ansi16: "2" } } });
  }

  // The theme follows the terminal's background, which is detected after start-up.
  private themeKey = "";
  private refreshTheme(): void {
    const key = `${paletteName()}:${terminalBackground()?.join(",") ?? ""}:${accentName}`;
    if (key === this.themeKey) return;
    this.themeKey = key;
    this.theme = makeTheme(this.depth);
  }

  // ── renderer interface used by the CLI ──

  render(_frame?: unknown): void {
    this.requestRender();
  }

  requestRender(_produce?: unknown): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.paint();
    }, this.throttleMs);
  }

  renderNow(_frame?: unknown): void {
    this.cancel();
    this.paint();
  }

  clear(): void {
    this.cancel();
    this.mainView = new ConversationPane({ rest: "bottom" });
    this.subagent = undefined;
    this.view = this.mainView;
    this.screen.invalidate();
  }

  // Draws every cell again on the next paint (after a suspend, when the shell used the
  // terminal).
  repaintAll(): void {
    this.screen.invalidate();
    this.renderNow();
  }

  get lineCount(): number {
    // Exact counts are for explicit callers only. Painting uses scroll estimates.
    const t = this.state?.transcript;
    return t ? t.ids.reduce((n, _, i) => n + t.render(i).length, 0) : 0;
  }

  stop(): void {
    this.cancel();
    this.settleWelcome();
  }

  // Earlier sessions to offer on the welcome screen, newest first.
  setRecentSessions(sessions: readonly RecentSession[]): void {
    this.recent = sessions.slice(0, RECENT_MAX);
    this.recentAt = undefined;
    if (this.state?.welcome) this.requestRender();
  }

  // Leaves the alternate screen; `after` (the resume hint) lands on the main screen.
  finish(after = ""): void {
    this.cancel();
    this.finished = true;
    this.settleWelcome();
    if (this.images) {
      if (this.started) this.terminal.write(this.images.release());
      setInlineImages(undefined);
      this.images = undefined;
    }
    setSoftWrapMarks(false);
    setPlainUserText(false);
    setRichMarkdown(false);
    resetPalette();
    if (this.started) this.screen.stop(after);
    else if (after) this.terminal.write(after);
    this.started = false;
  }

  private cancel(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  // ── painting ──

  private paint(): void {
    this.refreshTheme();
    const app = this.app();
    const width = this.terminal.columns;
    const height = this.terminal.rows;
    // The pane leaves the last column to the scrollbar.
    app.setSize(Math.max(20, width - 1), height);
    // A notice's timer can fire after the exit; painting would take the terminal back.
    if (this.finished) return;
    if (!this.started) {
      this.started = true;
      this.screen.start();
    }
    const kind = app.openWindowKind;
    const windowWidth = Math.max(30, Math.floor(width * (kind === "shell" ? 0.8 : 0.86)) - 4);
    const windowHeight = Math.max(8, Math.floor(height * (kind === "shell" ? 0.75 : 0.85)) - 2);
    const composerWidth = app.activeConversation === "side" ? this.sideWidth(width) : width;
    // Folding takes rows from above the answer: only while the reader follows the newest
    // one, and never from under a selection or a search.
    if (
      kind !== "subagent" &&
      this.mainView.atBottom &&
      !this.mainView.selection &&
      !this.dragging &&
      !this.find
    )
      app.foldFinishedTurns();
    const state = app.fullscreenFrame({
      composerWidth: Math.max(6, composerWidth - 6),
      floatWidth: Math.max(30, Math.min(width - 8, 96)),
      windowWidth: kind ? windowWidth : Math.max(30, Math.floor(width * 0.75) - 4),
      windowHeight: kind ? windowHeight : Math.max(8, height - 8),
    });
    this.state = state;
    const subagent = app.conversation("subagent");
    if (subagent !== this.subagent) {
      this.subagent = subagent;
      this.view = subagent ? new ConversationPane({ rest: "bottom" }) : this.mainView;
      this.closeFind();
      this.winFind = undefined;
      this.lastPaneRect = undefined;
    }
    if (this.find && this.prepareFind(state)) {
      // Opening matches changes the layout. Read it once more before drawing.
      this.paint();
      return;
    }
    this.floatsSeen.clear();
    this.drafts = [];
    this.screen.paint((frame) => {
      this.draw(frame, state);
      // Visible items register images during layout, before their cells are emitted.
      const images = this.images?.takeTransmissions();
      if (images) this.terminal.write(images);
    });
    for (const id of this.floatRows.keys()) if (!this.floatsSeen.has(id)) this.floatRows.delete(id);
  }

  // Records rows a float drew (from `top`, `count` of them, at the rect's top-left) so
  // they can be selected, and paints the selection over them.
  private selectable(
    id: string,
    b: ScreenBuffer,
    rect: Rect,
    rows: readonly string[],
    top: number,
    count: number,
  ): void {
    let rowsSel = this.floatRows.get(id);
    if (!rowsSel) {
      rowsSel = new RowsSelection();
      this.floatRows.set(id, rowsSel);
    }
    this.floatsSeen.add(id);
    rowsSel.painted(rect, rows, top, count);
    rowsSel.paint(b);
  }

  private span(text: string, style: CellStyle): { text: string; style: number } {
    return { text, style: this.screen.style(style) };
  }

  private ansi(buffer: ScreenBuffer, x: number, y: number, line: string, base = 0): number {
    return buffer.spans(x, y, this.screen.ansi.get(line, base));
  }

  private draw(f: Frame, s: FullscreenFrame): void {
    const { width, height } = f.buffer;
    const b = f.buffer;
    const draft = Math.max(DRAFT_MIN, Math.min(DRAFT_MAX, s.composer.rows.length));
    const statusY = height - 1;
    const boxHeight = draft + 2;
    const boxY = Math.max(0, statusY - boxHeight);
    const heldY = s.held ? boxY - 1 : boxY;
    this.composerRect = { x: 1, y: boxY, width: Math.max(10, width - 2), height: boxHeight };
    this.paneRect = { x: 0, y: 0, width: Math.max(1, width - 1), height: Math.max(1, heldY) };

    // A menu covers the welcome; its hints would show around a narrow one.
    this.recentRows = [];
    if (s.welcome && !s.menu) {
      const rows = this.drawNotices(b, this.paneRect, s.notices);
      const height = Math.max(1, this.paneRect.height - (rows > 0 ? rows + 1 : 0));
      this.drawWelcome(f, { ...this.paneRect, height }, s);
    } else {
      if (!s.welcome) this.leaveWelcome();
      this.drawPane(f, s);
      if (this.find) this.drawMatches(f);
    }

    if (s.held)
      b.text(3, heldY, truncateToWidth(s.held, width - 4), this.screen.style(this.theme.faint));
    if (this.find && !s.side) this.drawFindBar(f, this.composerRect);
    else this.drawComposer(f, s, this.composerRect, !s.side);
    this.drawStatus(f, s, statusY);

    this.menuRect = undefined;
    if (!s.menu?.items[s.menu.selected]?.preview) this.preview = undefined;
    if (!s.menu) {
      this.menuHeight = undefined;
      this.menuWidth = undefined;
    }
    if (!s.side) this.sideScroll = 0;
    if (s.side) this.drawSide(f, s);
    if (s.menu) this.drawMenu(f, s.menu);
    if (s.prompt) this.drawPrompt(f, s.prompt);
    if (s.tasks) this.drawTasks(f, s.tasks.rows);
    if (s.window) this.drawWindow(f, s.window);
    if (this.review?.visible) this.review.draw(f, { x: 0, y: 0, width, height: height - 1 });
    if (this.info) this.drawInfo(f, this.info);
    if (s.approval) this.drawApproval(f, s.approval.rows);
    this.drawJump(f, s);
    this.drawBadge(f);
  }

  private version(rows: readonly string[]): number {
    let v = this.versions.get(rows);
    if (v === undefined) {
      v = this.nextVersion++;
      this.versions.set(rows, v);
    }
    return v;
  }

  private drawPane(f: Frame, s: FullscreenFrame): void {
    const t = s.transcript;
    // The item list changes only with the transcript; the live rows are one item at the
    // end that reads them as they are now.
    this.live = s.live;
    const tracked = this.view.tracked;
    const from = tracked?.ids === t.ids ? tracked.count : 0;
    if (tracked?.ids !== t.ids || from !== t.ids.length) {
      const version = this.version(t.ids);
      const items: ScrollItem[] = [];
      for (let i = from; i < t.ids.length; i++) {
        items.push({
          id: t.ids[i] as string,
          version,
          render: () => this.state?.transcript.render(i) ?? [],
        });
      }
      const surface = this;
      items.push({
        id: "live",
        get version() {
          return surface.version(surface.live);
        },
        render: () => surface.live,
      });
      this.view.tracked = { ids: t.ids, count: t.ids.length };
      this.view.replaceTail(from, items);
    }
    if (this.find?.steps.length) this.findStep();
    if (this.clicked) this.view.reveal(this.clicked.id, this.clicked.row);
    this.clicked = undefined;
    const before = this.view.paintedRows;
    const beforeTop = this.view.paintedTop;
    const sameRect = sameRect_(this.lastPaneRect, this.paneRect);
    this.view.paint(f.buffer, this.paneRect, this.screen.ansi);
    this.lastPaneRect = { ...this.paneRect };
    // Content that moved by whole rows is shifted on the terminal, not rewritten.
    // Short content rests at the bottom, so its first row moves up as it grows.
    const shift = sameRect ? rowShift(before, this.view.paintedRows) : undefined;
    const delta = shift === undefined ? 0 : shift + beforeTop - this.view.paintedTop;
    if (delta !== 0)
      f.scroll = {
        top: this.paneRect.y,
        bottom: this.paneRect.y + this.paneRect.height - 1,
        delta,
      };
    f.region(this.paneRect, "pane");
    this.drawScrollbar(f.buffer, this.view.metrics());
  }

  // Returns true only when this step opened items and needs a fresh frame.
  private prepareFind(s: FullscreenFrame): boolean {
    const find = this.find;
    if (!find || !find.query) return false;
    if (find.search?.transcript !== s.transcript) find.search = new PaneSearch(s.transcript);
    const search = find.search;
    find.searching = !search.scan(find.query, !find.opened);
    if (find.searching) {
      // Use the normal cancellable render timer, without a frame's delay per chunk.
      if (!this.timer) this.timer = setTimeout(() => this.renderNow(), 0);
      return false;
    }
    find.current = Math.min(find.current, search.matches.length - 1);
    if (find.steps.length && !find.opened) {
      find.opened = true;
      const source = s.subagent ? "subagent" : "main";
      for (const index of search.closed) {
        const restore = this.app().expandItem(index, source);
        if (restore) find.restores.set(index, restore);
      }
      return find.restores.size > 0;
    }
    return false;
  }

  private drawMatches(f: Frame): void {
    const find = this.find;
    const search = find?.search;
    if (!find?.query || !search?.matches.length) return;
    const needle = find.query.toLowerCase();
    const b = f.buffer;
    const all = this.screen.style(this.theme.match);
    const current = this.screen.style(this.theme.highlight);
    this.view.paintedRows.forEach(({ id, row }, y) => {
      const hit = search.byRow.get(`${id}:${row}`);
      if (!hit) return;
      const lower = hit.text.toLowerCase();
      let i = hit.first;
      for (
        let at = lower.indexOf(needle);
        at >= 0;
        at = lower.indexOf(needle, at + needle.length)
      ) {
        const style = i++ === find.current ? current : all;
        const x0 = this.paneRect.x + stringWidth(hit.text.slice(0, at));
        const width = Math.max(1, stringWidth(hit.text.slice(at, at + needle.length)));
        for (let x = x0; x < x0 + width && x < this.paneRect.x + this.paneRect.width; x++)
          b.styles[(this.view.paintedTop + y) * b.width + x] = style;
      }
    });
  }

  private drawFindBar(f: Frame, r: Rect): void {
    const find = this.find;
    if (!find) return;
    const t = this.theme;
    const total = find.search?.matches.length ?? 0;
    const closed = find.opened ? 0 : (find.search?.closed.length ?? 0);
    const inClosed =
      closed > 0 ? ` · ${closed} closed item${closed === 1 ? "" : "s"} match, enter opens` : "";
    const count = !find.query
      ? "type to find"
      : find.searching
        ? "searching…"
        : total === 0 && closed === 0
          ? "no matches"
          : `${find.current < 0 ? (total > 0 ? `${total} shown` : "") : `${find.current + 1} of ${total}`}${inClosed}`.replace(
              /^ · /,
              "",
            );
    const box = { ...r, y: r.y + r.height - 3, height: 3 };
    f.buffer.fill(r);
    this.frame(f.buffer, box, t.frame, {
      topLeft: styleText("find", { accent: true, bold: true }, t.depth),
      topRight: styleText(count, { dim: true }, t.depth),
      bottomLeft: styleText("enter/↑ older · ↓ newer · esc close", { dim: true }, t.depth),
    });
    const x = f.buffer.text(
      box.x + 2,
      box.y + 1,
      truncateToWidth(find.query, box.width - 6),
      this.screen.style(t.text),
    );
    f.cursor = { x, y: box.y + 1 };
    f.buffer.text(x, box.y + 1, " ", this.screen.style({ inverse: true }));
    f.region(r, "composer");
  }

  private findStep(): void {
    const find = this.find;
    if (!find?.search || find.searching) return;
    const steps = find.steps;
    find.steps = [];
    const matches = find.search.matches;
    if (matches.length === 0) return;
    if (find.current < 0) {
      // Start from the bottom of the view: the newest match above it.
      const painted = this.view.paintedRows;
      const last = painted.at(-1);
      const ids = this.state?.transcript.ids ?? [];
      const bottom = last && last.id !== "live" ? ids.indexOf(last.id) : ids.length;
      let lo = 0;
      let hi = matches.length;
      while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2);
        const m = matches[mid] as MatchingRow;
        if (m.item < bottom || (m.item === bottom && m.row <= (last?.row ?? 0))) lo = mid + 1;
        else hi = mid;
      }
      find.current = lo ? lo - 1 : matches.length - 1;
      steps.shift();
    }
    for (const delta of steps)
      find.current = (find.current + delta + matches.length) % matches.length;
    const match = matches[find.current];
    if (match) this.view.revealRow(match.id, match.row);
  }

  // Closes what find opened, newest first, so nested state unwinds in order.
  private restoreFound(): void {
    const find = this.find;
    if (!find) return;
    for (const restore of [...find.restores.values()].reverse()) restore();
    find.restores.clear();
  }

  private closeFind(): void {
    this.restoreFound();
    this.find = undefined;
  }

  private findKey(k: Extract<InputEvent, { type: "key" }>["key"]): boolean {
    const find = this.find;
    if (!find) return false;
    if (k.name === "escape" || (k.ctrl && k.name === "c")) {
      this.closeFind();
    } else if (k.name === "return" || k.name === "up") {
      if (find.query) find.steps.push(-1);
    } else if (k.name === "down") {
      if (find.query) find.steps.push(1);
    } else if (k.name === "backspace") {
      find.query = [...find.query].slice(0, -1).join("");
      this.resetFind();
    } else if (k.ctrl && k.name === "u") {
      find.query = "";
      this.resetFind();
    } else if (k.text && !k.ctrl && !k.alt) {
      find.query += k.text;
      this.resetFind();
    } else if (k.ctrl && k.name === "f") {
      this.closeFind();
    } else if (k.ctrl && k.name === "end") {
      return this.toLatest();
    }
    this.requestRender();
    return true;
  }

  private resetFind(): void {
    if (!this.find) return;
    this.restoreFound();
    this.find.opened = false;
    this.find.steps = [];
    this.find.searching = false;
    this.find.current = -1;
  }

  private drawScrollbar(b: ScreenBuffer, m: { total: number; top: number; height: number }): void {
    const x = this.paneRect.x + this.paneRect.width;
    if (m.total <= m.height) return;
    const thumb = scrollbarThumb(m.total, m.top, m.height, this.paneRect.height);
    const on = this.screen.style(this.theme.accent);
    const off = this.screen.style(this.theme.faint);
    for (let y = 0; y < this.paneRect.height; y++) {
      const inThumb = y >= thumb.start && y < thumb.start + thumb.size;
      b.text(x, y, inThumb ? "┃" : "│", inThumb ? on : off);
    }
  }

  // Seconds into the opening picture; starts it the first time the welcome is drawn.
  private welcomeTime(): number {
    if (!this.opened) {
      this.opened = true;
      if (this.hooks.animateWelcome) {
        this.openedAt = performance.now();
        this.openTimer = setInterval(() => {
          if (this.welcomeTime() >= WELCOME_DONE) this.settleWelcome();
          // Out of focus nobody watches; the clock runs on.
          if (this.focused || this.openedAt === undefined) this.renderNow();
        }, WELCOME_FRAME_MS);
      }
    }
    if (this.openedAt === undefined) return WELCOME_DONE;
    return (performance.now() - this.openedAt) / 1000;
  }

  private settleWelcome(): void {
    if (this.openTimer) clearInterval(this.openTimer);
    this.openTimer = undefined;
    this.openedAt = undefined;
  }

  private leaveWelcome(): void {
    this.settleWelcome();
    this.opened = true;
    this.art = undefined;
    this.recentAt = undefined;
  }

  private artColors(): ArtColors {
    const light = paletteName() === "light";
    const { hue, chroma } = ACCENTS[accentName];
    return {
      paper: terminalBackground() ?? (light ? [255, 255, 255] : [20, 20, 24]),
      light,
      you: light ? oklch(0.55, 0.12, 62) : oklch(0.83, 0.1, 62),
      mu: oklch(light ? 0.5 : 0.84, chroma, hue),
      flash: light ? [10, 60, 56] : [255, 255, 250],
      mark: accentRgb(light),
    };
  }

  private drawCells(
    b: ScreenBuffer,
    x: number,
    y: number,
    cells: readonly ArtCell[],
    bold = false,
  ) {
    const { depth, accent, mutate } = this.theme;
    for (const cell of cells) {
      // Steps of five: near shades share a style.
      const [r, g, bl] = cell.color.map((v) =>
        Math.max(0, Math.min(255, Math.round(v / 5) * 5)),
      ) as unknown as RGB;
      const style: CellStyle =
        depth === "truecolor"
          ? { fg: 0x1000000 | (r << 16) | (g << 8) | bl }
          : depth === "ansi256"
            ? { fg: cube256([r, g, bl]) }
            : cell.side === "mu"
              ? accent
              : mutate;
      b.text(x + cell.x, y + cell.y, cell.ch, this.screen.style(bold ? { ...style, bold } : style));
    }
  }

  // The hands, the mark and version under their touch, recent sessions and the keys. A
  // shorter window takes a small mark between the hands, then drops the hands.
  // Startup notices rest on the composer under the welcome picture; returns their rows.
  // With the first message they become rows of the conversation, in full.
  private drawNotices(b: ScreenBuffer, rect: Rect, notices: readonly string[]): number {
    const width = Math.max(1, rect.width - 6);
    const rows = notices.flatMap((notice) => wrapText(notice, width).map(withoutSoftWrapMarks));
    const max = Math.max(1, Math.min(NOTICE_MAX, Math.floor(rect.height / 3)));
    const shown = rows.length > max ? rows.slice(0, max - 1) : rows;
    if (shown.length < rows.length)
      shown.push(`… ${rows.length - shown.length} more lines, shown with your first message`);
    const faint = this.screen.style(this.theme.faint);
    const top = rect.y + rect.height - shown.length;
    shown.forEach((row, i) => {
      b.text(3, top + i, truncateToWidth(row, width), faint);
    });
    return shown.length;
  }

  private drawWelcome(f: Frame, rect: Rect, s: FullscreenFrame): void {
    const b = f.buffer;
    const t = this.theme;
    const { width, height } = rect;
    const time = this.welcomeTime();
    const colors = this.artColors();
    const version = s.version ? `v${s.version}` : "";
    const faint = this.screen.style(t.faint);
    const middle = (w: number) => Math.max(0, Math.floor((width - w) / 2));

    const recent = this.hooks.resumeSession && height >= 14 ? this.recent : [];
    const below = (recent.length > 0 ? recent.length + 1 : 0) + 1;
    const room = height - below - 2;
    // The mark rises one row beside mu's lowest fingers.
    const named = LARGE_MARK.length + 1;
    const large = room - named >= 12 && width >= HANDS_MIN_WIDTH;
    const rows = Math.min(large ? room - named : room, handsRows(width));
    const hands = width >= HANDS_MIN_WIDTH && rows >= HANDS_MIN_ROWS;

    let y: number;
    if (hands) {
      const top = Math.max(0, Math.floor((room - rows - (large ? named : 0)) / 2));
      this.art ??= new WelcomeArt();
      this.drawCells(b, 0, top, this.art.hands(width, rows, time, colors));
      const mark = large ? LARGE_MARK : MARK;
      const markY = large ? top + rows - 1 : top + rows - MARK.length;
      const markWidth = stringWidth(mark[0] as string);
      this.drawCells(b, middle(markWidth), markY, markCells(mark, time, colors), true);
      if (large && markLit(time))
        b.text(middle(stringWidth(version)), markY + mark.length + 1, version, faint);
      y = markY + mark.length + (large ? 3 : 1);
    } else {
      const block = MARK.length + (version ? 2 : 0) + 1 + below;
      const top = Math.max(0, Math.floor((height - block) / 2));
      const accent = this.screen.style({ ...t.accent, bold: true });
      for (const [i, row] of MARK.entries()) b.text(middle(stringWidth(row)), top + i, row, accent);
      b.text(middle(stringWidth(version)), top + MARK.length + 1, version, faint);
      y = top + MARK.length + (version ? 3 : 1);
    }

    const w = Math.min(72, width - 4);
    const x = middle(w);
    if (recent.length > 0) {
      this.drawRecent(b, recent, { x, y, width: w, height: recent.length });
      y += recent.length + 1;
    }
    const keys: [string, string][] =
      recent.length === 0
        ? WELCOME_KEYS
        : this.recentAt === undefined
          ? [["tab", "recent sessions"], ...WELCOME_KEYS]
          : [
              ["↑↓", "select"],
              ["enter", "resume"],
              ["esc", "back"],
            ];
    const wide = (list: [string, string][]) =>
      list.reduce((n, [key, word]) => n + stringWidth(key) + 1 + stringWidth(word), 0) +
      3 * (list.length - 1);
    const shown = [...keys];
    while (shown.length > 1 && wide(shown) > w - 2) shown.pop();
    const spans = shown.flatMap(([key, word], i) => [
      this.span(key, { ...t.link, bold: true }),
      this.span(` ${word}${i < shown.length - 1 ? "   " : ""}`, t.faint),
    ]);
    b.spans(recent.length > 0 ? x + 1 : middle(wide(shown)), y, spans);
    if (hands && !large && version && wide(shown) + version.length + 4 < w)
      b.text(x + w - 1 - version.length, y, version, faint);
  }

  private drawRecent(b: ScreenBuffer, recent: readonly RecentSession[], r: Rect): void {
    const t = this.theme;
    const now = Date.now();
    recent.forEach((session, i) => {
      const y = r.y + i;
      const on = this.recentAt === i;
      if (on) b.text(r.x, y, " ".repeat(r.width), this.screen.style(t.highlight));
      const age = timeAgo(session.usedAt, now);
      const room = Math.max(8, r.width - stringWidth(age) - 5);
      const title = truncateToWidth(session.title, room);
      b.text(r.x + 1, y, title, this.screen.style(on ? t.highlight : t.text));
      b.text(
        r.x + r.width - 1 - stringWidth(age),
        y,
        age,
        this.screen.style(on ? t.highlight : t.faint),
      );
      this.recentRows.push({ x: r.x, y, width: r.width, id: session.id });
    });
  }

  // Tab goes into the recent sessions and the arrows move there; typing leaves them.
  private recentKey(k: Key, s: FullscreenFrame): boolean {
    const last = this.recentRows.length - 1;
    const idle = s.welcome && s.mode === "composing" && s.composer.empty && !s.side && !s.window;
    if (!idle || last < 0 || k.ctrl || k.alt || k.shift) {
      this.recentAt = undefined;
      return false;
    }
    const at = this.recentAt;
    if (k.name === "tab") this.recentAt = at === undefined || at >= last ? 0 : at + 1;
    else if (at === undefined) return false;
    else if (k.name === "down") this.recentAt = Math.min(last, at + 1);
    else if (k.name === "up") this.recentAt = at === 0 ? undefined : at - 1;
    else {
      this.recentAt = undefined;
      const id = this.recentRows[at]?.id;
      if (k.name === "return" && id) this.hooks.resumeSession?.(id);
      else if (k.name !== "escape") return false;
    }
    this.requestRender();
    return true;
  }

  // A rounded frame; labels sit on the edges.
  private frame(
    b: ScreenBuffer,
    r: Rect,
    style: CellStyle,
    labels: { topLeft?: string; topRight?: string; bottomLeft?: string } = {},
  ): void {
    if (r.width < 4 || r.height < 2) return;
    const s = this.screen.style(style);
    const right = r.x + r.width - 1;
    const bottom = r.y + r.height - 1;
    b.text(r.x, r.y, `╭${"─".repeat(r.width - 2)}╮`, s);
    b.text(r.x, bottom, `╰${"─".repeat(r.width - 2)}╯`, s);
    for (let y = r.y + 1; y < bottom; y++) {
      b.text(r.x, y, "│", s);
      b.text(right, y, "│", s);
    }
    const room = r.width - 6;
    if (labels.topRight && room > 4) {
      const text = ` ${truncateToWidth(labels.topRight, room)} `;
      this.ansi(b, right - 1 - stringWidth(text), r.y, text);
    }
    if (labels.topLeft && room > 4) {
      const text = ` ${truncateToWidth(labels.topLeft, labels.topRight ? Math.floor(room / 2) : room)} `;
      this.ansi(b, r.x + 2, r.y, text);
    }
    if (labels.bottomLeft && room > 4) {
      const text = ` ${truncateToWidth(labels.bottomLeft, room)} `;
      this.ansi(b, r.x + 2, bottom, text);
    }
  }

  private sideWidth(width: number): number {
    return Math.min(width, Math.max(40, Math.floor(width * 0.75)));
  }

  private drawComposer(f: Frame, s: FullscreenFrame, r: Rect, active: boolean): void {
    const depth = this.theme.depth;
    // The palette edits its own query line; the draft under it would only repeat it.
    const palette = s.menu?.kind === "commands";
    const focused =
      active && s.composer.focused && s.menu?.kind !== "picker" && !palette && !s.prompt;
    const tone =
      s.composer.titleTone === "recall"
        ? { recall: true }
        : s.composer.titleTone === "counsel"
          ? { counsel: true }
          : { accent: true };
    const title =
      active && s.composer.title
        ? `${styleText(s.composer.title, { ...tone, bold: true }, depth)}${
            s.composer.titleMeta ? styleText(` ${s.composer.titleMeta}`, { dim: true }, depth) : ""
          }`
        : undefined;
    this.editorBox(f, r, active && !palette ? s.composer.rows : [], focused, {
      topRight: styleText(
        `${s.facts.model}${s.facts.thinking ? ` · ${s.facts.thinking}` : ""}`,
        { dim: !focused },
        depth,
      ),
      ...(title ? { topLeft: title } : {}),
      bottomLeft: styleText(s.facts.cwd, { dim: true }, depth),
      editor: this.app().editor,
      hidden: s.composer.title === "shell" ? 1 : 0,
    });
    if (s.composer.empty && focused && s.welcome)
      f.buffer.text(r.x + 5, r.y + 1, "ask mu anything", this.screen.style(this.theme.faint));
    f.region(r, "composer");
  }

  // A rounded box holding editor rows; the caret row stays in view.
  private editorBox(
    f: Frame,
    r: Rect,
    rows: readonly string[],
    focused: boolean,
    labels: {
      topLeft?: string;
      topRight?: string;
      bottomLeft?: string;
      editor?: Editor | undefined;
      hidden?: number;
    },
  ): void {
    const b = f.buffer;
    b.fill(r);
    this.frame(b, r, focused ? this.theme.frame : this.theme.faint, labels);
    const inner = { x: r.x + 2, y: r.y + 1, width: r.width - 4, height: r.height - 2 };
    const caretRow = rows.findIndex((row) => row.includes(BLOCK_CURSOR_ON));
    // Scroll only as far as keeps the caret in view, so a click or drag never moves the
    // rows under the pointer. The wheel may leave it behind until it moves or the draft
    // or the box changes.
    const editor = rows.length > 0 ? labels.editor : undefined;
    const last = editor && this.draftTops.get(editor);
    const at = editor
      ? `${editor.offset}:${editor.text.length}:${rows.length}:${inner.width}x${inner.height}`
      : "";
    let start = last?.top ?? 0;
    if (caretRow >= 0 && last?.at !== at)
      start = Math.min(caretRow, Math.max(start, caretRow - inner.height + 1));
    start = Math.max(0, Math.min(rows.length - inner.height, start));
    b.pushClip(inner);
    rows.slice(start, start + inner.height).forEach((row, i) => {
      this.ansi(b, inner.x, inner.y + i, row);
    });
    b.popClip();
    if (editor) {
      this.draftTops.set(editor, { top: start, at });
      // A draft taller than the box shows where it is on the box's right edge.
      if (rows.length > inner.height) {
        const thumb = scrollbarThumb(rows.length, start, inner.height, inner.height);
        for (let i = 0; i < thumb.size; i++)
          b.text(
            r.x + r.width - 1,
            inner.y + thumb.start + i,
            "┃",
            this.screen.style(this.theme.accent),
          );
      }
      const draft = { editor, rows, top: start, rect: inner, hidden: labels.hidden ?? 0 };
      this.drafts.push(draft);
      this.paintDraftSelection(b, draft);
    }
    if (focused && caretRow >= start && caretRow < start + inner.height) {
      const row = rows[caretRow] ?? "";
      f.cursor = {
        x: inner.x + stringWidth(row.slice(0, row.indexOf(BLOCK_CURSOR_ON))),
        y: inner.y + caretRow - start,
      };
    }
  }

  // Rows ending `scroll` rows above the last; returns the largest useful scroll.
  private body(
    b: ScreenBuffer,
    r: Rect,
    rows: readonly string[],
    scroll: number,
    id?: string,
  ): number {
    const max = Math.max(0, rows.length - r.height);
    const up = Math.min(scroll, max);
    const end = rows.length - up;
    const top = Math.max(0, end - r.height);
    b.pushClip(r);
    rows.slice(top, end).forEach((row, i) => {
      this.ansi(b, r.x, r.y + i, row);
    });
    if (id) this.selectable(id, b, r, rows, top, end - top);
    b.popClip();
    if (up > 0) {
      const badge = ` ↓ ${up} newer rows `;
      b.text(
        r.x + r.width - stringWidth(badge),
        r.y + r.height - 1,
        badge,
        this.screen.style(this.theme.badge),
      );
    }
    return max;
  }

  private drawStatus(f: Frame, s: FullscreenFrame, y: number): void {
    const b = f.buffer;
    if (s.subagent) {
      b.pushClip({ x: 2, y, width: Math.max(0, b.width - 4), height: 1 });
      this.ansi(b, 2, y, s.status);
      b.popClip();
      return;
    }
    const t = this.theme;
    const width = b.width;
    type Fact = { spans: { text: string; style: CellStyle }[]; region?: string };
    const one = (text: string, style: CellStyle, region?: string): Fact => ({
      spans: [{ text, style }],
      ...(region ? { region } : {}),
    });
    const facts: Fact[] = [];
    const mode = s.facts.permissionMode;
    if (mode) {
      const tone =
        mode.tone === "restrictive"
          ? t.link
          : mode.tone === "unrestricted"
            ? t.err
            : mode.tone === "permissive"
              ? t.mutate
              : t.faint;
      facts.push(one(mode.label, tone));
    }
    // A fraction of the window, as the footer reports it.
    const measured = s.facts.contextPercent;
    const ctx = (measured ?? 0) * 100;
    const window = s.facts.contextWindow;
    const size = window ? ` of ${compactTokens(window)}` : "";
    facts.push(
      one(
        `ctx ${measured === undefined ? "–" : `${Math.round(ctx)}%`}${size}`,
        ctx >= 80 ? t.err : ctx >= 60 ? t.mutate : t.faint,
      ),
    );
    const running = s.facts.running.subagents + s.facts.running.shells;
    if (running > 0) facts.push(one(`${running} running ↓`, { ...t.task, bold: true }, "running"));
    const changes = s.facts.changes;
    if (changes && changes.files > 0)
      facts.push({
        // Line counts only when there are lines: binary files change without any.
        spans: [
          {
            text: `${changes.files} file${changes.files === 1 ? "" : "s"}`,
            style: t.faint,
          },
          ...(changes.added + changes.removed > 0
            ? [
                { text: " ", style: {} },
                { text: `+${changes.added}`, style: t.ok },
                { text: " ", style: {} },
                { text: `−${changes.removed}`, style: t.err },
              ]
            : []),
        ],
        region: "changes",
      });
    if (s.facts.side && s.source === "main") facts.push(one("ctrl+b side", t.accent));
    const branch = s.facts.branch;
    if (branch) facts.push(one(branch, t.faint));
    facts.push(one(`$${s.facts.costUsd.toFixed(2)}`, t.faint));
    const factWidth = (fact: Fact) => fact.spans.reduce((sum, sp) => sum + stringWidth(sp.text), 0);
    const left = s.status;
    const leftWidth = stringWidth(stripAnsi(left));
    // Lowest priority facts go first when the row is too narrow; mode and gauge stay.
    const keep = Math.min(2, facts.length);
    while (facts.length > keep) {
      const w = facts.reduce((sum, fact) => sum + factWidth(fact) + 2, 0);
      if (w + leftWidth + 4 <= width) break;
      facts.pop();
    }
    const total = facts.reduce((sum, fact) => sum + factWidth(fact), 0) + 2 * (facts.length - 1);
    let x = Math.max(2, width - total - 2);
    b.pushClip({ x: 2, y, width: Math.max(0, x - 3), height: 1 });
    this.ansi(b, 2, y, left);
    b.popClip();
    for (const [i, fact] of facts.entries()) {
      if (i > 0) x += 2;
      const start = x;
      x = b.spans(
        x,
        y,
        fact.spans.map((sp) => this.span(sp.text, sp.style)),
      );
      if (fact.region) f.region({ x: start, y, width: x - start, height: 1 }, fact.region);
    }
  }

  // ── floating windows ──

  private place(w: number, h: number, where: "pane" | "composer" | "status"): Rect {
    const width = Math.min(w, this.paneRect.width + 1 - 2);
    const height = Math.max(3, h);
    if (where === "pane") {
      const height2 = Math.min(height, Math.max(3, this.paneRect.height - 2));
      return {
        x: Math.floor((this.paneRect.width + 1 - width) / 2),
        y: Math.max(0, Math.floor((this.paneRect.height - height2) / 2)),
        width,
        height: height2,
      };
    }
    const bottom =
      where === "status" ? this.composerRect.y + this.composerRect.height : this.composerRect.y;
    const height2 = Math.min(height, Math.max(3, bottom));
    const x =
      where === "status"
        ? Math.max(0, this.paneRect.width + 1 - width - 1)
        : Math.floor((this.paneRect.width + 1 - width) / 2);
    return { x, y: Math.max(0, bottom - height2), width, height: height2 };
  }

  private drawMenu(f: Frame, menu: NonNullable<FullscreenFrame["menu"]>): void {
    const total = this.paneRect.width + 1;
    const large = menu.kind === "commands" || menu.kind === "picker";
    // A menu with previews (/resume) is large: nearly the whole screen.
    const previews = menu.items.some((item) => item.preview);
    // Wide enough for the names and descriptions it lists, within the screen.
    const groupWidth = menu.items.some((item) => item.group)
      ? Math.max(...menu.items.map((item) => stringWidth(item.group ?? ""))) + 2
      : 0;
    const nameWidth = Math.max(8, ...menu.items.map((item) => stringWidth(item.label) + 2));
    const descWidth = Math.max(0, ...menu.items.map((item) => stringWidth(item.description ?? "")));
    const tagWidth = Math.max(
      0,
      ...menu.items.map((item) => stringWidth(item.tag?.text ?? "") + 2),
    );
    const titleWidth = menu.kind === "picker" ? stringWidth(menu.title ?? "") + 16 : 0;
    // A short detail on one row; a long one over two.
    const longestDetail = Math.max(0, ...menu.items.map((item) => stringWidth(item.detail ?? "")));
    const detailWidth = longestDetail <= 100 ? longestDetail : Math.ceil(longestDetail / 2);
    const wanted = Math.max(
      6 + groupWidth + nameWidth + 2 + descWidth + tagWidth,
      titleWidth,
      detailWidth + 8,
    );
    const w = previews
      ? total - 4
      : menu.kind === "mentions"
        ? Math.min(72, total - 4)
        : Math.max(50, Math.min(total - 4, Math.max(Math.min(120, wanted), this.menuWidth ?? 0)));
    this.menuWidth = menu.filterable ? w : undefined;
    const detail = Math.max(0, ...menu.items.map((item) => detailRows(item, w - 6).length));
    // A filterable menu keeps the height it opened with while typing narrows it.
    // Frame, query, a blank, the list, the row under it (thinking stops or a long
    // description) and the keys.
    const fits = Math.max(4, menu.items.length) + 6 + detail;
    const page = Math.min(28, this.paneRect.height - 2);
    const h = previews
      ? this.paneRect.height - 2
      : menu.filterable
        ? Math.min(page, Math.max(fits, this.menuHeight ?? 0))
        : fits;
    this.menuHeight = h;
    const rect = this.place(w, h, large ? "pane" : "composer");
    this.menuRect = rect;
    f.float({
      rect,
      z: 2,
      paint: (b, r) => {
        const caret = this.drawMenuBody(b, r, menu);
        if (caret && menu.kind !== "mentions") f.cursor = caret;
        f.region(r, "menu");
      },
    });
  }

  private drawMenuBody(
    b: ScreenBuffer,
    rect: Rect,
    menu: NonNullable<FullscreenFrame["menu"]>,
  ): { x: number; y: number } | undefined {
    let r = rect;
    const t = this.theme;
    this.frame(b, r, t.frame);
    let inner = { x: r.x + 2, y: r.y + 1, width: r.width - 4, height: r.height - 2 };
    // The key hints run under the list and the preview alike.
    const hintWidth = inner.width;
    const command =
      menu.kind === "commands" ? "/" : menu.kind === "mentions" ? "@" : (menu.title ?? "");
    const query =
      menu.kind === "commands"
        ? menu.query.replace(/^\//, "")
        : menu.kind === "mentions"
          ? menu.query.replace(/^@/, "")
          : menu.query;
    const noun = menu.kind === "mentions" ? "file" : menu.kind === "commands" ? "command" : "item";
    const fact = `${menu.items.length} ${noun}${menu.items.length === 1 ? "" : "s"}`;
    let x = b.spans(inner.x, inner.y, [
      this.span(truncateToWidth(command, Math.max(1, inner.width - 12)), {
        ...t.accent,
        bold: true,
      }),
      this.span(query ? ` ${query}` : " ", t.text),
    ]);
    let caret: { x: number; y: number } | undefined;
    if (menu.kind !== "picker" || query) {
      caret = { x, y: inner.y };
      x = b.text(x, inner.y, " ", this.screen.style({ inverse: true }));
    }
    if (menu.kind !== "picker")
      b.text(inner.x + inner.width - stringWidth(fact), inner.y, fact, this.screen.style(t.faint));
    const listTop = inner.y + 2;
    const listHeight = Math.max(1, inner.height - 4);
    const items = menu.items;
    // With room, the selected item's preview takes the right part of the menu.
    const preview = items[menu.selected]?.preview;
    if (preview && r.width >= 100) {
      const split = Math.floor(r.width * 0.45);
      const divider = this.screen.style(t.faint);
      for (let y = listTop; y < listTop + listHeight; y++) b.text(r.x + split, y, "│", divider);
      this.drawPreview(
        b,
        { x: r.x + split + 2, y: listTop, width: r.width - split - 4, height: listHeight },
        preview,
      );
      r = { ...r, width: split };
      // The list keeps to its side of the divider.
      inner = { ...inner, width: split - 4 };
    }
    if (menu.selected < this.menuTop) this.menuTop = menu.selected;
    const selectedDetail = detailRows(items[menu.selected], inner.width - 2).length;
    if (menu.selected >= this.menuTop + listHeight - selectedDetail)
      this.menuTop = menu.selected - listHeight + 1 + selectedDetail;
    this.menuTop = Math.max(0, Math.min(this.menuTop, Math.max(0, items.length - listHeight)));
    if (items.length === 0) b.text(inner.x, listTop, "no matches", this.screen.style(t.faint));
    // Grouped commands: the group's name heads its first row, in a column of its own.
    // Narrow, the names and descriptions need the room the group column takes.
    const groupWidth =
      inner.width >= 60 && items.some((item) => item.group)
        ? Math.max(...items.map((item) => stringWidth(item.group ?? ""))) + 2
        : 0;
    // Names take what they need when descriptions still fit beside them; otherwise
    // two fifths of the width.
    const longestName = Math.max(
      8,
      ...items.map((item) => stringWidth(item.label) + (item.mark ? 2 : 0)),
    );
    const longestDescription = Math.max(
      0,
      ...items.map((item) => stringWidth(item.description ?? "")),
    );
    const nameRoom = items.some((item) => item.description)
      ? Math.max(Math.floor(inner.width * 0.4), inner.width - groupWidth - 4 - longestDescription)
      : inner.width - 8;
    const nameWidth = Math.min(nameRoom, longestName);
    let y = listTop;
    for (let i = this.menuTop; i < items.length && y < listTop + listHeight; i++) {
      const item = items[i] as SelectItem;
      if (
        groupWidth > 0 &&
        item.group &&
        (i === this.menuTop || items[i - 1]?.group !== item.group)
      )
        b.text(r.x + 2, y, item.group, this.screen.style(t.faint));
      this.drawMenuRow(
        b,
        { x: r.x + 1 + groupWidth, y, width: r.width - 2 - groupWidth, height: 1 },
        item,
        i === menu.selected,
        nameWidth,
      );
      y++;
      if (i === menu.selected) {
        for (const line of detailRows(item, inner.width - 2)) {
          if (y >= listTop + listHeight) break;
          b.text(inner.x + 2, y, line, this.screen.style(t.faint));
          y++;
        }
      }
    }
    const levels = items[menu.selected]?.levels;
    if (levels) {
      // The selected model's thinking levels as stops; only the chosen one is marked.
      const stops: { text: string; style: number }[] = [this.span("thinking  ", t.faint)];
      for (const option of levels.options) {
        const chosen = option === levels.chosen;
        stops.push(
          this.span(chosen ? "● " : "○ ", chosen ? t.accent : t.faint),
          this.span(`${option}  `, chosen ? { ...t.accent, bold: true } : t.faint),
        );
      }
      b.spans(inner.x, r.y + r.height - 3, stops);
    }
    const chosen = items[menu.selected];
    if (!levels && chosen?.description && !chosen.preview) {
      // A description cut short in its row reads in full under the list.
      const tag = chosen.tag ? stringWidth(chosen.tag.text) + 1 : 0;
      const room = r.width - 2 - groupWidth - nameWidth - 4 - tag;
      if (stringWidth(chosen.description) > room)
        b.text(
          inner.x,
          r.y + r.height - 3,
          truncateToWidth(chosen.description, inner.width),
          this.screen.style(t.text),
        );
    }
    const scrolls = this.preview && this.preview.max > 0 ? ["pgup pgdn preview"] : [];
    // After the first key (how to choose), before the rest.
    const keys = (
      levels
        ? [...menu.keys.slice(0, 1), "←→ thinking", ...menu.keys.slice(1)]
        : [...menu.keys.slice(0, 1), ...scrolls, ...menu.keys.slice(1)]
    ).join(" · ");
    b.text(
      inner.x,
      r.y + r.height - 2,
      truncateToWidth(keys, hintWidth),
      this.screen.style(t.faint),
    );
    return caret;
  }

  private drawPreview(
    b: ScreenBuffer,
    r: Rect,
    preview: readonly { who: string; text: string }[],
  ): void {
    const t = this.theme;
    // The last two columns keep a gap and the scrollbar clear of the text.
    const width = Math.max(10, r.width - 7);
    // Every row of the preview, then the window of them that fits.
    const rows: { who?: string; line: string; ansi: boolean }[] = [];
    for (const turn of preview) {
      if (rows.length > 0) rows.push({ line: "", ansi: false });
      // The reply reads as it did in the conversation; the prompt is what was typed.
      const lines = this.previewRows(turn, width);
      for (const [i, line] of (lines.length > 0 ? lines : [""]).entries())
        rows.push({ ...(i === 0 ? { who: turn.who } : {}), line, ansi: turn.who !== "you" });
    }
    const max = Math.max(0, rows.length - r.height);
    const state = this.preview?.of === preview ? this.preview : { of: preview, scroll: 0, max };
    this.preview = { ...state, scroll: Math.min(state.scroll, max), max, rect: r };
    const top = this.preview.scroll;
    for (let i = 0; i < r.height && top + i < rows.length; i++) {
      const row = rows[top + i];
      if (!row) continue;
      const y = r.y + i;
      if (row.who) {
        const style = row.who === "you" ? { ...t.user, bold: true } : { ...t.accent, bold: true };
        b.text(r.x, y, row.who, this.screen.style(style));
      }
      if (row.ansi) this.ansi(b, r.x + 5, y, row.line);
      else b.text(r.x + 5, y, withoutSoftWrapMarks(row.line), this.screen.style(t.text));
    }
    this.selectable(
      "preview",
      b,
      { x: r.x + 5, y: r.y, width: Math.max(1, r.width - 7), height: r.height },
      rows.map((row) => row.line),
      top,
      Math.min(r.height, rows.length - top),
    );
    if (max > 0) {
      // Where the window sits in a preview longer than it, in the column beside it.
      const thumb = scrollbarThumb(rows.length, top, r.height, r.height);
      for (let i = 0; i < r.height; i++) {
        const on = i >= thumb.start && i < thumb.start + thumb.size;
        b.text(
          r.x + r.width - 1,
          r.y + i,
          on ? "┃" : "│",
          this.screen.style(on ? t.accent : t.faint),
        );
      }
    }
  }

  private scrollPreview(rows: number): boolean {
    const preview = this.preview;
    if (!preview) return false;
    preview.scroll = Math.max(0, Math.min(preview.max, preview.scroll + rows));
    this.requestRender();
    return true;
  }

  private previewCache = new Map<string, string[]>();

  private previewRows(turn: { who: string; text: string }, width: number): string[] {
    const key = `${turn.who}\u0000${width}\u0000${turn.text}`;
    let rows = this.previewCache.get(key);
    if (!rows) {
      rows = (
        turn.who === "you"
          ? wrapText(turn.text, width)
          : renderMarkdown(turn.text.trimEnd(), width, this.theme.depth)
      ).slice();
      // Rendered blocks may end in blank rows; the gap between turns is drawn already.
      while (rows.length > 0 && stripAnsi(rows.at(-1) ?? "").trim() === "") rows.pop();
      if (this.previewCache.size >= 50) this.previewCache.clear();
      this.previewCache.set(key, rows);
    }
    return rows;
  }

  private drawMenuRow(
    b: ScreenBuffer,
    row: Rect,
    item: SelectItem,
    selected: boolean,
    nameWidth: number,
  ): void {
    const t = this.theme;
    const base = selected ? t.highlight : {};
    if (selected) b.fill(row, this.screen.style(t.highlight));
    const x0 = row.x + 1;
    let x = x0;
    const on = (style: CellStyle) =>
      selected ? { ...t.highlight, ...(style.bold ? { bold: true } : {}) } : style;
    if (item.mark) {
      x = b.text(x, row.y, item.mark.glyph, this.screen.style(on({})));
      x = b.text(x, row.y, " ", this.screen.style(base));
    }
    const name = truncateToWidth(item.label, Math.max(4, nameWidth - (x - x0)));
    b.text(
      x,
      row.y,
      name,
      this.screen.style(on({ bold: !item.muted, ...(item.muted ? t.faint : {}) })),
    );
    const tag = item.tag?.text ?? "";
    const tagWidth = tag ? stringWidth(tag) + 1 : 0;
    const descX = x0 + nameWidth + 2;
    const room = row.x + row.width - 1 - tagWidth - descX;
    if (item.description && room > 4)
      b.text(
        descX,
        row.y,
        truncateToWidth(item.description, room - 1),
        this.screen.style(on(t.faint)),
      );
    if (tag)
      b.text(row.x + row.width - 1 - stringWidth(tag), row.y, tag, this.screen.style(on(t.link)));
  }

  private drawPrompt(f: Frame, prompt: NonNullable<FullscreenFrame["prompt"]>): void {
    const rect = this.place(
      Math.min(80, this.paneRect.width - 2),
      prompt.rows.length + 5,
      "composer",
    );
    f.float({
      rect,
      z: 3,
      paint: (b, r) => {
        const t = this.theme;
        this.frame(b, r, t.frame);
        b.text(
          r.x + 2,
          r.y + 1,
          truncateToWidth(prompt.title, r.width - 4),
          this.screen.style({ ...t.accent, bold: true }),
        );
        prompt.rows.forEach((row, i) => {
          this.ansi(b, r.x + 2, r.y + 2 + i, row);
        });
        b.text(
          r.x + 2,
          r.y + r.height - 2,
          "enter submit · esc cancel",
          this.screen.style(t.faint),
        );
        const caretRow = prompt.rows.findIndex((row) => row.includes(BLOCK_CURSOR_ON));
        if (caretRow >= 0) {
          const row = prompt.rows[caretRow] ?? "";
          f.cursor = {
            x: r.x + 2 + stringWidth(row.slice(0, row.indexOf(BLOCK_CURSOR_ON))),
            y: r.y + 2 + caretRow,
          };
        }
        f.region(r, "prompt");
      },
    });
  }

  private drawTasks(f: Frame, panel: string[]): void {
    // The panel's own rules give way to the float's frame; its tab row becomes the title.
    const plain = (row: string) => stripAnsi(row).trim();
    const tabs = panel[0] && plain(panel[0]).startsWith("─") ? panel[0] : undefined;
    const rows = panel.filter((row, i) => !(i === 0 && tabs) && !/^─*$/.test(plain(row)));
    const title = tabs ? tabs.replace(/─+/g, "").trim() : "running";
    const w = Math.min(
      this.paneRect.width - 2,
      4 + Math.max(40, ...rows.map((row) => stringWidth(stripAnsi(row).trimEnd()))),
    );
    const rect = this.place(w, rows.length + 2, "status");
    f.float({
      rect,
      z: 2,
      paint: (b, r) => {
        this.frame(b, r, this.theme.frame, { topLeft: title });
        b.pushClip({ x: r.x + 1, y: r.y + 1, width: r.width - 2, height: r.height - 2 });
        rows.forEach((row, i) => {
          this.ansi(b, r.x + 2, r.y + 1 + i, row);
        });
        b.popClip();
        f.region(r, "tasks");
      },
    });
  }

  private drawWindow(f: Frame, win: NonNullable<FullscreenFrame["window"]>): void {
    const width = this.paneRect.width + 1;
    const height = f.buffer.height;
    const w = Math.floor(width * 0.8);
    const h = Math.floor(height * 0.75);
    const rect = this.place(w, h, "pane");
    f.float({
      rect,
      z: 2,
      paint: (b, r) => {
        const t = this.theme;
        const find = this.winFind;
        this.frame(b, r, t.frame, {
          topLeft: win.title,
          ...(win.state ? { topRight: win.state } : {}),
          ...(find ? {} : { bottomLeft: styleText(win.keys, { dim: true }, t.depth) }),
        });
        const draft = win.editor ? Math.max(DRAFT_MIN, Math.min(DRAFT_MAX, win.editor.length)) : 0;
        const box = win.editor ? draft + 2 : win.note ? 1 : 0;
        const inner = {
          x: r.x + 2,
          y: r.y + 1,
          width: r.width - 4,
          height: Math.max(1, r.height - 2 - box),
        };
        const max = this.body(b, inner, win.rows, win.scroll, "window");
        if (win.scroll > max) this.app().setWindowScroll(max);
        const end = win.rows.length - Math.min(win.scroll, max);
        const top = Math.max(0, end - inner.height);
        this.winBody = { rect: inner, top, total: win.rows.length };
        if (find) this.drawWindowMatches(b, inner, win.rows, top, end);
        if (win.editor)
          this.editorBox(
            f,
            { x: r.x + 1, y: r.y + r.height - 1 - box, width: r.width - 2, height: box },
            win.editor,
            !find,
            {
              topRight: styleText("message the subagent", { dim: true }, t.depth),
              editor: this.app().draftEditor,
            },
          );
        else if (win.note)
          b.text(inner.x, r.y + r.height - 2, win.note, this.screen.style(t.faint));
        if (find) this.drawWindowFindBar(f, r);
        f.region(r, "window");
      },
    });
  }

  private windowMatches(
    rows: readonly string[],
  ): NonNullable<FullscreenSurface["winFind"]>["matches"] {
    const find = this.winFind;
    if (!find?.query) return [];
    if (find.rows === rows) return find.matches;
    const needle = find.query.toLowerCase();
    const matches: NonNullable<FullscreenSurface["winFind"]>["matches"] = [];
    rows.forEach((line, row) => {
      const text = stripAnsi(line);
      const lower = text.toLowerCase();
      for (let at = lower.indexOf(needle); at >= 0; at = lower.indexOf(needle, at + needle.length))
        matches.push({
          row,
          col: stringWidth(text.slice(0, at)),
          width: Math.max(1, stringWidth(text.slice(at, at + needle.length))),
        });
    });
    find.rows = rows;
    find.matches = matches;
    find.current = Math.min(find.current, matches.length - 1);
    return matches;
  }

  private drawWindowMatches(
    b: ScreenBuffer,
    r: Rect,
    rows: readonly string[],
    top: number,
    end: number,
  ): void {
    const all = this.screen.style(this.theme.match);
    const current = this.screen.style(this.theme.highlight);
    this.windowMatches(rows).forEach((m, i) => {
      if (m.row < top || m.row >= end) return;
      const y = r.y + m.row - top;
      for (let x = r.x + m.col; x < r.x + m.col + m.width && x < r.x + r.width; x++)
        b.styles[y * b.width + x] = i === this.winFind?.current ? current : all;
    });
  }

  // The find line takes the window's bottom edge, where its keys were.
  private drawWindowFindBar(f: Frame, r: Rect): void {
    const find = this.winFind;
    if (!find) return;
    const t = this.theme;
    const total = find.matches.length;
    const count = !find.query
      ? "type to find"
      : total === 0
        ? "no matches"
        : find.current < 0
          ? `${total} found`
          : `${find.current + 1} of ${total}`;
    const y = r.y + r.height - 1;
    const room = r.width - 6;
    let x = f.buffer.text(r.x + 2, y, " find ", this.screen.style({ ...t.accent, bold: true }));
    x = f.buffer.text(
      x,
      y,
      truncateToWidth(find.query, Math.max(4, room - 50)),
      this.screen.style(t.text),
    );
    f.cursor = { x, y };
    x = f.buffer.text(x, y, " ", this.screen.style({ inverse: true }));
    f.buffer.text(
      x,
      y,
      truncateToWidth(
        ` ${count} · enter/↑ older · ↓ newer · esc close `,
        Math.max(0, r.x + r.width - 2 - x),
      ),
      this.screen.style(t.faint),
    );
  }

  private windowFindKey(k: Extract<InputEvent, { type: "key" }>["key"]): boolean {
    const find = this.winFind;
    if (!find) return false;
    if (k.name === "pageup" || k.name === "pagedown") return false;
    if (k.name === "escape" || (k.ctrl && (k.name === "c" || k.name === "f")))
      this.winFind = undefined;
    else if (k.name === "return" || k.name === "up") this.windowFindStep("older");
    else if (k.name === "down") this.windowFindStep("newer");
    else if (k.name === "backspace") {
      find.query = [...find.query].slice(0, -1).join("");
      find.rows = undefined;
      find.current = -1;
    } else if (k.ctrl && k.name === "u") {
      find.query = "";
      find.rows = undefined;
      find.current = -1;
    } else if (k.text && !k.ctrl && !k.alt) {
      find.query += k.text;
      find.rows = undefined;
      find.current = -1;
    }
    this.requestRender();
    return true;
  }

  private windowFindStep(direction: "older" | "newer"): void {
    const find = this.winFind;
    const win = this.state?.window;
    const body = this.winBody;
    if (!find || !win || !body) return;
    const matches = this.windowMatches(win.rows);
    if (matches.length === 0) return;
    if (find.current < 0) {
      // The newest match at or above the bottom of the window.
      const bottom = body.top + body.rect.height;
      let start = 0;
      matches.forEach((m, i) => {
        if (m.row < bottom) start = i;
      });
      find.current = start;
    } else
      find.current =
        (find.current + (direction === "older" ? -1 : 1) + matches.length) % matches.length;
    const row = matches[find.current]?.row ?? 0;
    const h = body.rect.height;
    if (row < body.top || row >= body.top + h) {
      const top = Math.max(0, Math.min(win.rows.length - h, row - Math.floor(h / 2)));
      this.app().setWindowScroll(win.rows.length - (top + h));
    }
  }

  private drawSide(f: Frame, s: FullscreenFrame): void {
    const side = s.side;
    if (!side) return;
    const width = this.paneRect.width + 1;
    const w = this.sideWidth(width);
    const rect = {
      x: Math.max(0, width - w - 1),
      y: 0,
      width: w,
      height: Math.max(10, f.buffer.height - 1),
    };
    f.float({
      rect,
      z: 1,
      paint: (b, r) => {
        const t = this.theme;
        this.frame(b, r, t.frame, {
          topLeft: styleText(
            "side conversation · not saved",
            { accent: true, bold: true },
            t.depth,
          ),
          bottomLeft: styleText("esc close · ctrl+b back to main", { dim: true }, t.depth),
        });
        const draft = Math.max(DRAFT_MIN, Math.min(DRAFT_MAX, s.composer.rows.length));
        const box = {
          x: r.x + 1,
          y: r.y + r.height - draft - 3,
          width: r.width - 2,
          height: draft + 2,
        };
        const inner = { x: r.x + 1, y: r.y + 1, width: r.width - 2, height: box.y - r.y - 1 };
        this.sideMax = this.body(b, inner, side.rows, this.sideScroll, "side");
        if (side.rows.every((row) => row.trim() === "") && inner.height > 2) {
          const words =
            "a quick question beside the work: it sees the conversation, changes nothing and is not saved";
          b.pushClip(inner);
          wrapText(words, Math.max(10, inner.width - 4))
            .map(withoutSoftWrapMarks)
            .forEach(
              (line, i) =>
                void b.text(
                  inner.x + 2,
                  inner.y + 1 + i,
                  line,
                  this.screen.style(this.theme.faint),
                ),
            );
          b.popClip();
        }
        this.sideScroll = Math.min(this.sideScroll, this.sideMax);
        const focused = s.composer.focused && !s.menu && !s.prompt;
        this.editorBox(f, box, s.composer.rows, focused, {
          topRight: styleText(`${s.facts.model} · ${s.facts.thinking}`, { dim: !focused }, t.depth),
          editor: this.app().editor,
          hidden: s.composer.title === "shell" ? 1 : 0,
        });
        f.region(r, "side");
      },
    });
  }

  openReview(
    source: ReviewSource,
    files: readonly CheckpointDiffFile[],
    lastTurnFiles?: readonly CheckpointDiffFile[],
  ): void {
    const send = (text: string) => {
      const sent = source.send(text);
      // The message and what mu does about it are at the end.
      if (sent) this.view.scrollToBottom();
      return sent;
    };
    if (this.review?.session !== source.session)
      this.review = new DiffReview(
        { ...source, send },
        {
          theme: () => this.theme,
          style: (style) => this.screen.style(style),
          ansi: (b, x, y, line, base) => this.ansi(b, x, y, line, base),
          frame: (b, r, style, labels) => this.frame(b, r, style, labels),
          draft: (editor, rows, top, rect) => {
            const draft = { editor, rows, top, rect, hidden: 0 };
            this.drafts.push(draft);
          },
          copy: (text) => this.copyText(text),
          render: () => this.requestRender(),
        },
      );
    // A word about messages not sent is answered by the window itself.
    this.notice = undefined;
    this.review.open(files, lastTurnFiles);
  }

  // The session's changes were read again; an open /diff window shows them.
  refreshReview(files: readonly CheckpointDiffFile[]): void {
    this.review?.refresh(files);
  }

  private closeReview(): void {
    const review = this.review;
    if (!review || review.visible) return;
    if (review.unsent > 0)
      this.flash(
        `${review.unsent} message${review.unsent === 1 ? "" : "s"} not sent · /diff`,
        4_000,
      );
  }

  private flash(text: string, ms: number): void {
    this.notice = { text, until: Date.now() + ms };
    setTimeout(() => this.requestRender(), ms + 50);
    this.requestRender();
  }

  // A read-only float of rows (for /context); esc closes it, `onKey` may act on a key.
  openInfo(info: {
    title: string;
    render: (width: number) => string[];
    keys: string;
    onKey?: (name: string) => boolean;
    // Runs when esc or a click outside closes it (not when a key acted).
    onClose?: () => void;
  }): void {
    this.info = { ...info, scroll: 0 };
    this.requestRender();
  }

  private closeInfo(): void {
    const close = this.info?.onClose;
    this.info = undefined;
    close?.();
  }

  private drawInfo(f: Frame, info: NonNullable<FullscreenSurface["info"]>): void {
    const width = Math.min(this.paneRect.width - 2, 100);
    const rows = trimBlankRows(info.render(width - 4));
    const rect = this.place(width, rows.length + 2, "pane");
    f.float({
      rect,
      z: 3,
      paint: (b, r) => {
        const t = this.theme;
        this.frame(b, r, t.frame, {
          topLeft: styleText(info.title, { accent: true, bold: true }, t.depth),
          bottomLeft: styleText(info.keys, { dim: true }, t.depth),
        });
        const inner = { x: r.x + 2, y: r.y + 1, width: r.width - 4, height: r.height - 2 };
        const max = Math.max(0, rows.length - inner.height);
        info.scroll = Math.min(info.scroll, max);
        if (max > 0) {
          // Where the view is, when there is more than fits.
          const last = Math.min(rows.length, info.scroll + inner.height);
          const where = ` ${info.scroll + 1}–${last} of ${rows.length} `;
          b.text(r.x + r.width - 2 - stringWidth(where), r.y, where, this.screen.style(t.faint));
        }
        const shown = rows.map((row) => (row.startsWith("  ") ? row.slice(2) : row));
        b.pushClip(inner);
        shown.slice(info.scroll, info.scroll + inner.height).forEach((row, i) => {
          this.ansi(b, inner.x, inner.y + i, row);
        });
        this.selectable(
          "info",
          b,
          inner,
          shown,
          info.scroll,
          Math.min(inner.height, shown.length - info.scroll),
        );
        b.popClip();
        f.region(r, "info");
      },
    });
  }

  private drawApproval(f: Frame, rows: string[]): void {
    const width = this.paneRect.width + 1;
    const w = Math.min(width - 4, Math.max(60, ...rows.map((row) => stringWidth(row) + 4)));
    const h = Math.min(f.buffer.height - 2, rows.length + 2);
    const rect = {
      x: Math.floor((width - w) / 2),
      y: Math.max(0, Math.floor((f.buffer.height - 1 - h) / 2)),
      width: w,
      height: h,
    };
    f.float({
      rect,
      z: 4,
      backdrop: true,
      paint: (b, r) => {
        this.frame(b, r, this.theme.frame, { bottomLeft: "←→ choose · enter confirm · esc deny" });
        const inner = { x: r.x + 2, y: r.y + 1, width: r.width - 4, height: r.height - 2 };
        b.pushClip(inner);
        this.approvalButtons = [];
        rows.slice(0, inner.height).forEach((row, i) => {
          this.ansi(b, inner.x, inner.y + i, row);
          const plain = stripAnsi(row);
          if (!plain.startsWith(APPROVAL_OPTIONS[0])) return;
          let from = 0;
          APPROVAL_OPTIONS.forEach((option, index) => {
            const at = plain.indexOf(option, from);
            if (at < 0) return;
            from = at + option.length;
            this.approvalButtons.push({
              x: inner.x + stringWidth(plain.slice(0, at)),
              y: inner.y + i,
              width: stringWidth(option),
              index,
            });
          });
        });
        b.popClip();
        f.region(r, "approval");
      },
    });
  }

  // The way back to the latest output, on screen while the conversation is scrolled up.
  private drawJump(f: Frame, s: FullscreenFrame): void {
    // Measuring more history or rewrapping old text is not new output.
    const items = s.transcript.ids.length;
    const live = s.live.length;
    if (s.welcome || this.view.atBottom) {
      this.view.leftAt = undefined;
      return;
    }
    this.view.leftAt ??= { items, live };
    const covered = s.side || s.menu || s.prompt || s.tasks || s.window || s.approval || this.info;
    if (covered || this.review?.visible || this.paneRect.height < 2) return;
    const fresh = items > this.view.leftAt.items || live > this.view.leftAt.live;
    const label = ` ${fresh ? "new output" : "jump to latest"} ↓ · ctrl+end `;
    const width = Math.min(stringWidth(label), this.paneRect.width);
    const rect = {
      x: Math.floor((this.paneRect.width - width) / 2),
      y: this.paneRect.height - 1,
      width,
      height: 1,
    };
    f.float({
      rect,
      z: 0,
      paint: (b, r) => {
        f.region(r, "latest");
        b.text(r.x, r.y, label, this.screen.style(this.theme.badge));
      },
    });
  }

  private drawBadge(f: Frame): void {
    const text = this.notice && this.notice.until > Date.now() ? this.notice.text : undefined;
    if (!text || this.paneRect.height < 2) return;
    const badge = ` ${text} `;
    const w = stringWidth(badge);
    const rect = {
      x: Math.max(0, this.paneRect.width - w - 1),
      y: this.paneRect.height - 1,
      width: w,
      height: 1,
    };
    f.float({
      rect,
      z: 5,
      paint: (b, r) => void b.text(r.x, r.y, badge, this.screen.style(this.theme.badge)),
    });
  }

  // ── input ──

  // True when the surface handled the event itself; the rest goes to the app.
  handleInput(event: InputEvent): boolean {
    const app = this.app();
    // A second key can arrive before the scheduled paint switches panes.
    if (event.type === "key" && app.conversation("subagent") !== this.subagent) this.renderNow();
    const s = this.state;
    if (event.type === "focus") {
      this.focused = event.focused;
      // Back in focus, the spinner and timers catch up at once.
      if (event.focused) this.requestRender();
      return true;
    }
    // Input means the terminal has focus, whatever it last reported.
    if (!this.focused && (event.type === "key" || event.type === "mouse")) {
      this.focused = true;
      this.requestRender();
    }
    if (event.type === "scroll")
      return this.wheel(event.direction, event.column - 1, event.row - 1);
    if (event.type === "mouse") return this.mouse(event);
    if (event.type === "paste" && this.review?.visible && !s?.approval) {
      this.review.paste(event.text);
      return true;
    }
    if (event.type !== "key") return false;
    const k = event.key;
    if (this.openedAt !== undefined) {
      // Any key finishes the opening picture, and still does what it does.
      this.settleWelcome();
      this.requestRender();
    }
    // With a selection on screen, ctrl+c copies it instead of clearing or exiting.
    if (k.ctrl && k.name === "c" && !k.alt) {
      const text = this.selectionText();
      if (text) {
        this.copyText(text);
        this.clearSelections();
        this.requestRender();
        return true;
      }
    }
    const info = this.info;
    if (info && !s?.approval) {
      if (k.name === "escape" || (k.ctrl && k.name === "c")) this.closeInfo();
      else if (k.name === "up" || k.name === "pageup")
        info.scroll = Math.max(0, info.scroll - (k.name === "up" ? 1 : 10));
      else if (k.name === "down" || k.name === "pagedown")
        info.scroll += k.name === "down" ? 1 : 10;
      else if (info.onKey?.(k.text ?? k.name)) this.info = undefined;
      this.requestRender();
      return true;
    }
    const review = this.review;
    if (review?.visible && !s?.approval) {
      if (this.draftKey(k)) return true;
      review.key(k);
      this.closeReview();
      return true;
    }
    if (this.find && !s?.approval && !s?.prompt) return this.findKey(k);
    if (s?.window && !s.approval) {
      if (this.winFind) return this.windowFindKey(k);
      // ctrl+f in the shell window; `/` too, since it takes no typing.
      if ((k.ctrl && k.name === "f") || (k.text === "/" && !k.ctrl && !k.alt)) {
        this.winFind = { query: "", current: -1, rows: undefined, matches: [] };
        this.requestRender();
        return true;
      }
    } else this.winFind = undefined;
    if (s && !s.approval && !s.prompt && !s.menu && !s.tasks && this.draftKey(k)) return true;
    // The surface can run before the next paint, so a subagent screen's keys read the
    // app's window state rather than the last drawn frame.
    if (app.openWindowKind === "subagent" && app.currentMode !== "approval" && !this.find) {
      const empty = !app.draftEditor || app.draftEditor.isEmpty;
      if (empty && !k.ctrl && !k.alt) {
        if (k.name === "up") return this.scrollPane(-1);
        if (k.name === "down") return this.scrollPane(1);
        if (k.name === "end") return this.toLatest();
      }
      if (empty && k.name === "escape" && !k.ctrl && !k.alt && !k.shift) {
        app.closeSubagentWindow();
        this.requestRender();
        return true;
      }
    }
    if (s && !s.approval && this.recentKey(k, s)) return true;
    const composing = s && s.mode === "composing" && !s.window && !s.side;
    const levels = s?.menu?.items[s.menu.selected]?.levels;
    if (levels && (k.name === "left" || k.name === "right") && !k.ctrl && !k.alt) {
      const index = levels.options.indexOf(levels.chosen);
      const next = levels.options[index + (k.name === "right" ? 1 : -1)];
      if (next) levels.choose(next);
      this.requestRender();
      return true;
    }
    // With a preview beside the list, the page keys read it; the arrows still choose.
    if (s?.menu && this.preview && (k.name === "pageup" || k.name === "pagedown")) {
      const page = Math.max(1, this.preview.rect.height - 2);
      return this.scrollPreview(k.name === "pageup" ? -page : page);
    }
    if (k.name === "pageup" && composing) return this.scrollPane(-(this.paneRect.height - 2));
    if (k.name === "pagedown" && composing) return this.scrollPane(this.paneRect.height - 2);
    if (k.ctrl && k.name === "end" && composing) return this.toLatest();
    if (k.ctrl && k.name === "home" && composing) {
      this.view.scrollToTop();
      this.requestRender();
      return true;
    }
    if (k.ctrl && (k.name === "up" || k.name === "down") && s && composing)
      return this.jumpPrompt(s, k.name);
    // Find and open-all work on the pane itself; there is no separate review screen.
    if (k.ctrl && k.name === "f" && s?.mode === "composing" && !s.window && !s.side) {
      this.find = {
        query: "",
        current: -1,
        searching: false,
        steps: [],
        opened: false,
        restores: new Map(),
      };
      this.requestRender();
      return true;
    }
    if (k.ctrl && k.name === "o" && s?.mode === "composing" && !s.window && !s.side) {
      this.view.allOpen = !this.view.allOpen;
      app.setAllExpanded(this.view.allOpen, s.subagent ? "subagent" : "main");
      this.notice = {
        text: this.view.allOpen ? "every call opened · ctrl+o closes" : "closed",
        until: Date.now() + 1_500,
      };
      setTimeout(() => this.requestRender(), 1_550);
      this.requestRender();
      return true;
    }
    return false;
  }

  private scrollPane(rows: number): boolean {
    this.view.scrollBy(rows);
    this.requestRender();
    return true;
  }

  private jumpPrompt(s: FullscreenFrame, direction: "up" | "down"): boolean {
    const t = s.transcript;
    const top = this.view.layout()[0]?.id;
    const current = top ? t.ids.indexOf(top) : t.ids.length;
    const target =
      direction === "up"
        ? [...t.users].reverse().find((index) => index < current)
        : t.users.find((index) => index > current);
    if (target === undefined) {
      if (direction === "down") this.view.scrollToBottom();
    } else {
      const id = t.ids[target];
      if (id) this.view.scrollTo(id);
    }
    this.requestRender();
    return true;
  }

  private toLatest(): boolean {
    this.view.scrollToBottom();
    this.requestRender();
    return true;
  }

  private key(name: string): void {
    this.app().handleInput({ type: "key", key: { name, ctrl: false, alt: false, shift: false } });
  }

  private wheel(direction: "up" | "down", x: number, y: number): boolean {
    const s = this.state;
    if (this.info) {
      const step = wheelRows(this.paneRect.height);
      this.info.scroll = Math.max(0, this.info.scroll + (direction === "up" ? -step : step));
      this.requestRender();
      return true;
    }
    if (this.review?.visible && !s?.approval) {
      this.review.wheel(direction, x, y, wheelRows(this.paneRect.height));
      return true;
    }
    const inMenu = this.menuRect && contains(this.menuRect, x, y);
    if (s?.menu && this.preview && contains(this.preview.rect, x, y)) {
      const step = wheelRows(this.paneRect.height);
      return this.scrollPreview(direction === "up" ? -step : step);
    }
    if (s?.menu && inMenu) {
      this.key(direction);
      this.requestRender();
      return true;
    }
    if (this.wheelDraft(direction, x, y)) return true;
    // Windows and full-screen review scroll in the app.
    if (s?.window) return false;
    if (s?.side) {
      const step =
        direction === "up" ? wheelRows(this.paneRect.height) : -wheelRows(this.paneRect.height);
      this.sideScroll = Math.max(0, Math.min(this.sideMax, this.sideScroll + step));
      this.requestRender();
      return true;
    }
    return this.scrollPane(
      direction === "up" ? -wheelRows(this.paneRect.height) : wheelRows(this.paneRect.height),
    );
  }

  private mouse(event: Extract<InputEvent, { type: "mouse" }>): boolean {
    const app = this.app();
    const s = this.state;
    const x = event.column - 1;
    const y = event.row - 1;
    const hit = this.screen.hitTest(x, y);
    if (event.action === "press" && event.button === "left") {
      if (s?.approval) {
        if (hit === "approval") {
          const button = this.approvalButtons.find(
            (b) => b.y === y && x >= b.x && x < b.x + b.width,
          );
          if (button) app.clickApproval(button.index);
          this.requestRender();
        }
        return true;
      }
      const now = Date.now();
      const last = this.pressedAt;
      const count =
        last && last.x === x && last.y === y && now - last.time < 400 ? last.count + 1 : 1;
      this.pressedAt = { x, y, time: now, count };
      if (this.info && hit !== "info") {
        this.closeInfo();
        this.requestRender();
        return true;
      }
      if (hit === "review") {
        const draft = this.draftAt(x, y);
        if (draft) this.pressDraft(draft, x, y, count);
        else this.review?.mouse(event, x, y);
        return true;
      }
      if (hit === "latest") {
        // A second press here is on the conversation now, not a double-click.
        this.pressedAt = undefined;
        return this.toLatest();
      }
      if ((event.ctrl || event.alt) && this.openLinkAt(hit, x, y)) return true;
      const session = hit
        ? undefined
        : this.recentRows.find((row) => row.y === y && x >= row.x && x < row.x + row.width);
      if (session && !s?.menu && !s?.prompt) {
        this.hooks.resumeSession?.(session.id);
        return true;
      }
      const rows = this.floatAt(hit, x, y);
      if (rows) {
        const point = rows.pointAt(x, y);
        if (point) {
          this.clearSelections();
          if (count === 2) rows.selectWord(point);
          else if (count >= 3) rows.selectLine(point);
          else {
            rows.selection = { anchor: point, head: point };
            this.dragging = rows;
          }
          if (count >= 2) this.copyText(rows.text());
          this.requestRender();
        }
        return true;
      }
      if (hit === "running" && s?.mode === "composing") {
        if (app.editor.isEmpty) this.key("down");
        this.requestRender();
        return true;
      }
      if (hit === "changes" && s?.mode === "composing") {
        this.hooks.runCommand?.("/diff");
        return true;
      }
      if (s?.menu && hit === "menu" && this.menuRect) {
        this.clickMenu(s.menu, y);
        return true;
      }
      // A click outside a picker closes it; approvals wait for an answer.
      if (
        (s?.menu || s?.prompt || s?.tasks) &&
        hit !== "menu" &&
        hit !== "prompt" &&
        hit !== "tasks"
      ) {
        this.key("escape");
        this.requestRender();
        return true;
      }
      const draft =
        hit === "composer" || hit === "side" || hit === "window" ? this.draftAt(x, y) : undefined;
      if (draft) {
        this.pressDraft(draft, x, y, count);
        return true;
      }
      if (hit === "pane") {
        const point = this.view.pointAt(x, y);
        this.clearSelections();
        if (point) {
          if (count === 2) this.view.selection = wordAt(this.view, point);
          else if (count >= 3) this.view.selection = lineAt(this.view, point);
          else {
            this.view.selection = { anchor: point, head: point };
            this.dragging = "pane";
          }
          if (count >= 2) this.copySelection();
        }
        this.requestRender();
        return true;
      }
      return hit !== undefined && hit !== "";
    }
    const drag = this.dragging;
    if (
      drag &&
      drag !== "pane" &&
      !(drag instanceof RowsSelection) &&
      (event.action === "drag" || event.action === "release")
    ) {
      this.dragDraft(drag, x, y, event.action === "release");
      return true;
    }
    if (this.review?.visible && !this.dragging && !s?.approval) {
      this.review.mouse(event, x, y);
      return true;
    }
    const rows = this.dragging instanceof RowsSelection ? this.dragging : undefined;
    if (rows?.selection && (event.action === "drag" || event.action === "release")) {
      const point = rows.pointAt(x, y);
      if (point) rows.selection = { anchor: rows.selection.anchor, head: point };
      if (event.action === "release") {
        this.dragging = undefined;
        const { anchor, head } = rows.selection;
        if (anchor.row === head.row && anchor.col === head.col) rows.selection = undefined;
        else this.copyText(rows.text());
      }
      this.requestRender();
      return true;
    }
    if (event.action === "drag" && this.dragging === "pane" && this.view.selection) {
      if (y < this.paneRect.y) this.view.scrollBy(-1);
      if (y >= this.paneRect.y + this.paneRect.height) this.view.scrollBy(1);
      const bottom = this.paneRect.y + this.paneRect.height - 1;
      const point = this.view.pointAt(x, Math.max(this.view.paintedTop, Math.min(bottom, y)));
      if (point) this.view.selection = { anchor: this.view.selection.anchor, head: point };
      this.requestRender();
      return true;
    }
    if (event.action === "release" && this.dragging === "pane") {
      this.dragging = undefined;
      const sel = this.view.selection;
      if (sel && samePoint(sel.anchor, sel.head)) {
        // A click: expand or collapse the item under it; the live region has no item.
        this.view.selection = undefined;
        const source = s?.subagent ? "subagent" : "main";
        const index = s?.transcript.ids.indexOf(sel.anchor.id) ?? -1;
        const changed =
          index >= 0
            ? app.toggleItemAt(index, sel.anchor.row, source)
            : sel.anchor.id === "live" &&
              app.toggleLiveThinkingAt(sel.anchor.row, s?.liveThinking ?? [], source);
        if (changed) {
          if (index >= 0) this.find?.restores.delete(index);
          this.clicked = { id: sel.anchor.id, row: sel.anchor.row };
        }
      } else this.copySelection();
      this.requestRender();
      return true;
    }
    return event.action !== "move";
  }

  // The selectable rows of the float under a cell, if it draws any there.
  private floatAt(hit: string | undefined, x: number, y: number): RowsSelection | undefined {
    const id =
      hit === "menu" ? "preview" : hit === "window" || hit === "side" || hit === "info" ? hit : "";
    const rows = this.floatRows.get(id);
    return rows?.contains(x, y) ? rows : undefined;
  }

  // Opens the link under a cell: its OSC 8 target, or a web address in its line of text.
  private openLinkAt(hit: string | undefined, x: number, y: number): boolean {
    let url = this.screen.linkAt(x, y);
    if (!url) {
      let line: { text: string; index: number } | undefined;
      const rows = this.floatAt(hit, x, y);
      if (rows) {
        const point = rows.pointAt(x, y);
        if (point) line = rows.lineTextAt(point);
      } else if (hit === "pane") {
        const point = this.view.pointAt(x, y);
        if (point) line = this.view.lineTextAt(point);
      }
      url = line ? webAddressAt(line.text, line.index) : undefined;
    }
    if (!url) return false;
    const opened = this.hooks.openLink?.(url) ?? "remote";
    if (opened === "opened") {
      this.notice = { text: `opened ${truncateToWidth(url, 60)}`, until: Date.now() + 2_000 };
      setTimeout(() => this.requestRender(), 2_050);
      this.requestRender();
    } else if (opened === "remote") this.copyText(url, "the link");
    else {
      this.notice = { text: "could not open the link", until: Date.now() + 3_000 };
      setTimeout(() => this.requestRender(), 3_050);
      this.requestRender();
    }
    return true;
  }

  private selectionText(): string {
    if (this.view.selection) return this.view.selectedText();
    for (const { editor } of this.drafts) if (editor.selection) return editor.selectedText;
    for (const rows of this.floatRows.values()) if (rows.selection) return rows.text();
    return "";
  }

  // One selection at a time, across the pane, the composer and every float.
  private clearSelections(): void {
    this.view.selection = undefined;
    for (const { editor } of this.drafts) editor.clearSelection();
    for (const rows of this.floatRows.values()) rows.selection = undefined;
  }

  private clickMenu(menu: NonNullable<FullscreenFrame["menu"]>, y: number): void {
    const r = this.menuRect;
    if (!r) return;
    const listTop = r.y + 3;
    let row = listTop;
    for (let i = this.menuTop; i < menu.items.length; i++) {
      const rows = 1 + (i === menu.selected ? detailRows(menu.items[i], r.width - 6).length : 0);
      if (y >= row && y < row + rows) {
        this.app().selectMenuItem(i);
        this.key("return");
        this.requestRender();
        return;
      }
      row += rows;
    }
  }

  // Where each row the editor drew starts and ends in the draft: a row a wrap broke
  // continues its line (one space further when the break took one).
  private draftRows(draft: Draft): { from: number; text: string }[] {
    const lines = draft.editor.text.split("\n");
    const out: { from: number; text: string }[] = [];
    let line = 0;
    let lineStart = 0;
    let within = draft.hidden;
    for (const row of draft.rows) {
      const text = lines[line];
      if (text === undefined) break;
      // Every row opens with the marker or its indent, two columns.
      const plain = [...graphemes(stripAnsi(row))].slice(2).join("");
      // The caret past the end of a line draws a space the draft does not have.
      const shown = plain.slice(0, Math.max(0, text.length - within));
      out.push({ from: lineStart + within, text: shown });
      if (row.includes(SOFT_WRAP_SPACE)) within += plain.length + 1;
      else if (row.includes(SOFT_WRAP)) within += plain.length;
      else {
        lineStart += text.length + 1;
        line++;
        within = 0;
      }
    }
    return out;
  }

  // The character under a screen cell, as a range of the draft; empty past a row's end.
  // Above or below the box it is the nearest row out of view, so a drag there scrolls.
  private draftCell(draft: Draft, x: number, y: number): { from: number; to: number } | undefined {
    const rows = this.draftRows(draft);
    const { rect, top } = draft;
    const inBox = Math.max(-1, Math.min(rect.height, y - rect.y));
    const row = rows[Math.max(0, Math.min(rows.length - 1, top + inBox))];
    if (!row) return undefined;
    const col = x - rect.x - 2;
    let from = row.from;
    let width = 0;
    for (const g of graphemes(row.text)) {
      const w = graphemeWidth(g);
      if (width + w > col) return { from, to: from + g.length };
      width += w;
      from += g.length;
    }
    return { from, to: from };
  }

  private paintDraftSelection(b: ScreenBuffer, draft: Draft): void {
    const range = draft.editor.selection;
    if (!range) return;
    const { rect, top } = draft;
    const x0 = rect.x + 2;
    const right = rect.x + rect.width;
    const invert = (x: number, y: number, width: number, inverse: boolean) =>
      b.restyle({ x, y, width: Math.max(0, Math.min(width, right - x)), height: 1 }, (id) =>
        b.table.with(id, { inverse }),
      );
    this.draftRows(draft)
      .slice(top, top + rect.height)
      .forEach((row, i) => {
        const y = rect.y + i;
        // The block caret would read as one more selected character.
        invert(x0, y, right - x0, false);
        const end = row.from + row.text.length;
        const from = Math.max(range.from, row.from);
        const to = Math.min(range.to, end);
        if (to < from) return;
        const x = x0 + stringWidth(row.text.slice(0, from - row.from));
        // A selected line break shows as one cell past the line's end.
        const lineBreak = range.to > end && draft.editor.text[end] === "\n" ? 1 : 0;
        const width = stringWidth(row.text.slice(from - row.from, to - row.from));
        invert(x, y, width + lineBreak, true);
      });
  }

  private draftAt(x: number, y: number): Draft | undefined {
    // A float's composer is painted after the one it covers.
    return this.drafts.findLast(
      ({ rect: r }) => x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height,
    );
  }

  // Scrolls the composer under the pointer when its draft does not fit; at either end the
  // wheel stops there rather than moving the conversation.
  private wheelDraft(direction: "up" | "down", x: number, y: number): boolean {
    const hit = this.screen.hitTest(x, y);
    if (hit !== "composer" && hit !== "side" && hit !== "window") return false;
    const draft = this.drafts.findLast(({ rect: r }) =>
      contains({ x: r.x - 2, y: r.y - 1, width: r.width + 4, height: r.height + 2 }, x, y),
    );
    const last = draft && this.draftTops.get(draft.editor);
    if (!draft || !last || draft.rows.length <= draft.rect.height) return false;
    const step = wheelRows(draft.rect.height);
    const max = draft.rows.length - draft.rect.height;
    last.top = Math.max(0, Math.min(max, last.top + (direction === "up" ? -step : step)));
    this.requestRender();
    return true;
  }

  private pressDraft(draft: Draft, x: number, y: number, count: number): void {
    const { editor } = draft;
    const cell = this.draftCell(draft, x, y);
    this.clearSelections();
    if (cell) {
      if (count === 2) editor.selectWord(cell.from);
      else if (count >= 3) {
        const text = editor.text;
        const start = text.lastIndexOf("\n", cell.from - 1) + 1;
        const end = text.indexOf("\n", cell.from);
        editor.select(Math.max(start, draft.hidden), end === -1 ? text.length : end);
      } else {
        editor.setOffset(cell.from);
        this.dragging = { editor, start: cell };
      }
      if (count >= 2) this.hintDraftCopy(editor);
    }
    this.requestRender();
  }

  private dragDraft(drag: DraftDrag, x: number, y: number, done: boolean): void {
    const { editor, start } = drag;
    if (done) {
      this.dragging = undefined;
      this.hintDraftCopy(editor);
    } else {
      const draft = this.drafts.find((d) => d.editor === editor);
      const cell = draft && this.draftCell(draft, x, y);
      // Both the cell pressed and the cell under the pointer are part of it.
      if (cell && cell.from === start.from) editor.setOffset(start.from);
      else if (cell && cell.from > start.from) editor.select(start.from, cell.to);
      else if (cell) editor.select(start.to, cell.from);
    }
    this.requestRender();
  }

  // Unlike the conversation, a draft is edited: copying on release would overwrite the
  // clipboard someone is about to paste over the selection.
  private hintDraftCopy(editor: Editor): void {
    if (!editor.selection) return;
    this.notice = { text: "ctrl+c copy · ctrl+x cut", until: Date.now() + 2_000 };
    setTimeout(() => this.requestRender(), 2_050);
  }

  // Selection keys in the composer that takes typing. True when one was handled.
  private draftKey(k: Key): boolean {
    const review = this.review;
    const editor = review?.visible ? review.draft : this.app().draftEditor;
    if (!editor || editor.isEmpty || !this.drafts.some((d) => d.editor === editor)) return false;
    if (k.shift) {
      const name = k.name;
      const arrow = name === "left" || name === "right";
      if (!arrow && name !== "up" && name !== "down" && name !== "home" && name !== "end")
        return false;
      if (!arrow && (k.ctrl || k.alt)) return false;
      if (
        (name === "up" || name === "down") &&
        !editor.selection &&
        !review?.visible &&
        this.app().canAdjustThinking
      )
        return false;
      if (!editor.selection) this.clearSelections();
      editor.extendSelection(name, k.ctrl || k.alt);
    } else if (!editor.selection) return false;
    else if (k.ctrl && k.name === "x") {
      this.copyText(editor.selectedText);
      editor.deleteSelection();
    } else if (k.name === "delete") editor.deleteSelection();
    else return false;
    this.requestRender();
    return true;
  }

  private copySelection(): void {
    this.copyText(this.view.selectedText());
  }

  // `what` names a copy that is not a selection (a link).
  private copyText(raw: string, what?: string): void {
    const text = raw.replace(IMAGE_CELL, "");
    if (!text) return;
    const size = what ?? `${text.length.toLocaleString()} character${text.length === 1 ? "" : "s"}`;
    const show = (result: CopyResult) => {
      this.notice = {
        text: !result.ok
          ? `not copied: ${result.reason}`
          : result.via === "system"
            ? `copied ${size}`
            : `sent ${size} to the terminal's clipboard`,
        until: Date.now() + (result.ok ? 2_000 : 4_000),
      };
      this.requestRender();
      setTimeout(() => this.requestRender(), result.ok ? 2_050 : 4_050);
    };
    const copy = this.hooks.copy;
    if (!copy) {
      this.terminal.write(clipboardSequence(text));
      show({ ok: true, via: "terminal" });
      return;
    }
    copy(text).then(show, (error: unknown) =>
      show({ ok: false, reason: error instanceof Error ? error.message : String(error) }),
    );
  }
}

// A window frames its rows itself: blank rows at either end only push them apart.
function trimBlankRows(rows: string[]): string[] {
  const blank = (row: string | undefined) => row !== undefined && stripAnsi(row).trim() === "";
  let start = 0;
  let end = rows.length;
  while (start < end && blank(rows[start])) start++;
  while (end > start && blank(rows[end - 1])) end--;
  return rows.slice(start, end);
}

// 272000 → 272k, 1048576 → 1M: a window size at a glance.
function compactTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
  return String(n);
}

function sameRect_(a: Rect | undefined, b: Rect): boolean {
  return !!a && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

// How many rows the pane's content moved up since the last paint (down when negative),
// or 0 when the two paints do not line up by a shift: then the diff does the work.
function rowShift(
  before: readonly { id: string; row: number }[],
  after: readonly { id: string; row: number }[],
): number | undefined {
  if (before.length === 0 || after.length === 0) return undefined;
  const same = (a?: { id: string; row: number }, b?: { id: string; row: number }) =>
    !!a && !!b && a.id === b.id && a.row === b.row;
  let delta = before.findIndex((row) => same(row, after[0]));
  if (delta < 0) {
    const down = after.findIndex((row) => same(row, before[0]));
    if (down < 0) return undefined;
    delta = -down;
  }
  // Most of the overlap has to agree; streamed rows at the end may differ.
  let overlap = 0;
  let agree = 0;
  for (let i = 0; i < after.length; i++) {
    const old = before[i + delta];
    if (!old) continue;
    overlap++;
    if (same(old, after[i])) agree++;
  }
  return overlap > 0 && agree * 2 >= overlap ? delta : undefined;
}

// The http(s) address around an index of text, without the punctuation that ends a
// sentence or closes a bracket the address did not open.
export function webAddressAt(text: string, index: number): string | undefined {
  if (index < 0) return undefined;
  for (const match of text.matchAll(/https?:\/\/[^\s<>"'`]+/g)) {
    const start = match.index ?? 0;
    let url = match[0];
    for (;;) {
      const last = url.at(-1) ?? "";
      if (/[.,;:!?'"]/.test(last)) url = url.slice(0, -1);
      else if (last === ")" && count(url, "(") < count(url, ")")) url = url.slice(0, -1);
      else if (last === "]" && count(url, "[") < count(url, "]")) url = url.slice(0, -1);
      else break;
    }
    if (index >= start && index < start + url.length) return url;
  }
  return undefined;
}

function count(text: string, ch: string): number {
  return text.split(ch).length - 1;
}

function contains(r: Rect, x: number, y: number): boolean {
  return x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height;
}

function samePoint(a: Point, b: Point): boolean {
  return a.id === b.id && a.row === b.row && a.col === b.col;
}

function rowText(view: ScrollView, point: Point): string {
  const saved = view.selection;
  view.selection = { anchor: { ...point, col: 0 }, head: { ...point, col: 10_000 } };
  const text = view.selectedText();
  view.selection = saved;
  return text;
}

function wordAt(view: ScrollView, point: Point): ScrollView["selection"] {
  const text = rowText(view, point);
  let col = 0;
  let start = 0;
  let end = 0;
  for (const g of graphemes(text)) {
    const w = graphemeWidth(g);
    const word = /\S/.test(g);
    if (!word) {
      if (col >= point.col) break;
      start = col + w;
    }
    col += w;
    end = col;
  }
  return { anchor: { ...point, col: start }, head: { ...point, col: Math.max(start, end - 1) } };
}

function lineAt(view: ScrollView, point: Point): ScrollView["selection"] {
  return view.lineAround(point);
}
