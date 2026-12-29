import { spawn } from "node:child_process";
import { randomBytes, randomInt } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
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
const START_TRIES = 3;
// An X11 connection request (little-endian, protocol 11.0) that carries no key.
const HELLO = Buffer.from([0x6c, 0, 11, 0, 0, 0, 0, 0, 0, 0, 0, 0]);

const lockPath = (display: number) => `/tmp/.X${display}-lock`;
const socketPath = (display: number) => `/tmp/.X11-unix/X${display}`;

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

// Never Xvfb's own -displayfd: it ignores lock files and deletes the socket of a display in
// use, the desktop's included.
function unusedDisplay(): number {
  for (;;) {
    const display = randomInt(100, 10_000);
    if (!existsSync(lockPath(display)) && !existsSync(socketPath(display))) return display;
  }
}

function lockOwner(display: number): number | undefined {
  try {
    return Number(readFileSync(lockPath(display), "utf8"));
  } catch {
    return undefined;
  }
}

// Any reply, a refusal included, shows the screen is ready. A refused caller never counts as a
// client, so its leaving does not trigger -terminate.
function answers(display: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(socketPath(display));
    socket.once("connect", () => socket.write(HELLO));
    socket.once("data", () => {
      resolve(true);
      socket.destroy();
    });
    socket.once("error", () => resolve(false));
    socket.once("close", () => resolve(false));
  });
}

async function startScreen(
  auth: string,
  size: Size,
  tied: boolean,
): Promise<{ display: number; stop: () => void } | undefined> {
  const display = unusedDisplay();
  const tie = tied && Bun.which("setpriv") ? ["setpriv", "--pdeathsig", "TERM"] : [];
  const [command = "", ...before] = [...tie, "Xvfb"];
  const child = spawn(
    command,
    [
      ...before,
      ...[`:${display}`, "-screen", "0", `${size.width}x${size.height}x24`],
      ...["-nolisten", "tcp", "-auth", auth, "-terminate"],
    ],
    { detached: true, stdio: "ignore" },
  );
  child.unref();
  let ended = false;
  child.once("exit", () => {
    ended = true;
  });
  child.once("error", () => {
    ended = true;
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), START_MS);
  let ready = false;
  while (!ended && !ready) {
    // The lock settles who has the display when two screens start on the same number.
    ready = lockOwner(display) === child.pid && (await answers(display));
    if (!ready) await Bun.sleep(10);
  }
  clearTimeout(timer);
  if (!ready) return undefined;
  const stop = () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  };
  return { display, stop };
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
  const deadline = Date.now() + START_MS;
  let screen: Awaited<ReturnType<typeof startScreen>>;
  for (let tries = 0; !screen && tries < START_TRIES && Date.now() < deadline; tries++) {
    screen = await startScreen(auth, size, tied);
  }
  if (!screen) return undefined;
  return {
    env: {
      ...process.env,
      DISPLAY: `:${screen.display}`,
      XAUTHORITY: auth,
      WAYLAND_DISPLAY: undefined,
    },
    // Xvfb offers no graphics card of its own; EGL reaches the computer's directly, so pages
    // that draw with WebGL work as they do in a window. Computers without EGL, such as many
    // servers, get Chrome's software renderer, which it otherwise refuses to use.
    args: [
      "--ozone-platform=x11",
      "--use-angle=gl-egl",
      "--ignore-gpu-blocklist",
      "--enable-unsafe-swiftshader",
    ],
    stop: screen.stop,
  };
}
