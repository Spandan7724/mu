// Inline images for the fullscreen view, through the kitty graphics protocol's Unicode
// placeholders: the image is sent to the terminal once, and the screen shows it as
// ordinary cells (U+10EEEE with diacritics naming the row and column, the foreground
// colour naming the image). Cells scroll, clip, sit under floating windows and diff like
// text, so nothing else in the view has to know about images. kitty (0.28+) and Ghostty
// draw them; elsewhere the transcript keeps its text marker (`[image: image/png]`).
// PNG only: the protocol takes PNG as it is, and decoding JPEG would need a dependency.

export interface ImageSource {
  // Base64.
  data: string;
  mimeType: string;
}

const PLACEHOLDER = "\u{10EEEE}";
// The first entries of kitty's rowcolumn-diacritics.txt: diacritic n means row (or
// column) n. Every cell carries both, so a row the diff redraws from its middle still
// lands in the right place.
const DIACRITICS = [
  0x0305, 0x030d, 0x030e, 0x0310, 0x0312, 0x033d, 0x033e, 0x033f, 0x0346, 0x034a, 0x034b, 0x034c,
  0x0350, 0x0351, 0x0352, 0x0357, 0x035b, 0x0363, 0x0364, 0x0365, 0x0366, 0x0367, 0x0368, 0x0369,
  0x036a, 0x036b, 0x036c, 0x036d, 0x036e, 0x036f, 0x0483, 0x0484, 0x0485, 0x0486, 0x0487, 0x0592,
  0x0593, 0x0594, 0x0595, 0x0597, 0x0598, 0x0599, 0x059c, 0x059d, 0x059e, 0x059f, 0x05a0, 0x05a1,
  0x05a8, 0x05a9, 0x05ab, 0x05ac, 0x05af, 0x05c4, 0x0610, 0x0611, 0x0612, 0x0613, 0x0614, 0x0615,
  0x0616, 0x0617, 0x0657, 0x0658, 0x0659, 0x065a, 0x065b, 0x065d, 0x065e, 0x06d6, 0x06d7, 0x06d8,
  0x06d9, 0x06da, 0x06db, 0x06dc, 0x06df, 0x06e0, 0x06e1, 0x06e2, 0x06e4, 0x06e7, 0x06e8, 0x06eb,
  0x06ec, 0x0730, 0x0732, 0x0733, 0x0735, 0x0736, 0x073a, 0x073d, 0x073f, 0x0740, 0x0741, 0x0743,
  0x0745, 0x0747, 0x0749, 0x074a,
].map((code) => String.fromCodePoint(code));
const MAX_CELLS = DIACRITICS.length;
// Cells are about twice as tall as they are wide; the terminal is not asked.
const CELL_ASPECT = 0.5;
const CHUNK = 4096;

// Pixel size from the file's header: PNG's IHDR, a JPEG frame header, GIF's screen.
export function imageSize(source: ImageSource): { width: number; height: number } | undefined {
  let bytes: Uint8Array;
  try {
    // Headers sit near the start; JPEG frames can follow large metadata.
    bytes = Buffer.from(source.data.slice(0, 87_384), "base64");
  } catch {
    return undefined;
  }
  const u16 = (i: number) => ((bytes[i] ?? 0) << 8) | (bytes[i + 1] ?? 0);
  const u32 = (i: number) => u16(i) * 65_536 + u16(i + 2);
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47)
    return { width: u32(16), height: u32(20) };
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46)
    return {
      width: (bytes[6] ?? 0) | ((bytes[7] ?? 0) << 8),
      height: (bytes[8] ?? 0) | ((bytes[9] ?? 0) << 8),
    };
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    let i = 2;
    while (i + 9 < bytes.length) {
      if (bytes[i] !== 0xff) return undefined;
      const marker = bytes[i + 1] ?? 0;
      // Start-of-frame markers, not DHT (C4), JPG (C8) or DAC (CC).
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc)
        return { width: u16(i + 7), height: u16(i + 5) };
      i += 2 + u16(i + 2);
    }
  }
  return undefined;
}

export function isPng(source: ImageSource): boolean {
  return source.mimeType === "image/png" || source.data.startsWith("iVBORw0KGgo");
}

// Terminals that draw placeholders. MU_IMAGES=kitty forces them on, MU_IMAGES=off off.
export function kittyPlaceholdersSupported(env: Record<string, string | undefined>): boolean {
  if (env.MU_IMAGES === "off") return false;
  if (env.MU_IMAGES === "kitty") return true;
  return (
    env.KITTY_WINDOW_ID !== undefined ||
    env.TERM === "xterm-kitty" ||
    env.TERM_PROGRAM === "ghostty" ||
    env.GHOSTTY_RESOURCES_DIR !== undefined
  );
}

