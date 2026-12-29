import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { updateFile } from "@mu-agent/agent/internal";
import { z } from "zod";
import type { BrowserLauncher } from "./browser/connect.ts";
import type { Size } from "./browser/launch.ts";

export interface BrowserProfileOptions {
  browserProfile?: string | undefined;
  connect?: "managed" | "cdp" | undefined;
  cdpUrl?: string | undefined;
  executable?: string | undefined;
  channel?: "chrome" | "chromium" | "brave" | "edge" | undefined;
  headless?: boolean | undefined;
  // An ordinary window on a private virtual screen (Linux with Xvfb; a visible window
  // elsewhere). Whoever embeds mu shows it to the user when they are needed (host.ts).
  hidden?: boolean | undefined;
  background?: boolean | undefined;
  // Optional cap on parallel sub-task browser lanes; unset means no limit.
  maxLanes?: number | undefined;
  // Extra Chrome flags for a browser mu launches, e.g. "--proxy-server=host:port".
  args?: string[] | undefined;
  vision?: "auto" | "on" | "off" | undefined;
  viewport?: Size | undefined;
  keepOpen?: boolean | undefined;
  downloadsDir?: string | undefined;
  allowedHosts?: string[] | undefined;
  blockedHosts?: string[] | undefined;
  home?: string | undefined;
  launcher?: BrowserLauncher | undefined;
  // Directory the coding agent works in when the browser agent delegates to it.
  workspace?: string | undefined;
  // argv prefix that runs mu itself, for delegating to the coding agent.
  codingCommand?: string[] | undefined;
  // Folders besides the workspace that file tools, uploads and delegate reach (D92).
  folders?: (() => readonly string[]) | undefined;
}

export interface ResolvedBrowserOptions {
  browserProfile: string;
  connect: "managed" | "cdp";
  cdpUrl?: string;
  executable?: string;
  channel?: "chrome" | "chromium" | "brave" | "edge";
  headless: boolean;
  hidden: boolean;
  background?: boolean | undefined;
  maxLanes?: number | undefined;
  args: string[];
  vision: "auto" | "on" | "off";
  viewport: Size;
  keepOpen: boolean;
  downloadsDir: string;
  allowedHosts: string[];
  blockedHosts: string[];
  home: string;
  userDataDir: string;
  launcher?: BrowserLauncher;
  workspace: string;
  codingCommand: string[];
  folders: () => readonly string[];
}

const PROFILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export const browserConfigSchema = z
  .object({
    browserProfile: z.string().regex(PROFILE_NAME).optional(),
    connect: z.enum(["managed", "cdp"]).optional(),
    cdpUrl: z.string().min(1).optional(),
    executable: z.string().min(1).optional(),
    channel: z.enum(["chrome", "chromium", "brave", "edge"]).optional(),
    headless: z.boolean().optional(),
    hidden: z.boolean().optional(),
    background: z.boolean().optional(),
    maxLanes: z.number().int().min(1).optional(),
    args: z.array(z.string().min(1)).optional(),
    vision: z.enum(["auto", "on", "off"]).optional(),
    viewport: z
      .object({ width: z.number().int().min(200), height: z.number().int().min(200) })
      .optional(),
    keepOpen: z.boolean().optional(),
    downloadsDir: z.string().min(1).optional(),
    allowedHosts: z.array(z.string().min(1)).optional(),
    blockedHosts: z.array(z.string().min(1)).optional(),
    workspace: z.string().min(1).optional(),
    codingCommand: z.array(z.string().min(1)).min(1).optional(),
  })
  .strict();

export function validateMaxLanes(value: number | undefined): number | undefined {
  const result = browserConfigSchema.shape.maxLanes.safeParse(value);
  if (!result.success) throw new Error("browser.maxLanes must be a positive integer");
  return result.data;
}

export function readBrowserConfig(
  home: string,
  onWarning: (message: string) => void,
): z.infer<typeof browserConfigSchema> {
  const path = join(home, ".mu", "config.json");
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      onWarning(
        `Invalid user config at ${path}: ${error instanceof Error ? error.message : error}`,
      );
    }
    return {};
  }
  const section =
    parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>).browser : undefined;
  if (section === undefined) return {};
  const result = browserConfigSchema.safeParse(section);
  if (!result.success) {
    onWarning(
      `Invalid user config at ${path}: ${result.error.issues
        .map((issue) => `browser.${issue.path.join(".")}: ${issue.message}`)
        .join("; ")}`,
    );
    return {};
  }
  return result.data;
}

export async function saveBackground(home: string, background: boolean): Promise<void> {
  const path = join(home, ".mu", "config.json");
  await updateFile(
    path,
    (raw) => {
      const config: unknown = raw === undefined ? {} : JSON.parse(raw);
      const { browser = {} } = config as { browser?: unknown };
      for (const value of [config, browser])
        if (!value || typeof value !== "object" || Array.isArray(value))
          throw new Error(`Invalid user config at ${path}`);
      return `${JSON.stringify({ ...(config as object), browser: { ...(browser as object), background } }, null, 2)}\n`;
    },
    { mode: 0o600 },
  );
}

function defined<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(value).filter(([, entry]) => entry !== undefined),
  ) as Partial<T>;
}

// Config file < explicit options (CLI flags and SDK options arrive as options).
export function resolveBrowserOptions(
  options: BrowserProfileOptions = {},
  onWarning: (message: string) => void = () => {},
): ResolvedBrowserOptions {
  const home = resolve(options.home ?? homedir());
  const merged = { ...readBrowserConfig(home, onWarning), ...defined(options) };
  const browserProfile = merged.browserProfile ?? "default";
  if (!PROFILE_NAME.test(browserProfile)) {
    throw new Error(
      `Invalid browser profile name "${browserProfile}": use letters, digits, ".", "_" or "-".`,
    );
  }
  const connect = merged.connect ?? (merged.cdpUrl ? "cdp" : "managed");
  const headless = merged.headless ?? false;
  if (connect === "cdp" && !merged.cdpUrl) {
    throw new Error('Browser connect mode "cdp" needs a cdpUrl (--cdp <url>).');
  }
  return {
    browserProfile,
    connect,
    ...(merged.cdpUrl ? { cdpUrl: merged.cdpUrl } : {}),
    ...(merged.executable ? { executable: merged.executable } : {}),
    ...(merged.channel ? { channel: merged.channel } : {}),
    headless,
    hidden: merged.hidden ?? false,
    background: merged.background,
    maxLanes: validateMaxLanes(merged.maxLanes),
    args: merged.args ?? [],
    vision: merged.vision ?? "auto",
    viewport: merged.viewport ?? { width: 1280, height: 800 },
    // An invisible browser left running after mu exits only leaks.
    keepOpen: merged.keepOpen ?? !(headless || merged.hidden),
    downloadsDir: resolve(merged.downloadsDir ?? join(home, ".mu", "browser", "downloads")),
    allowedHosts: merged.allowedHosts ?? [],
    blockedHosts: merged.blockedHosts ?? [],
    home,
    userDataDir: join(home, ".mu", "browser", "profiles", browserProfile),
    ...(options.launcher ? { launcher: options.launcher } : {}),
    workspace: resolve(merged.workspace ?? process.cwd()),
    codingCommand: merged.codingCommand ?? ["mu"],
    folders: options.folders ?? (() => []),
  };
}
