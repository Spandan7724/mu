// Terminal control. Cleanup-on-crash is installed FIRST, before raw mode is
// ever enabled: a terminal left in raw mode with a hidden cursor is the worst
// failure a TUI can inflict, and it must survive an uncaught throw or a signal.

const SHOW_CURSOR = "\u001b[?25h";
const HIDE_CURSOR = "\u001b[?25l";
const BEGIN_SYNC = "\u001b[?2026h";
const END_SYNC = "\u001b[?2026l";
const BRACKETED_PASTE_ON = "\u001b[?2004h";
const BRACKETED_PASTE_OFF = "\u001b[?2004l";

// The alternate screen leaves the main screen and its scrollback untouched until
// it is left. Mouse reporting (SGR encoding) is only ever on with it, so the main
// screen keeps native selection and wheel scrollback.
const ALTERNATE_SCREEN_ON = "\u001b[?1049h\u001b[?1000h\u001b[?1006h";
const ALTERNATE_SCREEN_OFF = "\u001b[?1006l\u001b[?1000l\u001b[?1049l";
// The fullscreen surface also reports drags (1002) and focus changes (1004).
// Rows are positioned explicitly. A bottom-row write that overruns the right edge
// (e.g. during a resize) must never scroll the grid out from under the diff writer.
const FULLSCREEN_ON = "\u001b[?1049h\u001b[?1000h\u001b[?1002h\u001b[?1006h\u001b[?1004h\u001b[?7l";
const FULLSCREEN_OFF =
  "\u001b[?7h\u001b[?1004l\u001b[?1006l\u001b[?1002l\u001b[?1000l\u001b[?1049l";

// Ask the terminal to report modified keys the legacy encoding collapses into a
// single byte — Ctrl/Shift+Enter otherwise arrive as a bare CR, indistinguishable
// from Enter. Two mechanisms because none is universal: the kitty keyboard
// protocol (disambiguate flag, push/pop) covers modern terminals (kitty, foot,
// ghostty, wezterm, alacritty, rio, recent Windows Terminal); xterm
// modifyOtherKeys covers the xterm family. A terminal honors at most one, so
// enabling both is safe, and both are commands with no reply — the input loop
// never sees stray bytes. (Terminals that support neither simply ignore these;
// the composer's backslash-continuation still inserts newlines there.)
const KEYBOARD_PROTOCOL_ON = "\u001b[>1u\u001b[>4;2m";
const KEYBOARD_PROTOCOL_OFF = "\u001b[<u\u001b[>4;0m";

export interface TerminalIo {
  write: (data: string) => void;
  columns: number;
  rows: number;
  isTty: boolean;
  setRawMode?: (raw: boolean) => void;
  onResize?: (handler: () => void) => () => void;
}

export function nodeTerminalIo(): TerminalIo {
  const stdout = process.stdout;
  const stdin = process.stdin;
  return {
    write: (data) => void stdout.write(data),
    get columns() {
      return stdout.columns ?? 80;
    },
    get rows() {
      return stdout.rows ?? 24;
    },
    isTty: Boolean(stdout.isTTY && stdin.isTTY),
    setRawMode: (raw) => {
      if (stdin.isTTY) stdin.setRawMode(raw);
    },
    onResize: (handler) => {
      stdout.on("resize", handler);
      return () => void stdout.off("resize", handler);
    },
  };
}

export class Terminal {
  private active = false;
  private alternate = false;
  private fullscreen = false;
  private cleanupHandlers: (() => void)[] = [];
  private restoreOnce = () => this.restore();

  // Invoked after the terminal is restored but before the process goes away,
  // so a surface can abort in-flight work and settle pending promises.
  onExit: ((signal: NodeJS.Signals) => void) | undefined;

  // After a suspend (SIGTSTP) and resume (SIGCONT): the modes are back on, and what was
  // on screen must be drawn again, since the shell used the terminal meanwhile.
  onResume: (() => void) | undefined;

  // Prefix of the error report written when the process dies with the terminal active.
  fatalLabel = "Fatal error";

  // Rows the hidden cursor sits above the main screen's last painted row (at the
  // composer caret, for input methods). Anything written after a frame must first
  // move down by this much.
  parkedRows = 0;
  // Width of that last row, so leaving the caret returns to where painting ended.
  parkedReturnColumn = 0;

  constructor(private io: TerminalIo = nodeTerminalIo()) {}

  get columns(): number {
    return this.io.columns;
  }

  get rows(): number {
    return this.io.rows;
  }

  get isTty(): boolean {
    return this.io.isTty;
  }

