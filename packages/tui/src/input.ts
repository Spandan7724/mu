// Input decoder: an escape-sequence state machine over raw stdin bytes.
// Handles bracketed paste (so a multi-line paste never submits), the kitty
// keyboard protocol, and paste-burst coalescing.

export interface Key {
  name: string; // "a", "return", "up", "escape", …
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  // Printable text this key produced, if any.
  text?: string;
}

export type InputEvent =
  | { type: "key"; key: Key }
  | { type: "scroll"; direction: "up" | "down"; column: number; row: number }
  | { type: "paste"; text: string }
  | MouseInput
  | { type: "focus"; focused: boolean }
  | { type: "unknown"; raw: string };

// Mouse reports and focus changes, decoded only for a surface that asks for them.
export interface MouseInput {
  type: "mouse";
  action: "press" | "release" | "drag" | "move";
  button: "left" | "middle" | "right" | "none";
  // 1-based, as the terminal reports them.
  column: number;
  row: number;
  shift: boolean;
  alt: boolean;
  ctrl: boolean;
}

const PASTE_START = "\u001b[200~";
const PASTE_END = "\u001b[201~";

const SIMPLE: Record<string, string> = {
  "\r": "return",
  "\t": "tab",
  "\u007f": "backspace",
  "\b": "backspace",
  " ": "space",
};

const CSI_FINAL: Record<string, string> = {
  A: "up",
  B: "down",
  C: "right",
  D: "left",
  H: "home",
  F: "end",
};

const CSI_TILDE: Record<string, string> = {
  "1": "home",
  "2": "insert",
  "3": "delete",
  "4": "end",
  "5": "pageup",
  "6": "pagedown",
};

function modifiersFrom(param: number | undefined): Pick<Key, "ctrl" | "alt" | "shift"> {
  // xterm encodes modifiers as 1 + bitmask (shift 1, alt 2, ctrl 4).
  const mask = (param ?? 1) - 1;
  return {
    shift: (mask & 1) !== 0,
    alt: (mask & 2) !== 0,
    ctrl: (mask & 4) !== 0,
  };
}

function plainKey(name: string, text?: string): Key {
  return { name, ctrl: false, alt: false, shift: false, ...(text !== undefined ? { text } : {}) };
}

// A keyboard-protocol report carries the raw codepoint of the key, so Enter,
// Tab, Backspace, Space, and Escape arrive as their control codes rather than
// the canonical names the rest of the app switches on. Escape (27) is not in
// SIMPLE because a bare ESC starts an escape sequence in the legacy encoding;
// here it is unambiguously the Escape key.
function keyNameForCodePoint(codePoint: number): string {
  if (codePoint === 27) return "escape";
  return SIMPLE[String.fromCodePoint(codePoint)] ?? String.fromCodePoint(codePoint);
}

// Stateful because a paste — or an escape sequence — can be split across reads.
export class InputDecoder {
  constructor(private options: { mouse?: boolean } = {}) {}

  private buffer = "";
  private pasting = false;
  private pasteBuffer = "";

  push(chunk: string): InputEvent[] {
    this.buffer += chunk;
    const events: InputEvent[] = [];

    for (;;) {
      if (this.buffer.length === 0) break;

      if (this.pasting) {
        const end = this.buffer.indexOf(PASTE_END);
        if (end === -1) {
          // The terminator may be split across reads. Hold back the longest
          // suffix that could still become one, or paste mode never ends and
          // every later keystroke is swallowed.
          let hold = Math.min(PASTE_END.length - 1, this.buffer.length);
          while (hold > 0 && !PASTE_END.startsWith(this.buffer.slice(-hold))) hold--;
          this.pasteBuffer += hold === 0 ? this.buffer : this.buffer.slice(0, -hold);
          this.buffer = hold === 0 ? "" : this.buffer.slice(-hold);
          break;
        }
        this.pasteBuffer += this.buffer.slice(0, end);
        this.buffer = this.buffer.slice(end + PASTE_END.length);
        this.pasting = false;
        events.push({ type: "paste", text: this.pasteBuffer });
        this.pasteBuffer = "";
        continue;
      }

      if (this.buffer.startsWith(PASTE_START)) {
        this.buffer = this.buffer.slice(PASTE_START.length);
        this.pasting = true;
        continue;
      }
      // A partial paste marker: wait for the rest rather than mis-decoding it.
      if (PASTE_START.startsWith(this.buffer)) break;

      const event = this.decodeOne();
      if (!event) break; // incomplete sequence
      events.push(event);
    }

    return events;
  }

