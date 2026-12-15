// The fullscreen welcome picture: the hands of "The Creation of Adam" in ASCII. The left
// hand is the user, the right one is mu. They reach, hesitate at the painting's gap and
// touch; the spark lights the mark. Pure drawing: the surface owns the clock and cells.

import { inflateSync } from "node:zlib";
import { mix } from "@mu-agent/tui";
import type { RGB } from "./style.ts";
import { GLYPHS, PICTURE, PICTURE_HEIGHT, PICTURE_WIDTH } from "./welcome-hands.ts";

export interface ArtColors {
  // What unlit cells fade into.
  paper: RGB;
  light: boolean;
  you: RGB;
  mu: RGB;
  flash: RGB;
  mark: RGB;
}

export interface ArtCell {
  x: number;
  y: number;
  ch: string;
  color: RGB;
  // Whose hand, where colours are too few to shade.
  side: "you" | "mu";
}

// Seconds: the hands arrive, close the gap, touch, and everything is still by DONE.
const ARRIVE = 1.9;
const REACH = 2.5;
const TOUCH = 2.75;
export const WELCOME_DONE = 5;
// The mark lights after the touch, over this long.
const MARK_FROM = TOUCH + 0.2;
const MARK_FOR = 1.1;

export const MARK = ["█▀▄▀█ █ █", "█ ▀ █ █▄█"];
export const LARGE_MARK = [
  "████  ████  ██  ██",
  "██  ██  ██  ██  ██",
  "██  ██  ██  ██  ██",
  "██      ██  ██████",
];

const W = PICTURE_WIDTH;
const H = PICTURE_HEIGHT;
// Where the fingertips meet, the rows that must show, and the least width shown.
const CONTACT = { x: 483, y: 161 };
const TOP = 68;
const BOTTOM = 262;
const SPAN = 530;
const MAX_ROWS = 34;

const clamp = (x: number) => Math.max(0, Math.min(1, x));
const easeOut = (x: number) => 1 - (1 - clamp(x)) ** 3;
const smooth = (x: number) => clamp(x) ** 2 * (3 - 2 * clamp(x));

// A repeatable random number for a cell.
function hash(a: number, b: number): number {
  let t = Math.imul(a ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(b + 0x7f4a7c15, 0xc2b2ae35);
  t = Math.imul(t ^ (t >>> 15), 0x2c1b3c6d);
  return ((t ^ (t >>> 13)) >>> 0) / 4294967296;
}

const SHAPES = GLYPHS.map(([ch, ink]) => {
  const mean = ink.reduce((n, v) => n + v, 0) / 800;
  return { ch, mean, shape: ink.map((v) => v / 100 - mean) };
});
const DARKEST = Math.max(...SHAPES.map((glyph) => glyph.mean));

// The character that best fits eight samples of a cell. Brightness and shape are judged
// apart: shape decides where an edge crosses the cell, and flat skin varies between
// characters that fit about equally (by `at`), so no letter runs on.
function fit(cell: Float32Array, at: number): string {
  let mean = 0;
  let edge = 0;
  for (const v of cell) mean += v / 8;
  for (const v of cell) edge = Math.max(edge, Math.abs(v - mean));
  const shapeWeight = 0.1 + 0.9 * clamp((edge - 0.12) * 3);
  const vary = 0.075 * (1 - clamp(edge * 2.5));
  let best = " ";
  let low = Number.POSITIVE_INFINITY;
  for (const [n, glyph] of SHAPES.entries()) {
    let error = 14 * (glyph.mean - mean * DARKEST) ** 2 + vary * hash(at, n);
    for (let i = 0; i < 8 && error < low; i++)
      error += shapeWeight * ((glyph.shape[i] as number) - (cell[i] as number) + mean) ** 2;
    if (error < low) {
      low = error;
      best = glyph.ch;
    }
  }
  return best;
}

interface Layer {
  tone: Float32Array;
  alpha: Float32Array;
}

function blur(source: Float32Array, radius: number, dx: number, dy: number): Float32Array {
  const out = new Float32Array(source.length);
  const reach = Math.ceil(radius);
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      let sum = 0;
      let weight = 0;
      for (let k = -reach; k <= reach; k++) {
        const sx = x + k * dx;
        const sy = y + k * dy;
        if (sx < 0 || sy < 0 || sx >= W || sy >= H) continue;
        const w = Math.min(1, radius + 1 - Math.abs(k));
        sum += (source[sy * W + sx] as number) * w;
        weight += w;
      }
      out[y * W + x] = sum / weight;
    }
  return out;
}