  // Install teardown before touching terminal state, so any path out of the
  // process restores the terminal.
  start(): void {
    if (this.active) return;

    // A signal handler suppresses the runtime's default termination, so each
    // one must restore the terminal and then preserve the conventional
    // signal-derived exit status — otherwise Ctrl+C leaves a live process or
    // Bun reports a successful exit after a self-signal.
    const onSignal = (signal: NodeJS.Signals) => {
      this.restore();
      this.onExit?.(signal);
      process.off(signal, onSignal);
      process.exit(128 + (signal === "SIGINT" ? 2 : 15));
    };

    process.on("exit", this.restoreOnce);
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
    process.on("uncaughtException", this.onFatal);
    process.on("unhandledRejection", this.onFatal);
    // Windows has no job control.
    const jobControl = process.platform !== "win32";
    if (jobControl) {
      process.on("SIGTSTP", this.onSuspend);
      process.on("SIGCONT", this.onContinue);
    }
    this.cleanupHandlers.push(() => {
      process.off("exit", this.restoreOnce);
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      process.off("uncaughtException", this.onFatal);
      process.off("unhandledRejection", this.onFatal);
      if (jobControl) {
        process.off("SIGTSTP", this.onSuspend);
        process.off("SIGCONT", this.onContinue);
      }
    });

    this.active = true;
    this.io.setRawMode?.(true);
    this.io.write(HIDE_CURSOR + BRACKETED_PASTE_ON + KEYBOARD_PROTOCOL_ON);
  }

  private suspended = false;

  // SIGTSTP (a shell's `kill -TSTP`, or ctrl+z where the terminal sends the signal):
  // hand the terminal back as the shell left it, then stop for real.
  private onSuspend = () => {
    if (!this.active || this.suspended) return;
    this.suspended = true;
    this.io.write(
      (this.alternate ? (this.fullscreen ? FULLSCREEN_OFF : ALTERNATE_SCREEN_OFF) : "") +
        KEYBOARD_PROTOCOL_OFF +
        BRACKETED_PASTE_OFF +
        this.unpark() +
        SHOW_CURSOR,
    );
    this.io.setRawMode?.(false);
    this.stop();
  };

  private onContinue = () => {
    if (!this.active || !this.suspended) return;
    this.suspended = false;
    this.io.setRawMode?.(true);
    this.io.write(
      HIDE_CURSOR +
        BRACKETED_PASTE_ON +
        KEYBOARD_PROTOCOL_ON +
        (this.alternate ? (this.fullscreen ? FULLSCREEN_ON : ALTERNATE_SCREEN_ON) : ""),
    );
    this.onResume?.();
  };

  // The default action of SIGTSTP, which a handler replaces; tests swap it.
  stop = () => void process.kill(process.pid, "SIGSTOP");

  private onFatal = (error: unknown) => {
    this.restore();
    // Report after restoring, so the message is readable.
    process.stderr.write(
      `\n${this.fatalLabel}: ${error instanceof Error ? error.stack : String(error)}\n`,
    );
    process.exit(1);
  };

  restore(): void {
    if (!this.active) return;
    this.active = false;
    this.setAlternateScreen(false);
    // Disable the keyboard protocols before restoring the cursor so a late key
    // release cannot leak an escape sequence onto the restored screen.
    this.io.write(KEYBOARD_PROTOCOL_OFF + BRACKETED_PASTE_OFF + this.unpark() + SHOW_CURSOR);
    this.io.setRawMode?.(false);
    for (const cleanup of this.cleanupHandlers.splice(0)) cleanup();
  }

  get isAlternateScreen(): boolean {
    return this.alternate;
  }

  setAlternateScreen(enabled: boolean, fullscreen = false): void {
    if (this.alternate === enabled) return;
    this.alternate = enabled;
    if (enabled) this.fullscreen = fullscreen;
    const on = this.fullscreen ? FULLSCREEN_ON : ALTERNATE_SCREEN_ON;
    const off = this.fullscreen ? FULLSCREEN_OFF : ALTERNATE_SCREEN_OFF;
    this.io.write(enabled ? on : off);
  }

  // Synchronized output: the terminal renders the whole frame at once instead
  // of tearing halfway through a repaint.
  frame(body: string): void {
    this.io.write(BEGIN_SYNC + body + END_SYNC);
  }

  // Raw writes land below the frame, where they always did.
  write(data: string): void {
    this.io.write(this.unpark() + data);
  }

  private unpark(): string {
    if (this.parkedRows === 0 || this.alternate) return "";
    const rows = this.parkedRows;
    this.parkedRows = 0;
    // A full last row leaves the cursor waiting to wrap; a new line is the same place.
    return this.parkedReturnColumn >= this.columns
      ? `${CURSOR.down(rows)}\r\n`
      : `${CURSOR.down(rows)}${CURSOR.toColumn(this.parkedReturnColumn + 1)}`;
  }

  // OSC 0 updates both the terminal window and tab title. Strip control
  // characters so an unusual directory name cannot terminate the sequence or
  // inject another terminal command.
  setTitle(title: string): void {
    const safe = [...title]
      .filter((character) => {
        const code = character.codePointAt(0) ?? 0;
        return code >= 0x20 && code !== 0x7f && !(code >= 0x80 && code <= 0x9f);
      })
      .join("");
    this.io.write(`\u001b]0;${safe}\u0007`);
  }

  onResize(handler: () => void): () => void {
    return this.io.onResize?.(handler) ?? (() => {});
  }
}

export const CURSOR = {
  up: (n: number) => (n > 0 ? `\u001b[${n}A` : ""),
  down: (n: number) => (n > 0 ? `\u001b[${n}B` : ""),
  toColumn: (n: number) => `\u001b[${n}G`,
  clearLine: "\u001b[2K",
  clearBelow: "\u001b[J",
};