  private decodeOne(): InputEvent | undefined {
    const buffer = this.buffer;
    const first = buffer[0] as string;

    if (first !== "\u001b") {
      this.buffer = buffer.slice(first.length === 1 ? 1 : first.length);
      // Take a whole code point (so astral characters survive).
      const char = String.fromCodePoint(buffer.codePointAt(0) ?? 0);
      this.buffer = buffer.slice(char.length);

      if (SIMPLE[char])
        return {
          type: "key",
          key: plainKey(SIMPLE[char] as string, char === " " ? " " : undefined),
        };
      const code = char.charCodeAt(0);
      if (code < 0x20) {
        // Ctrl+letter arrives as the control code itself. Notably this is how
        // Ctrl+J (0x0A, LF) is reachable at all: LF is deliberately absent from
        // SIMPLE (unlike CR) so it falls through to here as ctrl+"j" instead of
        // colliding with Enter — real keyboards send CR for Enter under raw
        // mode, never bare LF, so this never misfires on a real Enter press.
        return {
          type: "key",
          key: { name: String.fromCharCode(code + 96), ctrl: true, alt: false, shift: false },
        };
      }
      return { type: "key", key: plainKey(char, char) };
    }

    // Lone ESC with nothing after it yet — could still become a sequence.
    if (buffer.length === 1) return undefined;

    if (buffer.startsWith("\u001b[<")) return this.decodeMouse(buffer);
    if (this.options.mouse && (buffer.startsWith("\u001b[I") || buffer.startsWith("\u001b[O"))) {
      this.buffer = buffer.slice(3);
      return { type: "focus", focused: buffer[2] === "I" };
    }

    // Could still become a terminal reply; an idle flush makes it Alt+] instead.
    if (/^\]\d*$/.test(buffer.slice(1))) return undefined;

