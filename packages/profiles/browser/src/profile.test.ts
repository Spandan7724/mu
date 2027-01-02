import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, optionsFromProfile } from "@mu-agent/agent";
import { FakeProvider, fakeModel } from "@mu-agent/core/testing";
import type { BrowserLauncher } from "./browser/connect.ts";
import { endpointAlive } from "./browser/connect.ts";
import { readDevToolsActivePort } from "./browser/launch.ts";
import { formatStatus } from "./commands.ts";
import { resolveBrowserOptions } from "./config.ts";
import { browserProfile } from "./index.ts";
import { describeWithBrowser, testBrowserPath } from "./testing/chrome.ts";

function tempHome(config?: unknown): string {
  const home = mkdtempSync(join(tmpdir(), "mu-browser-home-"));
  if (config !== undefined) {
    mkdirSync(join(home, ".mu"), { recursive: true });
    writeFileSync(join(home, ".mu", "config.json"), JSON.stringify(config));
  }
  return home;
}

function recordingLauncher() {
  const calls: string[] = [];
  const launcher: BrowserLauncher = {
    discover: async () => {
      calls.push("discover");
      return {
        path: "/fake/chrome",
        channel: "chrome",
        product: "Google Chrome",
        version: "154.0",
      };
    },
    launch: async () => {
      calls.push("launch");
      throw new Error("launch not expected");
    },
  };
  return { calls, launcher };
}

describe("/background", () => {
  const run = async (profile: Awaited<ReturnType<typeof browserProfile>>, args: string) =>
    (
      (await profile.commands
        ?.find((command) => command.name === "background")
        ?.run({ args } as never)) as { message: string }
    ).message;
  const saved = (home: string) =>
    JSON.parse(readFileSync(join(home, ".mu", "config.json"), "utf8")) as unknown;

  test("switches, saves next to the other settings, and is read by the next session", async () => {
    const home = tempHome({ model: "x/y", browser: { browserProfile: "work" } });
    const profile = await browserProfile({ home });
    expect(profile.browser.background).toBe(true);

    expect(await run(profile, "")).toContain("Background tabs off");
    expect(profile.browser.background).toBe(false);
    expect(saved(home)).toEqual({
      model: "x/y",
      browser: { browserProfile: "work", background: false },
    });
    expect((await browserProfile({ home })).browser.background).toBe(false);

    expect(await run(profile, " ON ")).toContain("Background tabs on");
    expect(await run(profile, "on")).toContain("Background tabs on");
    expect(await run(profile, "maybe")).toBe("Use /background on or /background off.");
    expect(profile.browser.background).toBe(true);
    expect((await browserProfile({ home })).browser.background).toBe(true);
  });

  test("works without a config file, and says so when there is no window to see", async () => {
    const home = tempHome();
    const profile = await browserProfile({ home, headless: true });
    expect(profile.browser.background).toBe(false);
    expect(await run(profile, "on")).toContain("running headless");
    expect(saved(home)).toEqual({ browser: { background: true } });
  });

  test.each([
    "{ not json",
    "[]",
    '{"browser": 3}',
  ])("still switches when the config file cannot be changed: %s", async (text) => {
    const home = tempHome({});
    writeFileSync(join(home, ".mu", "config.json"), text);
    const profile = await browserProfile({ home });
    expect(await run(profile, "off")).toContain("Not saved, so it lasts for this session only");
    expect(profile.browser.background).toBe(false);
    expect(readFileSync(join(home, ".mu", "config.json"), "utf8")).toBe(text);
  });
});

