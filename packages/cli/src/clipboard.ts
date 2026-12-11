// Writes text to the user's clipboard. The system tool is the only write that can be
// confirmed; a terminal (OSC 52) or tmux write is a request the terminal may refuse.
// Over SSH the system clipboard belongs to the wrong machine, so the terminal is asked.

export type ClipboardResult =
  | { ok: true; via: "system" | "terminal" }
  | { ok: false; reason: string; cause: "too-large" | "refused" };

export interface ClipboardDeps {
  env: Record<string, string | undefined>;
  platform: NodeJS.Platform;
  // Exit code of the command fed `input` on stdin; undefined when it could not start.
  run: (command: string[], input: string) => Promise<number | undefined>;
  // Raw bytes to the user's terminal.
  writeTerminal: (data: string) => void;
}

// Terminals cap OSC 52 payloads (often around 100 KB); bigger ones are dropped silently.
const OSC52_MAX_BYTES = 100_000;

const POWERSHELL = [
  "powershell.exe",
  "-NoProfile",
  "-NonInteractive",
  "-Command",
  "[Console]::InputEncoding = [Text.Encoding]::UTF8; Set-Clipboard -Value ([Console]::In.ReadToEnd())",
];

export function systemClipboardCommands(
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform,
): string[][] {
  if (platform === "darwin") return [["pbcopy"]];
  if (platform === "win32") return [POWERSHELL];
  if (env.WSL_DISTRO_NAME) return [POWERSHELL];
  const commands: string[][] = [];
  if (env.WAYLAND_DISPLAY) commands.push(["wl-copy"]);
  if (env.DISPLAY) {
    commands.push(["xclip", "-selection", "clipboard"], ["xsel", "--clipboard", "--input"]);
  }
  return commands;
}

export function osc52(text: string): string {
  return `\u001b]52;c;${Buffer.from(text, "utf8").toString("base64")}\u0007`;
}

export async function copyToClipboard(text: string, deps: ClipboardDeps): Promise<ClipboardResult> {
  const { env } = deps;
  const remote = Boolean(env.SSH_TTY || env.SSH_CONNECTION);
  const tooLarge = Buffer.byteLength(text, "utf8") > OSC52_MAX_BYTES;

  // tmux keeps its own buffer and, with `set-clipboard`, forwards it to the terminal;
  // an OSC 52 written from inside tmux would reach only tmux.
  const viaTerminal = async (): Promise<boolean> => {
    if (env.TMUX) return (await deps.run(["tmux", "load-buffer", "-w", "-"], text)) === 0;
    if (tooLarge) return false;
    deps.writeTerminal(osc52(text));
    return true;
  };

  if (!remote) {
    for (const command of systemClipboardCommands(env, deps.platform)) {
      if ((await deps.run(command, text)) === 0) {
        if (env.TMUX) await viaTerminal();
        return { ok: true, via: "system" };
      }
    }
  }
  if (await viaTerminal()) return { ok: true, via: "terminal" };
  return {
    ok: false,
    cause: tooLarge ? "too-large" : "refused",
    reason: tooLarge
      ? "The answer is too large to send to the terminal's clipboard; /export saves it to a file."
      : remote
        ? "tmux did not accept the copy; /export saves the answer to a file."
        : "No clipboard tool worked (install wl-clipboard or xclip); /export saves the answer to a file.",
  };
}

export async function runWithInput(command: string[], input: string): Promise<number | undefined> {
  try {
    // A clipboard tool may leave a child behind to serve the selection; piping its
    // output would wait on that child.
    const child = Bun.spawn(command, { stdin: "pipe", stdout: "ignore", stderr: "ignore" });
    child.stdin.write(input);
    await child.stdin.end();
    const timer = setTimeout(() => child.kill(), 5_000);
    const code = await child.exited;
    clearTimeout(timer);
    return code;
  } catch {
    return undefined;
  }
}