    // A terminal's answer to a query (OSC 11 background) that arrived after the
    // asker stopped listening. `ESC ] digits ;` is never a key press.
    if (/^\]\d+;/.test(buffer.slice(1))) {
      const bel = buffer.indexOf("\u0007");
      const st = buffer.indexOf("\u001b\\", 2);
      const ends = [bel === -1 ? -1 : bel + 1, st === -1 ? -1 : st + 2].filter((end) => end > 0);
      if (ends.length === 0) return undefined; // incomplete reply
      const raw = buffer.slice(0, Math.min(...ends));
      this.buffer = buffer.slice(raw.length);
      return { type: "unknown", raw };
    }

    if (buffer[1] === "[") {
      // The ESC prefix is already verified, so match the remainder — that
      // keeps the control character out of the pattern itself.
      // Linux console F1–F5.
      if (buffer.slice(1) === "[[") return undefined;
      const consoleKey = /^\[\[[A-E]/.exec(buffer.slice(1));
      if (consoleKey) {
        const raw = buffer.slice(0, 1 + consoleKey[0].length);
        this.buffer = buffer.slice(raw.length);
        return { type: "unknown", raw };
      }
      // ECMA-48: parameter bytes, then intermediate bytes, then one final byte. Any
      // CSI is consumed whole, so one this decoder does not know cannot stall input.
      const match = /^\[([<=>?]?)([0-9;:]*)([\x20-\x2f]*)([\x40-\x7e])/.exec(buffer.slice(1));
      if (!match) {
        if (/^\[[<=>?]?[0-9;:]*[\x20-\x2f]*$/.test(buffer.slice(1))) return undefined;
        // Not a CSI after all (a control byte inside it): drop the introducer.
        this.buffer = buffer.slice(2);
        return { type: "unknown", raw: buffer.slice(0, 2) };
      }
      const [body, prefix, params = "", intermediates, final = ""] = match;
      const raw = buffer.slice(0, 1 + body.length);
      this.buffer = buffer.slice(raw.length);
      // Private-prefixed CSI is a terminal reply (DA1 `ESC [ ? … c`), not a key.
      if (prefix || intermediates) return { type: "unknown", raw };
      const parts = params.split(";");
      const modifiers = modifiersFrom(Number(parts[1]));

      if (final === "~") {
        // xterm modifyOtherKeys: CSI 27 ; modifier ; codepoint ~ — a modified
        // key (e.g. Ctrl+Enter as 27;5;13) that the legacy encoding could not
        // express distinctly.
        if (parts[0] === "27" && parts[2] !== undefined) {
          const codePoint = Number(parts[2]);
          if (!Number.isNaN(codePoint)) {
            const char = String.fromCodePoint(codePoint);
            const printable = codePoint >= 0x20 && !modifiers.ctrl && !modifiers.alt;
            return {
              type: "key",
              key: {
                name: keyNameForCodePoint(codePoint),
                ...modifiers,
                ...(printable ? { text: char } : {}),
              },
            };
          }
        }
        const name = CSI_TILDE[parts[0] ?? ""];
        return name ? { type: "key", key: { name, ...modifiers } } : { type: "unknown", raw };
      }
      // kitty protocol: CSI unicode-codepoint ; modifiers u
      if (final === "u") {
        const codePoint = Number(parts[0]);
        if (!Number.isNaN(codePoint)) {
          const char = String.fromCodePoint(codePoint);
          // Enter/tab/backspace/space/escape arrive here as their raw control
          // code when modified (or, for Escape, always under the disambiguate
          // flag); canonicalize the name so a modified Enter is still "return".
          const printable = codePoint >= 0x20 && !modifiers.ctrl && !modifiers.alt;
          return {
            type: "key",
            key: {
              name: keyNameForCodePoint(codePoint),
              ...modifiers,
              ...(printable ? { text: char } : {}),
            },
          };
        }
      }
      // CSI Z (CBT, "cursor backward tab") is the universal Shift+Tab
      // encoding — classic xterm behavior with no params, sent regardless of
      // kitty/modifyOtherKeys support, so this works even on terminals that
      // support neither. Reported unconditionally as shift, not derived from
      // `modifiers` (there is no modifier parameter on this sequence).
      if (final === "Z") {
        return { type: "key", key: { name: "tab", ctrl: false, alt: false, shift: true } };
      }
      const name = CSI_FINAL[final];
      if (!name) return { type: "unknown", raw };
      // iTerm2 reports Option with an arrow as Meta alone (modifier 9).
      if (parts[1] === "9") modifiers.alt = true;
      return { type: "key", key: { name, ...modifiers } };
    }

    // ESC before an arrow's own sequence is how other terminals send Alt with it.
    const arrow = buffer[1] === "\u001b" ? /^[[O]([A-DFH])/.exec(buffer.slice(2)) : null;
    if (arrow) {
      this.buffer = buffer.slice(2 + arrow[0].length);
      return { type: "key", key: { ...plainKey(CSI_FINAL[arrow[1] ?? ""] ?? ""), alt: true } };
    }

    if (buffer[1] === "O") {
      const match = /^O([A-Za-z])/.exec(buffer.slice(1));
      if (!match) return undefined;
      const raw = buffer.slice(0, 1 + match[0].length);
      this.buffer = buffer.slice(raw.length);
      const name = CSI_FINAL[match[1] ?? ""];
      return name ? { type: "key", key: plainKey(name) } : { type: "unknown", raw };
    }

    // ESC followed by a character is Alt+that character.
    const char = String.fromCodePoint(buffer.codePointAt(1) ?? 0);
    this.buffer = buffer.slice(1 + char.length);
    if (char === "\u001b") return { type: "key", key: plainKey("escape") };
    // Alt+Enter reaches here as ESC + CR on terminals without the kitty
    // protocol; canonicalize so it lands on the "return" branch too.
    return {
      type: "key",
      key: { name: SIMPLE[char] ?? char, ctrl: false, alt: true, shift: false },
    };
  }

  // SGR mouse report: ESC [ < button ; column ; row, then M (press) or m (release).
  // Only the vertical wheel is an event; every other report is consumed whole.
  private decodeMouse(buffer: string): InputEvent | undefined {
    const match = /^\[<(\d+);(\d+);(\d+)([Mm])/.exec(buffer.slice(1));
    if (!match) {
      if (/^\[<[\d;]*$/.test(buffer.slice(1))) return undefined;
      const end = buffer.slice(3).search(/[^\d;]/);
      const raw = buffer.slice(0, end < 0 ? buffer.length : 3 + end + 1);
      this.buffer = buffer.slice(raw.length);
      return { type: "unknown", raw };
    }
    const raw = buffer.slice(0, 1 + match[0].length);
    this.buffer = buffer.slice(raw.length);
    // Bits 4, 8 and 16 are the shift, alt and ctrl modifiers.
    const code = Number(match[1]);
    const button = code & ~28;
    if (match[4] === "M" && (button === 64 || button === 65)) {
      return {
        type: "scroll",
        direction: button === 64 ? "up" : "down",
        column: Number(match[2]),
        row: Number(match[3]),
      };
    }
    if (this.options.mouse && button < 64) {
      const motion = (button & 32) !== 0;
      const which = button & 3;
      return {
        type: "mouse",
        action: motion ? (which === 3 ? "move" : "drag") : match[4] === "M" ? "press" : "release",
        button: which === 0 ? "left" : which === 1 ? "middle" : which === 2 ? "right" : "none",
        column: Number(match[2]),
        row: Number(match[3]),
        shift: (code & 4) !== 0,
        alt: (code & 8) !== 0,
        ctrl: (code & 16) !== 0,
      };
    }
    return { type: "unknown", raw };
  }

  // Flushes a lone pending ESC as the Escape key. Call on an idle timer: a real
  // Escape press is indistinguishable from the start of a sequence until then.
  flushPendingEscape(): InputEvent | undefined {
    if (this.buffer === "\u001b") {
      this.buffer = "";
      return { type: "key", key: plainKey("escape") };
    }
    return undefined;
  }

  // Resolves whatever an idle timer finds still held: a lone ESC is Escape, ESC
  // with one character is that Alt key (Alt+[ and Alt+O start sequences too), a
  // held `ESC ] digits` was Alt+] and typing, and any other fragment is a
  // sequence that never finished and is dropped.
  flushPending(): InputEvent[] {
    const held = this.buffer;
    if (this.pasting || held.length === 0) return [];
    this.buffer = "";
    if (held === "\u001b") return [{ type: "key", key: plainKey("escape") }];
    if (!held.startsWith("\u001b")) return this.push(held);
    const rest = held.slice(2);
    const alt: InputEvent = {
      type: "key",
      key: { name: held[1] as string, ctrl: false, alt: true, shift: false },
    };
    if (rest.length === 0 || (held[1] === "]" && /^\d+$/.test(rest))) {
      return [alt, ...this.push(rest)];
    }
    return [{ type: "unknown", raw: held }];
  }

  get pending(): string {
    return this.buffer;
  }
}

// Coalesces a burst of fast keystrokes (a paste into a terminal without
// bracketed-paste support) into one text event, so the editor is not redrawn
// per character.
export class PasteBurstDetector {
  private pending = "";
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private onFlush: (text: string) => void,
    private windowMs = 20,
    private threshold = 3,
  ) {}

  push(text: string): boolean {
    this.pending += text;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), this.windowMs);
    return this.pending.length >= this.threshold;
  }

  flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (this.pending.length === 0) return;
    const text = this.pending;
    this.pending = "";
    this.onFlush(text);
  }

  get buffered(): string {
    return this.pending;
  }
}
