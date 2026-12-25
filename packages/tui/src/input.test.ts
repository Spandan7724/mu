import { describe, expect, test } from "bun:test";
import { InputDecoder, type InputEvent, PasteBurstDetector } from "./input.ts";

const ESC = "\u001b";

function keys(events: InputEvent[]): string[] {
  return events.filter((e) => e.type === "key").map((e) => (e.type === "key" ? e.key.name : ""));
}

describe("InputDecoder", () => {
  test("decodes SGR wheel reports as scroll events, with or without modifiers", () => {
    const events = new InputDecoder().push(`${ESC}[<64;10;5M${ESC}[<65;3;7M${ESC}[<84;1;1M`);
    expect(events).toEqual([
      { type: "scroll", direction: "up", column: 10, row: 5 },
      { type: "scroll", direction: "down", column: 3, row: 7 },
      { type: "scroll", direction: "up", column: 1, row: 1 },
    ]);
  });

  test("a terminal's late reply to a query is swallowed, never typed", () => {
    const decoder = new InputDecoder();
    const first = decoder.push(`a${ESC}]11;rgb:fafa/fa`);
    const rest = decoder.push(`fa/fafa${ESC}\\${ESC}[?1;2;4c${ESC}]11;rgb:0/0/0\u0007b`);
    const keys = [...first, ...rest].filter((event) => event.type === "key");
    expect(keys.map((event) => event.type === "key" && event.key.text)).toEqual(["a", "b"]);
    expect([...first, ...rest].filter((event) => event.type === "unknown")).toHaveLength(3);
  });

  test("alt+] is still a key press, once the idle flush rules out a reply", () => {
    const decoder = new InputDecoder();
    expect(decoder.push(`${ESC}]`)).toEqual([]);
    expect(decoder.flushPending()).toEqual([
      { type: "key", key: { name: "]", ctrl: false, alt: true, shift: false } },
    ]);
  });

  test("consumes clicks, releases and horizontal wheel without producing keys", () => {
    const events = new InputDecoder().push(`${ESC}[<0;4;4M${ESC}[<0;4;4m${ESC}[<66;1;1Mx`);
    expect(events.map((event) => event.type)).toEqual(["unknown", "unknown", "unknown", "key"]);
    expect(keys(events)).toEqual(["x"]);
  });

  test("waits for a mouse report split across reads", () => {
    const decoder = new InputDecoder();
    expect(decoder.push(`${ESC}[<64;1`)).toEqual([]);
    expect(decoder.push(";2M")).toEqual([{ type: "scroll", direction: "up", column: 1, row: 2 }]);
  });

  test("a malformed mouse report is dropped instead of stalling input", () => {
    const events = new InputDecoder().push(`${ESC}[<6xa`);
    expect(events[0]).toEqual({ type: "unknown", raw: `${ESC}[<6x` });
    expect(keys(events)).toEqual(["a"]);
  });

  test("alt with an arrow reads the same in every way terminals send it", () => {
    for (const up of [`${ESC}[1;3A`, `${ESC}[1;9A`, `${ESC}${ESC}[A`, `${ESC}${ESC}OA`])
      expect(new InputDecoder().push(up)).toEqual([
        { type: "key", key: { name: "up", ctrl: false, alt: true, shift: false } },
      ]);
  });

  test("escape right before another key is still escape", () => {
    expect(keys(new InputDecoder().push(`${ESC}${ESC}`))).toEqual(["escape"]);
    expect(keys(new InputDecoder().push(`${ESC}${ESC}x`))[0]).toBe("escape");
  });

  test("decodes printable characters with their text", () => {
    const events = new InputDecoder().push("hi");
    expect(keys(events)).toEqual(["h", "i"]);
    expect(events[0]?.type === "key" && events[0].key.text).toBe("h");
  });

  test("decodes return, tab and backspace", () => {
    expect(keys(new InputDecoder().push("\r\t"))).toEqual(["return", "tab", "backspace"]);
  });

  test("decodes ctrl combinations", () => {
    const events = new InputDecoder().push("\u0003"); // Ctrl+C
    expect(events[0]?.type === "key" && events[0].key.name).toBe("c");
    expect(events[0]?.type === "key" && events[0].key.ctrl).toBe(true);
  });

  test("Ctrl+J decodes as a plain ctrl combo, not Enter", () => {
    const events = new InputDecoder().push("\n"); // Ctrl+J / bare LF
    expect(events[0]?.type === "key" && events[0].key.name).toBe("j");
    expect(events[0]?.type === "key" && events[0].key.ctrl).toBe(true);
    // CR remains the only byte that decodes as Enter.
    expect(keys(new InputDecoder().push("\r"))).toEqual(["return"]);
  });

  test("decodes arrow keys", () => {
    expect(keys(new InputDecoder().push(`${ESC}[A${ESC}[B${ESC}[C${ESC}[D`))).toEqual([
      "up",
      "down",
      "right",
      "left",
    ]);
  });

  test("decodes modified arrows", () => {
    const events = new InputDecoder().push(`${ESC}[1;5A`); // Ctrl+Up
    expect(events[0]?.type === "key" && events[0].key.name).toBe("up");
    expect(events[0]?.type === "key" && events[0].key.ctrl).toBe(true);

    const altEvents = new InputDecoder().push(`${ESC}[1;3A`); // Alt+Up
    expect(altEvents[0]?.type === "key" && altEvents[0].key.name).toBe("up");
    expect(altEvents[0]?.type === "key" && altEvents[0].key.alt).toBe(true);
  });

  test("decodes home/end/delete", () => {
    expect(keys(new InputDecoder().push(`${ESC}[3~${ESC}[5~`))).toEqual(["delete", "pageup"]);
  });

  test("decodes the kitty keyboard protocol", () => {
    const events = new InputDecoder().push(`${ESC}[97;5u`); // Ctrl+a
    expect(events[0]?.type === "key" && events[0].key.name).toBe("a");
    expect(events[0]?.type === "key" && events[0].key.ctrl).toBe(true);
  });

  test("alt+character is decoded as alt", () => {
    const events = new InputDecoder().push(`${ESC}b`);
    expect(events[0]?.type === "key" && events[0].key.name).toBe("b");
    expect(events[0]?.type === "key" && events[0].key.alt).toBe(true);
  });

  test("modified enter keeps the 'return' name (kitty + alt-prefix)", () => {
    const shiftEnter = new InputDecoder().push(`${ESC}[13;2u`); // Shift+Enter
    expect(shiftEnter[0]?.type === "key" && shiftEnter[0].key.name).toBe("return");
    expect(shiftEnter[0]?.type === "key" && shiftEnter[0].key.shift).toBe(true);
    // Control code must not leak into printable text.
    expect(shiftEnter[0]?.type === "key" && shiftEnter[0].key.text).toBeUndefined();

    const ctrlEnter = new InputDecoder().push(`${ESC}[13;5u`); // Ctrl+Enter
    expect(ctrlEnter[0]?.type === "key" && ctrlEnter[0].key.name).toBe("return");
    expect(ctrlEnter[0]?.type === "key" && ctrlEnter[0].key.ctrl).toBe(true);

    const altEnter = new InputDecoder().push(`${ESC}\r`); // Alt+Enter (ESC + CR)
    expect(altEnter[0]?.type === "key" && altEnter[0].key.name).toBe("return");
    expect(altEnter[0]?.type === "key" && altEnter[0].key.alt).toBe(true);
  });

  test("xterm modifyOtherKeys reports modified enter", () => {
    const ctrlEnter = new InputDecoder().push(`${ESC}[27;5;13~`); // Ctrl+Enter
    expect(ctrlEnter[0]?.type === "key" && ctrlEnter[0].key.name).toBe("return");
    expect(ctrlEnter[0]?.type === "key" && ctrlEnter[0].key.ctrl).toBe(true);
    expect(ctrlEnter[0]?.type === "key" && ctrlEnter[0].key.text).toBeUndefined();

    const shiftEnter = new InputDecoder().push(`${ESC}[27;2;13~`); // Shift+Enter
    expect(shiftEnter[0]?.type === "key" && shiftEnter[0].key.name).toBe("return");
    expect(shiftEnter[0]?.type === "key" && shiftEnter[0].key.shift).toBe(true);
  });

  test("CSI Z (back-tab) decodes as Shift+Tab on every terminal", () => {
    const events = new InputDecoder().push(`${ESC}[Z`);
    expect(events[0]?.type === "key" && events[0].key.name).toBe("tab");
    expect(events[0]?.type === "key" && events[0].key.shift).toBe(true);
    expect(events[0]?.type === "key" && events[0].key.ctrl).toBe(false);
  });

  test("kitty disambiguated escape decodes as the escape key", () => {
    const events = new InputDecoder().push(`${ESC}[27u`);
    expect(events[0]?.type === "key" && events[0].key.name).toBe("escape");
    expect(events[0]?.type === "key" && events[0].key.text).toBeUndefined();
  });

  test("a lone escape waits, then flushes as the escape key", () => {
    const decoder = new InputDecoder();
    expect(decoder.push(ESC)).toEqual([]);
    const flushed = decoder.flushPendingEscape();
    expect(flushed?.type === "key" && flushed.key.name).toBe("escape");
  });

  test("multi-byte characters survive intact", () => {
    const events = new InputDecoder().push("é你🎉");
    expect(keys(events)).toEqual(["é", "你", "🎉"]);
  });
});