function bilinear(plane: Float32Array, x: number, y: number): number {
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  if (x0 < 0 || y0 < 0 || x0 >= W - 1 || y0 >= H - 1) return 0;
  const fx = x - x0;
  const fy = y - y0;
  const i = y0 * W + x0;
  const above = (plane[i] as number) * (1 - fx) + (plane[i + 1] as number) * fx;
  const below = (plane[i + W] as number) * (1 - fx) + (plane[i + W + 1] as number) * fx;
  return above * (1 - fy) + below * fy;
}

// Rows the picture wants at a width; fewer show it smaller.
export function handsRows(cols: number): number {
  return Math.min(MAX_ROWS, Math.ceil((BOTTOM - TOP) / (2 * (SPAN / cols))));
}

export class WelcomeArt {
  private planes: Uint8Array | undefined;
  private layers: { blur: number; hands: [Layer, Layer] } | undefined;
  private still: { key: string; cells: ArtCell[] } | undefined;

  // The picture smoothed to the spacing it is sampled at, so fine detail does not alias.
  private at(step: number): [Layer, Layer] {
    // In coarse steps: dragging a window edge should not smooth it again at every column.
    const size = Math.round(Math.max(0, (step - 1) / 2) * 4) / 4;
    if (this.layers?.blur === size) return this.layers.hands;
    this.planes ??= inflateSync(Buffer.from(PICTURE, "base64"));
    const planes = this.planes;
    const layer = (hand: 0 | 1): Layer => {
      const tone = new Float32Array(W * H);
      const alpha = new Float32Array(W * H);
      for (let i = 0; i < W * H; i++) {
        const cover = Math.min(1, (planes[(hand * 2 + 1) * W * H + i] as number) / 240);
        alpha[i] = cover;
        tone[i] = ((planes[hand * 2 * W * H + i] as number) / 248) * cover;
      }
      if (size === 0) return { tone, alpha };
      const soft = (plane: Float32Array) => blur(blur(plane, size, 1, 0), size, 0, 1);
      return { tone: soft(tone), alpha: soft(alpha) };
    };
    const hands: [Layer, Layer] = [layer(0), layer(1)];
    this.layers = { blur: size, hands };
    return hands;
  }

