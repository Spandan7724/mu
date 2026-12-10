import { describe, expect, test } from "bun:test";
import { stringWidth } from "@mu-agent/tui";
import { imageCells, imageSize, KittyImages, kittyPlaceholdersSupported } from "./images.ts";

// A PNG header with the given size: signature, then IHDR's length, type, width, height.
function png(width: number, height: number): string {
  const bytes = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0);
  bytes.writeUInt32BE(13, 8);
  bytes.write("IHDR", 12, "latin1");
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes.toString("base64");
}

describe("kitty images", () => {
  test("reads the pixel size of PNG, JPEG and GIF headers", () => {
    expect(imageSize({ mimeType: "image/png", data: png(7680, 4320) })).toEqual({
      width: 7680,
      height: 4320,
    });
    // SOI, an APP0 segment, then SOF0 with height 300 and width 400.
    const jpeg = Buffer.from([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0x2c,
      0x01, 0x90, 0x03,
    ]);
    expect(imageSize({ mimeType: "image/jpeg", data: jpeg.toString("base64") })).toEqual({
      width: 400,
      height: 300,
    });
    const gif = Buffer.from("GIF89a\x20\x00\x10\x00", "latin1");
    expect(imageSize({ mimeType: "image/gif", data: gif.toString("base64") })).toEqual({
      width: 32,
      height: 16,
    });
  });

  test("fits the image in the room, keeping its shape", () => {
    expect(imageCells({ width: 128, height: 128 }, 80, 20)).toEqual({ cols: 15, rows: 8 });
    // A wide image takes the room; a tall one is held to the rows.
    expect(imageCells({ width: 7680, height: 4320 }, 80, 30)).toEqual({ cols: 80, rows: 23 });
    expect(imageCells({ width: 1000, height: 4000 }, 80, 20)).toEqual({ cols: 10, rows: 20 });
  });

  test("draws placeholder rows a column per cell and sends the image once", () => {
    const images = new KittyImages();
    const source = { mimeType: "image/png", data: png(256, 128) };
    const rows = images.rows(source, 80, 20) ?? [];
    expect(rows.length).toBe(7);
    for (const row of rows) expect(stringWidth(row)).toBe(29);
    const sent = images.takeTransmissions();
    expect(sent).toContain("\u001b_Ga=T,U=1,f=100");
    expect(sent).toContain("c=29,r=7");
    // Drawn again (a rebuild, or the same image recalled): nothing new is sent.
    expect(images.rows({ ...source }, 80, 20)).toEqual(rows);
    expect(images.takeTransmissions()).toBe("");
    expect(images.release()).toContain("a=d,d=I");
  });

  test("leaves what it cannot show to the text marker", () => {
    const images = new KittyImages();
    expect(images.rows({ mimeType: "image/jpeg", data: "/9j/AAAA" }, 80, 20)).toBeUndefined();
    expect(images.rows({ mimeType: "image/png", data: "iVBORw0KGgo=" }, 80, 20)).toBeUndefined();
  });

  test("passes through tmux and follows the terminal", () => {
    const images = new KittyImages(true);
    images.rows({ mimeType: "image/png", data: png(9, 9) }, 80, 20);
    expect(images.takeTransmissions().startsWith("\u001bPtmux;\u001b\u001b_G")).toBe(true);
    expect(kittyPlaceholdersSupported({ TERM: "xterm-kitty" })).toBe(true);
    expect(kittyPlaceholdersSupported({ TERM_PROGRAM: "ghostty" })).toBe(true);
    expect(kittyPlaceholdersSupported({ TERM: "xterm-256color" })).toBe(false);
    expect(kittyPlaceholdersSupported({ TERM: "xterm-kitty", MU_IMAGES: "off" })).toBe(false);
  });
});