describe("bracketed paste", () => {
  test("a multi-line paste is one paste event, never a submit", () => {
    const events = new InputDecoder().push(`${ESC}[200~line one\nline two${ESC}[201~`);
    expect(events.length).toBe(1);
    expect(events[0]?.type).toBe("paste");
    expect(events[0]?.type === "paste" && events[0].text).toBe("line one\nline two");
    // Crucially, the embedded newline did not become a return key.
    expect(keys(events)).toEqual([]);
  });

  test("a paste split across reads is reassembled", () => {
    const decoder = new InputDecoder();
    expect(decoder.push(`${ESC}[200~first `)).toEqual([]);
    expect(decoder.push("second")).toEqual([]);
    const events = decoder.push(`${ESC}[201~`);
    expect(events[0]?.type === "paste" && events[0].text).toBe("first second");
  });

  test("a paste marker split mid-sequence is not mis-decoded", () => {
    const decoder = new InputDecoder();
    expect(decoder.push(`${ESC}[20`)).toEqual([]);
    const events = decoder.push(`0~pasted${ESC}[201~`);
    expect(events[0]?.type === "paste" && events[0].text).toBe("pasted");
  });

  test("keys before and after a paste still decode", () => {
    const events = new InputDecoder().push(`a${ESC}[200~X${ESC}[201~b`);
    expect(events.map((e) => e.type)).toEqual(["key", "paste", "key"]);
  });
});

