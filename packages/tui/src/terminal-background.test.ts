import { describe, expect, test } from "bun:test";
import {
  type BackgroundProbeIo,
  backgroundFromColorFgBg,
  backgroundOverride,
  detectTerminalBackground,
  parseBackgroundReply,
  probeTerminalBackground,
} from "./terminal-background.ts";

const OSC_LIGHT = "\u001b]11;rgb:fafa/fafa/fafa\u001b\\";
const DA1 = "\u001b[?1;2;4c";

// A terminal that answers the query with `replies`, one chunk each.
function fakeTerminal(replies: string[]): BackgroundProbeIo & { written: string[] } {
  const written: string[] = [];
  let handler: ((chunk: string) => void) | undefined;
  return {
    written,
    write: (data) => {
      written.push(data);
      queueMicrotask(() => {
        for (const reply of replies) handler?.(reply);
      });
    },
    onData: (next) => {
      handler = next;
      return () => {
        handler = undefined;
      };
    },
  };
}

describe("terminal background", () => {
  test("replies parse with 4- or 2-digit channels and either terminator", () => {
    expect(parseBackgroundReply(OSC_LIGHT)).toEqual([250, 250, 250]);
    expect(parseBackgroundReply("\u001b]11;rgb:1e/1e/2e\u0007")).toEqual([30, 30, 46]);
    expect(parseBackgroundReply(DA1)).toBeUndefined();
  });

  test("an override is light, dark or a hex colour", () => {
    expect(backgroundOverride("light")).toEqual([250, 250, 250]);
    expect(backgroundOverride("Dark")).toEqual([24, 24, 27]);
    expect(backgroundOverride("#fdf6e3")).toEqual([253, 246, 227]);
    expect(backgroundOverride("solarized")).toBeUndefined();
    expect(backgroundOverride(undefined)).toBeUndefined();
  });

  test("COLORFGBG names light backgrounds by palette index 7 or 15", () => {
    expect(backgroundFromColorFgBg({ COLORFGBG: "0;15" })).toEqual([250, 250, 250]);
    expect(backgroundFromColorFgBg({ COLORFGBG: "15;default;0" })).toEqual([24, 24, 27]);
    expect(backgroundFromColorFgBg({ COLORFGBG: "15;default" })).toBeUndefined();
  });

  test("the probe ends at the device reply and returns keys typed meanwhile", async () => {
    const io = fakeTerminal(["ab", OSC_LIGHT.slice(0, 9), OSC_LIGHT.slice(9), `${DA1}c`]);
    const probe = await probeTerminalBackground(io, 5_000);
    expect(io.written).toEqual(["\u001b]11;?\u001b\\\u001b[c"]);
    expect(probe).toEqual({ background: [250, 250, 250], leftover: "abc" });
  });

  test("the probe stops reading only after the data handler that saw the reply returns", async () => {
    let handler: ((chunk: string) => void) | undefined;
    let stoppedInsideHandler = false;
    let inHandler = false;
    const io: BackgroundProbeIo = {
      write: () =>
        queueMicrotask(() => {
          inHandler = true;
          handler?.(DA1);
          inHandler = false;
          handler?.("x");
        }),
      onData: (next) => {
        handler = next;
        return () => {
          if (inHandler) stoppedInsideHandler = true;
          handler = undefined;
        };
      },
    };
    const probe = await probeTerminalBackground(io, 5_000);
    expect(stoppedInsideHandler).toBe(false);
    expect(probe.leftover).toBe("x");
  });

  test("a terminal without OSC 11 answers only the device query and is not waited on", async () => {
    const started = performance.now();
    const probe = await probeTerminalBackground(fakeTerminal([DA1]), 5_000);
    expect(probe.background).toBeUndefined();
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  test("a terminal that answers nothing gives up at the timeout", async () => {
    const probe = await probeTerminalBackground(fakeTerminal([]), 20);
    expect(probe).toEqual({ background: undefined, leftover: "" });
  });

  test("detection prefers the override, then the answer, then COLORFGBG", async () => {
    const silent = fakeTerminal([DA1]);
    expect((await detectTerminalBackground({}, silent, undefined, "light")).background).toEqual([
      250, 250, 250,
    ]);
    expect(silent.written).toEqual([]);
    const ignored = fakeTerminal([DA1]);
    await detectTerminalBackground({ MU_BACKGROUND: "light" }, ignored);
    expect(ignored.written).not.toEqual([]);
    expect(
      (
        await detectTerminalBackground(
          { COLORFGBG: "0;15" },
          fakeTerminal([OSC_LIGHT.replace("fafa/fafa/fafa", "1818/1818/1b1b"), DA1]),
        )
      ).background,
    ).toEqual([24, 24, 27]);
    expect(
      (await detectTerminalBackground({ COLORFGBG: "0;15" }, fakeTerminal([DA1]))).background,
    ).toEqual([250, 250, 250]);
  });
});