describe("browser profile options", () => {
  test("config file supplies defaults that explicit options override", () => {
    const home = tempHome({
      model: "x/y",
      browser: {
        browserProfile: "work",
        background: false,
        headless: true,
        viewport: { width: 1024, height: 700 },
      },
    });
    const config = resolveBrowserOptions({ home, headless: false });
    expect(config).toMatchObject({
      browserProfile: "work",
      background: false,
      connect: "managed",
      headless: false,
      vision: "auto",
      keepOpen: true,
      viewport: { width: 1024, height: 700 },
      userDataDir: join(home, ".mu", "browser", "profiles", "work"),
      downloadsDir: join(home, ".mu", "browser", "downloads"),
    });
    expect(resolveBrowserOptions({ home, cdpUrl: "http://127.0.0.1:9222" }).connect).toBe("cdp");
  });

  test("a --cdp token stays out of the session's environment", async () => {
    const profile = await browserProfile({
      home: tempHome(),
      cdpUrl: "wss://user:SECRET@browser.example/SECRET?token=SECRET",
    });
    const environment = await profile.environment?.();
    expect(environment?.connection).toBe("cdp endpoint wss://browser.example");
    expect(JSON.stringify(environment)).not.toContain("SECRET");
    expect(formatStatus(profile.browser, profile.ledger)).not.toContain("SECRET");
    await profile.runtime?.shutdown?.();
  });

  test("parallel lanes are unlimited by default and capped only when configured", () => {
    expect(resolveBrowserOptions({ home: tempHome() }).maxLanes).toBeUndefined();
    const configured = tempHome({ browser: { maxLanes: 5 } });
    expect(resolveBrowserOptions({ home: configured }).maxLanes).toBe(5);
    expect(resolveBrowserOptions({ home: configured, maxLanes: 7 }).maxLanes).toBe(7);

    const invalid = tempHome({ browser: { maxLanes: 0 } });
    const warnings: string[] = [];
    expect(
      resolveBrowserOptions({ home: invalid }, (message) => warnings.push(message)).maxLanes,
    ).toBeUndefined();
    expect(warnings[0]).toContain("browser.maxLanes");
  });

  test("SDK lane limits must be positive integers even when overriding a valid file", async () => {
    const home = tempHome({ browser: { maxLanes: 5 } });
    for (const maxLanes of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(browserProfile({ home, maxLanes })).rejects.toThrow("browser.maxLanes");
    }
    const profile = await browserProfile({ home, maxLanes: 1 });
    expect(profile.browser.status().maxLanes).toBe(1);
    expect(await profile.environment?.()).toMatchObject({ maxLanes: "1" });
  });

  test("extra launch flags come from options over the config file and reach the launch", async () => {
    const configured = tempHome({ browser: { args: ["--lang=de"] } });
    expect(resolveBrowserOptions({ home: configured }).args).toEqual(["--lang=de"]);
    expect(resolveBrowserOptions({ home: tempHome() }).args).toEqual([]);
    const launched: (string[] | undefined)[] = [];
    const launcher: BrowserLauncher = {
      ...recordingLauncher().launcher,
      launch: async (options) => {
        launched.push(options.args);
        throw new Error("stop here");
      },
    };
    const profile = await browserProfile({
      home: configured,
      args: ["--proxy-server=http://proxy.example:8080"],
      launcher,
    });
    await expect(profile.browser.activeTab()).rejects.toThrow("stop here");
    expect(launched).toEqual([["--proxy-server=http://proxy.example:8080"]]);
    await profile.browser.shutdown();
  });

  test("a headless browser closes when mu exits unless keepOpen says otherwise", () => {
    expect(resolveBrowserOptions({ home: tempHome() }).keepOpen).toBe(true);
    expect(resolveBrowserOptions({ home: tempHome(), headless: true }).keepOpen).toBe(false);
    const configured = tempHome({ browser: { headless: true } });
    expect(resolveBrowserOptions({ home: configured }).keepOpen).toBe(false);
    expect(resolveBrowserOptions({ home: configured, keepOpen: true }).keepOpen).toBe(true);
  });

  test("invalid config is reported and ignored; invalid names and cdp without url throw", () => {
    const home = tempHome({ browser: { headless: "yes" } });
    const warnings: string[] = [];
    expect(resolveBrowserOptions({ home }, (message) => warnings.push(message)).headless).toBe(
      false,
    );
    expect(warnings[0]).toContain("browser.headless");
    expect(() => resolveBrowserOptions({ home, browserProfile: "../escape" })).toThrow(
      "Invalid browser profile name",
    );
    expect(() => resolveBrowserOptions({ home, connect: "cdp" })).toThrow("needs a cdpUrl");
  });
});

describe("browser profile", () => {
  test("creating the profile and its environment never launches a browser", async () => {
    const home = tempHome();
    const { calls, launcher } = recordingLauncher();
    const profile = await browserProfile({ home, launcher });
    const env = await profile.environment?.();
    expect(env).toMatchObject({
      browser: "Google Chrome 154.0",
      executable: "/fake/chrome",
      browserProfile: "default",
      connection: "managed persistent profile",
      headless: "false",
      maxLanes: "unlimited",
      vision: "auto",
    });
    expect(calls).toEqual(["discover"]);
    expect(await profile.scope?.()).toBe("browser-default");
    expect(existsSync(join(home, ".mu", "browser"))).toBe(false);
    const [message] = (await profile.contextMessages?.()) ?? [];
    expect(message).toMatchObject({ role: "custom", customType: "environment" });
  });

  test("runtime stop aborts the manager's action signal", async () => {
    const profile = await browserProfile({
      home: tempHome(),
      launcher: recordingLauncher().launcher,
    });
    const signal = profile.browser.actionSignal();
    profile.runtime?.stop?.();
    expect(signal.aborted).toBe(true);
    expect(profile.browser.actionSignal().aborted).toBe(false);
    await profile.runtime?.shutdown?.();
  });
});

describeWithBrowser("browser profile runtime in real headless Chrome", () => {
  test("agent shutdown closes the browser when keepOpen is false", async () => {
    const home = tempHome();
    const profile = await browserProfile({
      home,
      headless: true,
      keepOpen: false,
      ...(testBrowserPath ? { executable: testBrowserPath } : {}),
    });
    const agent = new Agent(
      await optionsFromProfile(profile, "fake/fake-1", {
        provider: new FakeProvider([]),
        model: fakeModel,
      }),
    );
    await profile.browser.activeTab();
    const wsUrl = readDevToolsActivePort(profile.config.userDataDir) as string;
    expect(await endpointAlive(wsUrl)).toBe(true);
    await agent.shutdown();
    const deadline = Date.now() + 5_000;
    while ((await endpointAlive(wsUrl)) && Date.now() < deadline) await Bun.sleep(20);
    expect(await endpointAlive(wsUrl)).toBe(false);
  });
});
