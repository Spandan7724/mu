import { lstatSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { type CdpConnection, CdpError, cdpOrigin, connectCdp } from "../cdp/connection.ts";
import { type DiscoveredBrowser, discoverBrowser } from "./discover.ts";
import {
  type BrowserEndpoint,
  killBrowserProcess,
  type LaunchOptions,
  launchBrowser,
  readDevToolsActivePort,
  type Size,
} from "./launch.ts";

export interface BrowserLauncher {
  discover(prefs: {
    executable?: string | undefined;
    channel?: string | undefined;
  }): Promise<DiscoveredBrowser>;
  launch(options: LaunchOptions): Promise<BrowserEndpoint>;
}

export const defaultLauncher: BrowserLauncher = {
  discover: (prefs) => discoverBrowser(prefs),
  launch: (options) => launchBrowser(options),
};

interface Signals {
  signal?: AbortSignal | undefined;
  timeoutMs?: number | undefined;
}

function timeoutSignal(options: Signals, fallbackMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(options.timeoutMs ?? fallbackMs);
  return options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
}

function httpBase(wsUrl: string): string {
  const url = new URL(wsUrl);
  return `http://${url.host}`;
}

// Answers only when a browser is actually listening on the endpoint.
export async function endpointAlive(wsUrl: string, options: Signals = {}): Promise<boolean> {
  try {
    const response = await fetch(`${httpBase(wsUrl)}/json/version`, {
      signal: timeoutSignal(options, 1_000),
    });
    if (!response.ok) return false;
    const body = (await response.json()) as { webSocketDebuggerUrl?: string };
    return typeof body.webSocketDebuggerUrl === "string";
  } catch {
    return false;
  }
}

export async function resolveCdpUrl(endpoint: string, options: Signals = {}): Promise<string> {
  if (/^wss?:\/\//i.test(endpoint)) return endpoint;
  const origin = cdpOrigin(endpoint);
  let body: { webSocketDebuggerUrl?: string };
  try {
    const url = new URL(/^https?:\/\//i.test(endpoint) ? endpoint : `http://${endpoint}`);
    url.pathname = `${url.pathname.replace(/\/+$/, "")}/json/version`;
    const response = await fetch(url, { signal: timeoutSignal(options, 5_000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    body = (await response.json()) as { webSocketDebuggerUrl?: string };
  } catch (error) {
    if (options.signal?.aborted) throw new CdpError("aborted", "connect", "aborted");
    // Bun names the full URL in some fetch errors.
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `No CDP endpoint answered at ${origin} (${/:\/\//.test(reason) ? "could not connect" : reason}). Start the browser with --remote-debugging-port and pass that address to --cdp.`,
    );
  }
  if (!body.webSocketDebuggerUrl) {
    throw new Error(`${origin} did not report a webSocketDebuggerUrl`);
  }
  return body.webSocketDebuggerUrl;
}

// An exited browser its parent has not reaped yet still answers kill(pid, 0).
function zombie(pid: number): boolean {
  if (process.platform !== "linux") return false;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z");
  } catch {
    return false;
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
  return !zombie(pid);
}

// Chrome's SingletonLock is a symlink to "<hostname>-<pid>" on Unix; a lock
// left by a crashed browser on this host is not a live lock.
export function profileLocked(userDataDir: string): boolean {
  const lock = join(userDataDir, "SingletonLock");
  try {
    lstatSync(lock);
  } catch {
    return false;
  }
  if (process.platform === "win32") return true;
  try {
    const target = readlinkSync(lock);
    const separator = target.lastIndexOf("-");
    const host = target.slice(0, separator);
    const pid = Number(target.slice(separator + 1));
    if (host === hostname() && Number.isInteger(pid)) return pidAlive(pid);
    return true;
  } catch {
    return true;
  }
}

export async function waitForUnlock(
  userDataDir: string,
  signal?: AbortSignal,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (profileLocked(userDataDir) && Date.now() < deadline) {
    if (signal?.aborted) throw new CdpError("aborted", "connect", "aborted");
    await Bun.sleep(50);
  }
}

export interface ManagedConnectOptions {
  userDataDir: string;
  headless: boolean;
  hidden?: boolean | undefined;
  keepOpen?: boolean | undefined;
  viewport: Size;
  executable?: string | undefined;
  channel?: string | undefined;
  args?: string[] | undefined;
  url?: string | undefined;
  launcher?: BrowserLauncher | undefined;
  signal?: AbortSignal | undefined;
}

export interface ConnectedBrowser {
  connection: CdpConnection;
  endpoint: BrowserEndpoint;
  browser?: DiscoveredBrowser;
}

export async function connectManaged(options: ManagedConnectOptions): Promise<ConnectedBrowser> {
  const existing = readDevToolsActivePort(options.userDataDir);
  if (existing && (await endpointAlive(existing, { signal: options.signal }))) {
    const connection = await connectCdp(existing, { signal: options.signal });
    const { userAgent } = await connection.send("Browser.getVersion", undefined, {
      signal: options.signal,
    });
    const wanted = options.args ?? [];
    const before = launchedWith(options.userDataDir);
    const sameFlags = wanted.length === 0 || JSON.stringify(before.args) === JSON.stringify(wanted);
    const seen = !userAgent.includes("Headless") && !before.hidden;
    if (options.hidden && !options.headless && seen) {
      await connection.close();
      throw new Error(
        "This browser profile is open in a visible window. Close it or use another profile to run on a hidden screen.",
      );
    }
    const suits = options.headless || seen || (options.hidden === true && before.hidden);
    if (suits && sameFlags) {
      return {
        connection,
        endpoint: {
          wsUrl: existing,
          launched: false,
          ...(before.hidden ? { hidden: true } : {}),
        },
      };
    }
    // A run nobody could see left this profile's browser running and a visible window was
    // asked for, or it runs without the flags (a proxy) this session asks for.
    await connection.send("Browser.close", undefined, { timeoutMs: 2_000 }).catch(() => {});
    await Promise.race([connection.closed, Bun.sleep(3_000)]);
    await connection.close();
    await waitForUnlock(options.userDataDir, options.signal);
  }
  // A browser that was just closed or killed releases its lock moments later.
  if (profileLocked(options.userDataDir))
    await waitForUnlock(options.userDataDir, options.signal, 2_000);
  if (profileLocked(options.userDataDir)) {
    throw new Error(
      `The browser profile ${options.userDataDir} is already open in a browser that mu cannot control (it was started without remote debugging). Close that browser window, then try again; mu will reopen it with debugging enabled.`,
    );
  }
  const launcher = options.launcher ?? defaultLauncher;
  const browser = await launcher.discover({
    executable: options.executable,
    channel: options.channel,
  });
  const endpoint = await launcher.launch({
    path: browser.path,
    userDataDir: options.userDataDir,
    headless: options.headless,
    hidden: options.hidden,
    keepOpen: options.keepOpen,
    viewport: options.viewport,
    args: options.args,
    url: options.url,
    signal: options.signal,
  });
  let connection: CdpConnection;
  try {
    connection = await connectCdp(endpoint.wsUrl, { signal: options.signal });
  } catch (error) {
    if (endpoint.launched) killBrowserProcess(endpoint.pid);
    throw error;
  }
  try {
    const launched: Launched = { args: options.args ?? [], hidden: endpoint.hidden ?? false };
    writeFileSync(join(options.userDataDir, LAUNCH_ARGS), JSON.stringify(launched), {
      mode: 0o600,
    });
  } catch {}
  return { connection, endpoint, browser };
}

// The extra flags the profile's running browser was started with, and whether its window is
// on a hidden screen; the browser itself only reports flags under --enable-automation,
// which mu never sets.
const LAUNCH_ARGS = "mu-launch-args.json";

interface Launched {
  args: string[];
  hidden: boolean;
}

function launchedWith(userDataDir: string): Launched {
  try {
    const saved = JSON.parse(readFileSync(join(userDataDir, LAUNCH_ARGS), "utf8"));
    // Earlier versions wrote the flags alone.
    return Array.isArray(saved) ? { args: saved, hidden: false } : saved;
  } catch {
    return { args: [], hidden: false };
  }
}

export async function connectToEndpoint(
  endpoint: string,
  options: Signals = {},
): Promise<ConnectedBrowser> {
  const wsUrl = await resolveCdpUrl(endpoint, options);
  const connection = await connectCdp(wsUrl, options);
  return { connection, endpoint: { wsUrl, launched: false } };
}

export interface ManagedState {
  running: boolean;
  endpoint?: string;
  locked: boolean;
}

// Inspects the managed profile without launching anything.
export async function managedState(userDataDir: string): Promise<ManagedState> {
  const endpoint = readDevToolsActivePort(userDataDir);
  const running = endpoint ? await endpointAlive(endpoint) : false;
  return {
    running,
    ...(running && endpoint ? { endpoint } : {}),
    locked: !running && profileLocked(userDataDir),
  };
}

export async function closeManaged(userDataDir: string): Promise<boolean> {
  const state = await managedState(userDataDir);
  if (!state.endpoint) return false;
  const connection = await connectCdp(state.endpoint, { timeoutMs: 3_000 });
  await connection.send("Browser.close", undefined, { timeoutMs: 3_000 }).catch(() => {});
  await Promise.race([connection.closed, Bun.sleep(3_000)]);
  await connection.close();
  // The socket drops before Chrome finishes writing its profile and exits.
  await waitForUnlock(userDataDir);
  return true;
}
