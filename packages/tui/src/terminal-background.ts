import type { RGB } from "./style.ts";

// OSC 11 asks for the background colour; DA1 follows because every terminal
// answers it, so its reply marks the end of the answers and terminals without
// OSC 11 cost a round trip rather than the timeout.
const QUERY = "\u001b]11;?\u001b\\\u001b[c";
// biome-ignore lint/suspicious/noControlCharactersInRegex: parsing terminal replies requires it
const BACKGROUND_REPLY = /\u001b\]11;rgb:([0-9a-f]+)\/([0-9a-f]+)\/([0-9a-f]+)(?:\u0007|\u001b\\)/i;
// biome-ignore lint/suspicious/noControlCharactersInRegex: parsing terminal replies requires it
const DEVICE_REPLY = /\u001b\[\?[0-9;]*c/;

const LIGHT: RGB = [250, 250, 250];
const DARK: RGB = [24, 24, 27];

// Channels are 1–4 hex digits, each scaled by its own length.
export function parseBackgroundReply(text: string): RGB | undefined {
  const match = BACKGROUND_REPLY.exec(text);
  if (!match) return undefined;
  return [match[1], match[2], match[3]].map((hex) =>
    Math.round((Number.parseInt(hex as string, 16) / (16 ** (hex as string).length - 1)) * 255),
  ) as unknown as RGB;
}

// An application's override (`light`, `dark` or `#rrggbb`) for terminals that answer
// wrongly or not at all.
export function backgroundOverride(override: string | undefined): RGB | undefined {
  const value = override?.trim().toLowerCase();
  if (!value) return undefined;
  if (value === "light") return LIGHT;
  if (value === "dark") return DARK;
  const hex = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/.exec(value);
  if (!hex) return undefined;
  return [hex[1], hex[2], hex[3]].map((part) =>
    Number.parseInt(part as string, 16),
  ) as unknown as RGB;
}

// COLORFGBG (`fg;bg`, set by rxvt, Konsole and others) names the background by
// palette index: 7 and 15 are light, the rest dark.
export function backgroundFromColorFgBg(env: Record<string, string | undefined>): RGB | undefined {
  const last = env.COLORFGBG?.split(";").at(-1);
  if (last === undefined || !/^\d+$/.test(last)) return undefined;
  return last === "7" || last === "15" ? LIGHT : DARK;
}

export interface BackgroundProbeIo {
  write: (data: string) => void;
  onData: (handler: (chunk: string) => void) => () => void;
}

export interface BackgroundProbe {
  background: RGB | undefined;
  // Input that arrived during the probe and is not one of its replies.
  leftover: string;
}

export function probeTerminalBackground(
  io: BackgroundProbeIo,
  timeoutMs = 300,
): Promise<BackgroundProbe> {
  return new Promise((resolve) => {
    let buffer = "";
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stop();
      const background = parseBackgroundReply(buffer);
      resolve({
        background,
        leftover: buffer.replace(BACKGROUND_REPLY, "").replace(DEVICE_REPLY, ""),
      });
    };
    const stop = io.onData((chunk) => {
      buffer += chunk;
      // Not from inside the data handler: under Bun, stdin paused there and read
      // straight after by the caller delivers nothing more, so the app gets no keys.
      if (DEVICE_REPLY.test(buffer)) {
        clearTimeout(timer);
        timer = setTimeout(finish, 0);
      }
    });
    let timer = setTimeout(finish, timeoutMs);
    io.write(QUERY);
  });
}

export function nodeBackgroundProbeIo(): BackgroundProbeIo {
  return {
    write: (data) => void process.stdout.write(data),
    onData: (handler) => {
      const listener = (chunk: Buffer | string) => handler(String(chunk));
      process.stdin.on("data", listener);
      process.stdin.resume();
      return () => {
        process.stdin.off("data", listener);
        process.stdin.pause();
      };
    },
  };
}

// The override wins; then the terminal's answer; then COLORFGBG; otherwise the
// dark defaults stand.
export async function detectTerminalBackground(
  env: Record<string, string | undefined>,
  io: BackgroundProbeIo,
  timeoutMs?: number,
  overrideValue?: string,
): Promise<BackgroundProbe> {
  const override = backgroundOverride(overrideValue);
  if (override) return { background: override, leftover: "" };
  const probe = await probeTerminalBackground(io, timeoutMs);
  return { background: probe.background ?? backgroundFromColorFgBg(env), leftover: probe.leftover };
}
