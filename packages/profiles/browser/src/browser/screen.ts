import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Size } from "./launch.ts";

// A private virtual screen for a browser window nobody should see. The browser on it is an
// ordinary one with a window, unlike --headless.
export interface HiddenScreen {
  env: Record<string, string | undefined>;
  args: string[];
  stop: () => void;
}

const AUTH = "mu-screen-auth";
const START_MS = 5_000;

export function hiddenScreenAvailable(): boolean {
  return process.platform === "linux" && Bun.which("Xvfb") !== null;
}

// One entry that holds for every display: family "wild", no address, no display number.
function authority(cookie: Buffer): Buffer {
  const counted = (data: Buffer) => {
    const length = Buffer.alloc(2);
    length.writeUInt16BE(data.length);
    return Buffer.concat([length, data]);
  };
  return Buffer.concat([
    Buffer.from([0xff, 0xff]),
    counted(Buffer.alloc(0)),
    counted(Buffer.alloc(0)),
    counted(Buffer.from("MIT-MAGIC-COOKIE-1")),
    counted(cookie),
  ]);
}

// Undefined where there is no Xvfb. The screen ends by itself when the browser on it closes
// (-terminate), also when mu is gone by then. A tied one ends with this process, however that
// ends, and takes its browser along: nobody would see that one was left.
export async function hiddenScreen(
  dir: string,
  size: Size,
  tied = false,
): Promise<HiddenScreen | undefined> {
  if (!hiddenScreenAvailable()) return undefined;
  const auth = join(dir, AUTH);
  // Without it, every user of this computer could look at the screen.
  writeFileSync(auth, authority(randomBytes(16)), { mode: 0o600 });
  const tie = tied && Bun.which("setpriv") ? ["setpriv", "--pdeathsig", "TERM"] : [];
  const [command = "", ...before] = [...tie, "Xvfb"];
  const child = spawn(
    command,
    [
      ...before,
      ...["-displayfd", "3", "-screen", "0", `${size.width}x${size.height}x24`],
      ...["-nolisten", "tcp", "-auth", auth, "-terminate"],
    ],
    { detached: true, stdio: ["ignore", "ignore", "ignore", "pipe"] },
  );
  child.unref();
  const stop = () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  };
  const display = await new Promise<string | undefined>((resolve) => {
    const timer = setTimeout(() => resolve(undefined), START_MS);
    const done = (value?: string) => {
      clearTimeout(timer);
      resolve(value);
    };
    child.stdio[3]?.once("data", (data) => done(String(data).trim() || undefined));
    child.once("exit", () => done());
    child.once("error", () => done());
  });
  child.stdio[3]?.destroy();
  if (!display) {
    stop();
    return undefined;
  }
  return {
    env: {
      ...process.env,
      DISPLAY: `:${display}`,
      XAUTHORITY: auth,
      WAYLAND_DISPLAY: undefined,
    },
    // Xvfb offers no graphics card of its own; EGL reaches the computer's directly, so pages
    // that draw with WebGL work as they do in a window.
    args: ["--ozone-platform=x11", "--use-angle=gl-egl", "--ignore-gpu-blocklist"],
    stop,
  };
}