// The cells an image takes: as wide as its pixels would be at about 9 pixels a column,
// no wider than the room, no taller than `maxRows`.
export function imageCells(
  size: { width: number; height: number },
  maxCols: number,
  maxRows: number,
): { cols: number; rows: number } {
  const room = Math.max(1, Math.min(maxCols, MAX_CELLS));
  let cols = Math.max(1, Math.min(room, Math.ceil(size.width / 9)));
  let rows = Math.max(1, Math.round((cols * size.height * CELL_ASPECT) / Math.max(1, size.width)));
  const tallest = Math.max(1, Math.min(maxRows, MAX_CELLS));
  if (rows > tallest) {
    rows = tallest;
    cols = Math.max(
      1,
      Math.min(room, Math.round((rows * size.width) / (size.height * CELL_ASPECT))),
    );
  }
  return { cols, rows };
}

// FNV-1a over the data: the same image (a screenshot recalled from history) is sent once.
function hash(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

export class KittyImages {
  private placed = new Map<number, { id: number; cols: number; rows: number }>();
  private keys = new WeakMap<ImageSource, number>();
  private pending: string[] = [];
  private nextId: number;

  constructor(private readonly tmux = false) {
    // Image ids are shared by everything in the terminal window: start somewhere random.
    this.nextId = 1 + Math.floor(Math.random() * 0xfff000);
  }

  // Rows of placeholder cells showing the image, or undefined when it cannot be shown
  // (not a PNG, or its size is unreadable): the caller keeps its text marker.
  rows(source: ImageSource, maxCols: number, maxRows: number): string[] | undefined {
    if (!isPng(source)) return undefined;
    // The same object is drawn on every rebuild; only a new one is hashed.
    let key = this.keys.get(source);
    if (key === undefined) {
      key = hash(source.data) ^ source.data.length;
      this.keys.set(source, key);
    }
    let placed = this.placed.get(key);
    if (!placed) {
      const size = imageSize(source);
      if (!size || size.width === 0 || size.height === 0) return undefined;
      // The size is fixed when the image is first sent; a narrower window clips it.
      const cells = imageCells(size, maxCols, maxRows);
      placed = { id: this.nextId++ & 0xffffff || 1, ...cells };
      this.placed.set(key, placed);
      this.transmit(placed, source.data);
    }
    const { id, cols, rows } = placed;
    const colour = `\u001b[38;2;${(id >> 16) & 255};${(id >> 8) & 255};${id & 255}m`;
    const out: string[] = [];
    for (let row = 0; row < rows; row++) {
      let cells = "";
      for (let col = 0; col < cols; col++)
        cells += PLACEHOLDER + (DIACRITICS[row] ?? "") + (DIACRITICS[col] ?? "");
      out.push(`${colour}${cells}\u001b[39m`);
    }
    return out;
  }

  // What to write before the next frame: images placed since the last call.
  takeTransmissions(): string {
    const out = this.pending.join("");
    this.pending = [];
    return out;
  }

  // Frees every image this view sent (it is closing).
  release(): string {
    const out = [...this.placed.values()]
      .map(({ id }) => this.wrap(`\u001b_Ga=d,d=I,i=${id},q=2\u001b\\`))
      .join("");
    this.placed.clear();
    return out;
  }

  private transmit(placed: { id: number; cols: number; rows: number }, data: string): void {
    for (let at = 0; at < data.length; at += CHUNK) {
      const more = at + CHUNK < data.length ? 1 : 0;
      const chunk = data.slice(at, at + CHUNK);
      const keys =
        at === 0
          ? `a=T,U=1,f=100,t=d,i=${placed.id},c=${placed.cols},r=${placed.rows},q=2,m=${more}`
          : `m=${more}`;
      this.pending.push(this.wrap(`\u001b_G${keys};${chunk}\u001b\\`));
    }
  }

  // Inside tmux the commands pass through to the terminal (tmux's allow-passthrough).
  private wrap(command: string): string {
    return this.tmux
      ? `\u001bPtmux;${command.replaceAll("\u001b", "\u001b\u001b")}\u001b\\`
      : command;
  }
}

// The images the app draws through, when the view supports them (set by the fullscreen
// surface; inline output never draws images).
let active: KittyImages | undefined;
export function setInlineImages(images: KittyImages | undefined): void {
  active = images;
}
export function inlineImageRows(
  source: ImageSource,
  maxCols: number,
  maxRows: number,
): string[] | undefined {
  return active?.rows(source, maxCols, maxRows);
}

// A placeholder cell, for copy and find to leave out.
export const IMAGE_CELL = /\u{10EEEE}[̀-߿]*/gu;