  // The picture `time` seconds in. The finished one is kept: the welcome screen repaints
  // at every key.
  hands(cols: number, rows: number, time: number, colors: ArtColors): ArtCell[] {
    const done = time >= WELCOME_DONE;
    const key = JSON.stringify([cols, rows, colors]);
    if (done && this.still?.key === key) return this.still.cells;
    const t = done ? Number.MAX_SAFE_INTEGER : time;
    const { paper, light, you, mu, flash } = colors;
    const step = Math.max((BOTTOM - TOP) / (rows * 2), SPAN / cols);
    const sub = step / 2;
    const layers = this.at(sub);
    const left = CONTACT.x - (cols / 2) * step;
    const top = (TOP + BOTTOM) / 2 - rows * step;

    const arrive = easeOut(t / ARRIVE);
    const touch = smooth((t - REACH) / (TOUCH - REACH));
    const after = t - TOUCH;
    const away = 1 - arrive;
    const gap = 1 - touch;
    // A small recoil when they meet; a slight unsteadiness before.
    const kick = after > 0 && after < 1.2 ? Math.sin(after * 9) * Math.exp(-after * 5) * 2.2 : 0;
    const sway = after < 0 ? Math.sin(t * 3.1) * 1.1 * gap : 0;
    // Each arm slides in and turns about its elbow.
    const poses = ([-1, 1] as const).map((side) => {
      const turn = side * (away * 0.1 + gap * 0.012);
      return {
        dx: side * (away * 120 + gap * 5 - 4 + kick),
        dy: side < 0 ? away * 34 + gap * 3 - 5 + sway : 2 - away * 30 - gap - sway,
        px: side < 0 ? 60 : 900,
        py: side < 0 ? 215 : 110,
        cos: Math.cos(-turn),
        sin: Math.sin(-turn),
      };
    });

    // The wave that leaves the fingertips when they meet.
    const ring = after > 0 ? after * 330 : -1;
    const fade = after > 0 ? Math.exp(-after * 1.5) : 0;
    const tick = Math.floor(Math.min(t, WELCOME_DONE) * 15);
    const cells: ArtCell[] = [];
    const sample = new Float32Array(8);

    for (let y = 0; y < rows; y++)
      for (let x = 0; x < cols; x++) {
        const cx = left + (x + 0.5) * step;
        const cy = top + (y + 0.5) * step * 2;
        const far = Math.hypot(cx - CONTACT.x, cy - CONTACT.y);
        let cover = 0;
        let tone = 0;
        let hand = 0;
        for (let i = 0; i < 8; i++) {
          const wx = left + x * step + ((i & 1) + 0.5) * sub;
          const wy = top + y * step * 2 + ((i >> 1) + 0.5) * sub;
          let a = 0;
          let v = 0;
          for (const [h, pose] of poses.entries()) {
            const rx = wx - pose.dx - pose.px;
            const ry = wy - pose.dy - pose.py;
            const sx = rx * pose.cos - ry * pose.sin + pose.px;
            const sy = rx * pose.sin + ry * pose.cos + pose.py;
            const layer = layers[h] as Layer;
            const alpha = bilinear(layer.alpha, sx, sy);
            if (alpha <= a) continue;
            a = alpha;
            v = bilinear(layer.tone, sx, sy);
            if (alpha > 0.2) hand = h;
          }
          cover += a / 8;
          tone += v / 8;
          // Ink is light on dark paper and shadow on light paper. Either way the darkest
          // skin keeps some, so the fingers hold together.
          sample[i] = light ? a * 1.02 - v * 0.8 : a > 0 ? a * (0.4 + 0.6 * (v / a) ** 1.25) : 0;
        }
        // The arms come out of the dark at the sides of the screen.
        const fromSide = Math.min(x + 0.5, cols - x - 0.5) / cols;
        const inPicture = Math.min(cx - 4, W - 4 - cx) / 90;
        const edge = smooth(fromSide / 0.17) * smooth(inPicture);
        const grain = hash(x, y);
        const seen = smooth((arrive * 1.5 - grain * 0.5 - (1 - fromSide * 2) * 0.1) * 1.1);
        const wave = ring >= 0 ? Math.exp(-(((far - ring) / 20) ** 2)) * fade : 0;
        const side = cover > 0.07 ? (hand ? "mu" : "you") : cx < CONTACT.x ? "you" : "mu";
        if (cover > 0.07) {
          const level = edge * seen;
          if (level < 0.06) continue;
          for (let i = 0; i < 8; i++)
            sample[i] = Math.min(1, (sample[i] as number) * (0.35 + 0.65 * level) + wave * 0.5);
          // Characters flicker while a hand forms, and where the wave passes.
          const loose =
            (seen < 0.97 && hash(x * 7 + tick, y * 13) > seen) ||
            (wave > 0.3 && hash(x + tick * 31, y) < wave * 0.5);
          const ch = loose
            ? String.fromCharCode(33 + Math.floor(hash(x + tick * 17, y + 99) * 94))
            : fit(sample, y * 1000 + x);
          if (ch === " ") continue;
          // Once they have touched, each fingertip keeps some of the other's colour.
          const across = after > 0 ? 0.5 * Math.exp(-far / 42) * smooth(after / 0.8) : 0;
          const v = tone / cover;
          let color = hand ? mix(mu, you, across) : mix(you, mu, across);
          if (light) color = mix(color, [0, 0, 0], Math.max(0, 0.35 - v * 0.5));
          else if (v > 0.72) color = mix(color, [255, 255, 255], (v - 0.72) * 1.3);
          const glow = after > 0 ? Math.exp(-far / 26) * (0.35 + 0.65 * fade) : 0;
          const strength = light ? 0.55 + 0.45 * (1 - v) : 0.28 + 0.72 * v;
          color = mix(paper, color, Math.min(1, strength * level + (wave + glow) * 0.5));
          color = mix(color, flash, Math.min(1, wave * 0.9 + glow * 0.75));
          cells.push({ x, y, ch, color, side });
        } else if (wave > 0.12 && grain < 0.5) {
          const dust = mix(side === "you" ? you : mu, flash, wave * 0.5);
          const ch = wave > 0.6 ? "+" : wave > 0.35 ? ":" : ".";
          cells.push({ x, y, ch, color: mix(paper, dust, Math.min(0.85, wave) * edge), side });
        }
      }

    const place = (px: number, py: number) => ({
      x: Math.floor((px - left) / step),
      y: Math.floor((py - top) / (step * 2)),
    });
    if (after > 0 && after < 1.3)
      for (let i = 0; i < 46; i++) {
        const life = 0.45 + hash(i, 3) * 0.8;
        if (after > life) continue;
        const angle = hash(i, 1) * Math.PI * 2;
        const thrown = ((40 + hash(i, 2) * 190) * (1 - Math.exp(-after * 2.6))) / 2.6;
        const { x, y } = place(
          CONTACT.x + Math.cos(angle) * thrown,
          CONTACT.y + Math.sin(angle) * thrown * 0.8 + 70 * after * after,
        );
        if (x < 0 || y < 0 || x >= cols || y >= rows) continue;
        const k = 1 - after / life;
        const side = i % 2 ? "you" : "mu";
        const color = mix(side === "you" ? you : mu, flash, k * 0.7);
        const ch = k > 0.7 ? "*" : k > 0.4 ? "+" : k > 0.2 ? "'" : ".";
        cells.push({ x, y, ch, color: mix(paper, color, 0.25 + 0.75 * k), side });
      }
    if (after > 0)
      cells.push({ ...place(CONTACT.x, CONTACT.y), ch: "*", color: flash, side: "mu" });
    if (done) this.still = { key, cells };
    return cells;
  }
}

// The mark lights from its middle out once the hands have touched.
export function markCells(rows: readonly string[], time: number, colors: ArtColors): ArtCell[] {
  const lit = clamp((time - MARK_FROM) / MARK_FOR);
  const width = Math.max(...rows.map((row) => row.length));
  const cells: ArtCell[] = [];
  for (const [y, row] of rows.entries())
    for (const [x, ch] of [...row].entries()) {
      const k = smooth(lit * 2 - Math.abs(x + 0.5 - width / 2) / (width / 2));
      if (ch === " " || k <= 0.02) continue;
      const color =
        k < 0.6
          ? mix(colors.paper, colors.flash, k / 0.6)
          : mix(colors.flash, colors.mark, (k - 0.6) / 0.4);
      cells.push({ x, y, ch, color, side: "mu" });
    }
  return cells;
}

export function markLit(time: number): boolean {
  return time >= MARK_FROM + MARK_FOR;
}