describe("PasteBurstDetector", () => {
  test("coalesces a burst into a single flush", async () => {
    const flushed: string[] = [];
    const detector = new PasteBurstDetector((text) => flushed.push(text), 10, 3);
    detector.push("a");
    detector.push("b");
    detector.push("c");
    expect(flushed).toEqual([]);
    await Bun.sleep(25);
    expect(flushed).toEqual(["abc"]);
  });

  test("reports when the burst threshold is crossed", () => {
    const detector = new PasteBurstDetector(() => {}, 10, 3);
    expect(detector.push("a")).toBe(false);
    expect(detector.push("bc")).toBe(true);
    detector.flush();
  });
});

describe("input split across reads", () => {
  const corpus = [
    "a",
    "é",
    "日本",
    "🎉",
    `${ESC}[A`,
    `${ESC}[1;5C`,
    `${ESC}[3~`,
    `${ESC}[13;2u`,
    `${ESC}[27;5;13~`,
    `${ESC}OA`,
    `${ESC}[Z`,
    `${ESC}b`,
    `${ESC}\r`,
    `${ESC}[<64;10;5M`,
    `${ESC}[200~one\ntwo${ESC}[201~`,
    `${ESC}]11;rgb:0000/0000/0000\u0007`,
    `${ESC}]11;rgb:ffff/ffff/ffff${ESC}\\`,
    `${ESC}[?1;2c`,
    `${ESC}[?2026;2$y`,
    `${ESC}[[A`,
  ];

  test("one code point per read decodes exactly as one read does", () => {
    for (const sequence of corpus) {
      const input = `${sequence}z`;
      const whole = new InputDecoder().push(input);
      const decoder = new InputDecoder();
      const split: InputEvent[] = [];
      for (const char of input) split.push(...decoder.push(char));
      expect([sequence, split]).toEqual([sequence, whole]);
      expect(decoder.pending).toBe("");
    }
  });

  test("a sequence this decoder does not know never stalls later input", () => {
    for (const unknown of [`${ESC}[?2026;2$y`, `${ESC}[0 q`, `${ESC}[!p`, `${ESC}[[B`]) {
      const decoder = new InputDecoder();
      const events = [...decoder.push(unknown), ...decoder.push("hi")];
      expect([unknown, keys(events)]).toEqual([unknown, ["h", "i"]]);
      expect(decoder.pending).toBe("");
    }
  });

  test("a control byte inside a CSI ends it rather than swallowing what follows", () => {
    const events = new InputDecoder().push(`${ESC}[1\rok`);
    expect(keys(events)).toEqual(["1", "return", "o", "k"]);
  });

  test("Alt+[ and Alt+O wait like Escape, then flush as Alt keys", () => {
    for (const char of ["[", "O"]) {
      const decoder = new InputDecoder();
      expect(decoder.push(`${ESC}${char}`)).toEqual([]);
      const flushed = decoder.flushPending();
      expect(flushed).toEqual([
        { type: "key", key: { name: char, ctrl: false, alt: true, shift: false } },
      ]);
      expect(keys(decoder.push("x"))).toEqual(["x"]);
    }
  });

  test("a terminal reply split after ESC ] is not typed into the composer", () => {
    const decoder = new InputDecoder();
    const events = [
      ...decoder.push(`${ESC}]`),
      ...decoder.push("11"),
      ...decoder.push(";rgb:0000/0000/0000\u0007"),
    ];
    expect(events).toEqual([{ type: "unknown", raw: `${ESC}]11;rgb:0000/0000/0000\u0007` }]);
  });

  test("a held ESC ] that goes idle was Alt+] and typing", () => {
    const decoder = new InputDecoder();
    expect(decoder.push(`${ESC}]4`)).toEqual([]);
    expect(decoder.flushPending().map((e) => (e.type === "key" ? e.key : e))).toEqual([
      { name: "]", ctrl: false, alt: true, shift: false },
      { name: "4", ctrl: false, alt: false, shift: false, text: "4" },
    ]);
  });

  test("an idle flush drops a sequence that never finished", () => {
    const decoder = new InputDecoder();
    expect(decoder.push(`${ESC}]11;rgb:00`)).toEqual([]);
    expect(decoder.flushPending()).toEqual([{ type: "unknown", raw: `${ESC}]11;rgb:00` }]);
    expect(keys(decoder.push("ok"))).toEqual(["o", "k"]);
  });

  test("an idle flush leaves a paste in progress alone", () => {
    const decoder = new InputDecoder();
    decoder.push(`${ESC}[200~half`);
    expect(decoder.flushPending()).toEqual([]);
    expect(decoder.push(` done${ESC}[201~`)).toEqual([{ type: "paste", text: "half done" }]);
  });
});
