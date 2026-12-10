import {
  type CellColor,
  type CellStyle,
  CONTINUATION,
  isRgb,
  ScreenBuffer,
} from "./screen-buffer.ts";

function colorParams(color: CellColor, background: boolean): string {
  if (isRgb(color))
    return `${background ? 48 : 38};2;${(color >> 16) & 255};${(color >> 8) & 255};${color & 255}`;
  if (color < 8) return String((background ? 40 : 30) + color);
  if (color < 16) return String((background ? 100 : 90) + color - 8);
  return `${background ? 48 : 38};5;${color}`;
}

// Full SGR for a style, starting from a reset: simple and always correct.
export function sgr(style: CellStyle): string {
  const params = ["0"];
  if (style.bold) params.push("1");
  if (style.dim) params.push("2");
  if (style.italic) params.push("3");
  if (style.underline) params.push("4");
  if (style.inverse) params.push("7");
  if (style.strike) params.push("9");
  if (style.fg !== undefined) params.push(colorParams(style.fg, false));
  if (style.bg !== undefined) params.push(colorParams(style.bg, true));
  return `\u001b[${params.join(";")}m`;
}

const linkOpen = (url: string) => `\u001b]8;;${url}\u001b\\`;
const LINK_CLOSE = "\u001b]8;;\u001b\\";

// Bytes that turn `previous` into `next` on the terminal. Without a previous screen (or at
// another size) it clears and paints everything. Ends with the pen reset, so writes that
// follow start from the default style.
export function diffScreens(previous: ScreenBuffer | undefined, next: ScreenBuffer): string {
  const table = next.table;
  let out = "";
  let prev = previous;
  if (!prev || prev.width !== next.width || prev.height !== next.height || prev.table !== table) {
    out += "\u001b[0m\u001b[H\u001b[2J";
    prev = new ScreenBuffer(next.width, next.height, table);
  }
  let pen = 0;
  let link: string | undefined;
  let cx = -1;
  let cy = -1;
  const width = next.width;
  for (let y = 0; y < next.height; y++) {
    let x = 0;
    while (x < width) {
      const i = y * width + x;
      if (next.chars[i] === prev.chars[i] && next.styles[i] === prev.styles[i]) {
        x++;
        continue;
      }
      // A changed continuation cell is rewritten through its leading half.
      if (next.chars[i] === CONTINUATION && x > 0) x--;
      if (cx !== x || cy !== y) out += `\u001b[${y + 1};${x + 1}H`;
      // Write the run of cells up to the next stretch that is unchanged.
      while (x < width) {
        const j = y * width + x;
        const same = next.chars[j] === prev.chars[j] && next.styles[j] === prev.styles[j];
        if (same && runIsSame(prev, next, y, x, 4)) break;
        const char = next.chars[j] ?? " ";
        if (char === CONTINUATION) {
          x++;
          continue;
        }
        const id = next.styles[j] ?? 0;
        if (id !== pen) {
          const style = table.get(id);
          out += sgr(style);
          if (style.link !== link) {
            out += style.link ? linkOpen(style.link) : LINK_CLOSE;
            link = style.link;
          }
          pen = id;
        }
        out += char;
        x++;
      }
      // A write into the last column leaves the cursor waiting to wrap.
      cx = x >= width ? -1 : x;
      cy = y;
    }
  }
  if (pen !== 0) out += "\u001b[0m";
  if (link) out += LINK_CLOSE;
  return out;
}

function runIsSame(
  prev: ScreenBuffer,
  next: ScreenBuffer,
  y: number,
  x: number,
  length: number,
): boolean {
  for (let k = x; k < Math.min(next.width, x + length); k++) {
    const j = y * next.width + k;
    if (next.chars[j] !== prev.chars[j] || next.styles[j] !== prev.styles[j]) return false;
  }
  return true;
}
