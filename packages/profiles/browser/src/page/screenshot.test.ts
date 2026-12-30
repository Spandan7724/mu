import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import type { ToolResult } from "@mu-agent/core";
import { type BrowserProfile, browserProfile } from "../index.ts";
import { describeWithBrowser, tempUserDataDir, testBrowserPath } from "../testing/chrome.ts";
import { type FixtureSite, startFixtureSite } from "../testing/fixture-site.ts";
import { captureScreenshot, screenshotHeader, visionEnabled } from "./screenshot.ts";

function jpegSize(base64: string): { width: number; height: number } {
  const bytes = Buffer.from(base64, "base64");
  for (let i = 2; i < bytes.length; ) {
    const marker = bytes[i + 1] as number;
    const length = bytes.readUInt16BE(i + 2);
    if (marker >= 0xc0 && marker <= 0xc3) {
      return { height: bytes.readUInt16BE(i + 5), width: bytes.readUInt16BE(i + 7) };
    }
    i += 2 + length;
  }
  throw new Error("no SOF marker");
}

describe("vision mode", () => {
  test("screenshots follow what the model reads; off turns them off", () => {
    expect(visionEnabled("auto", true)).toBe(true);
    expect(visionEnabled("on", true)).toBe(true);
    expect(visionEnabled("auto", false)).toBe(false);
    expect(visionEnabled("on", false)).toBe(false);
    expect(visionEnabled("off", true)).toBe(false);
  });

  test("header states the CSS coordinate space and any scaling", () => {
    const base = { data: "", mimeType: "image/jpeg" as const, originX: 0, originY: 0 };
    expect(screenshotHeader({ ...base, cssWidth: 1280, cssHeight: 800, scale: 1 })).toBe(
      "screenshot: 1280x800 css px",
    );
    expect(screenshotHeader({ ...base, cssWidth: 2560, cssHeight: 1600, scale: 0.5 })).toContain(
      "image scaled 0.50×",
    );
  });
});

describeWithBrowser("screenshots in real headless Chrome", () => {
  const home = tempUserDataDir();
  let site: FixtureSite;
  let profile: BrowserProfile;
  let vision: BrowserProfile;

  const navigate = (target: BrowserProfile, url: string) =>
    target.toolset
      .find((tool) => tool.name === "navigate")
      ?.execute("x", { url }, new AbortController().signal) as Promise<ToolResult>;

  beforeAll(async () => {
    site = startFixtureSite();
    const common = {
      home,
      headless: true,
      keepOpen: false,
      ...(testBrowserPath ? { executable: testBrowserPath } : {}),
    };
    profile = await browserProfile({ ...common, vision: "off" });
    vision = await browserProfile({ ...common, vision: "on", browserProfile: "vision" });
  });

  afterAll(async () => {
    await vision.browser.shutdown({ close: true });
    await profile.browser.shutdown({ close: true });
    site.stop();
    rmSync(home, { recursive: true, force: true });
  });

  test("vision off: text-only observation", async () => {
    const result = await navigate(profile, site.url("form-basic"));
    expect(result.content.map((block) => block.type)).toEqual(["text"]);
  });

  test("vision on: JPEG in CSS pixels after page-changing actions", async () => {
    const result = await navigate(vision, site.url("form-basic"));
    const [text, image] = result.content;
    expect(image?.type).toBe("image");
    expect(text?.type === "text" && text.text).toContain(
      "screenshot: 1280x800 css px\n<page_content",
    );
    if (image?.type !== "image") throw new Error("no image");
    expect(image.mimeType).toBe("image/jpeg");
    expect(jpegSize(image.data)).toEqual({ width: 1280, height: 800 });
    const timings = (result.details as { details: { timings: { screenshotMs: number } } }).details
      .timings;
    expect(timings.screenshotMs).toBeGreaterThan(0);
    console.log(
      `screenshot ${timings.screenshotMs} ms, ${Math.round(image.data.length / 1024)} KB`,
    );
  });

  test("shots of one tab are taken one at a time, and one that fails doesn't stop the next", async () => {
    const tab = await vision.browser.activeTab();
    const { session } = tab;
    const send = session.send.bind(session);
    let open = 0;
    let most = 0;
    session.send = (async (method: string, ...rest: unknown[]) => {
      if (method !== "Page.captureScreenshot") return send(method as never, ...(rest as []));
      most = Math.max(most, ++open);
      try {
        return await send(method as never, ...(rest as []));
      } finally {
        open--;
      }
    }) as never;
    try {
      const shots = await Promise.allSettled([
        captureScreenshot(tab, { fullPage: true }),
        captureScreenshot(tab, { signal: AbortSignal.abort() }),
        captureScreenshot(tab),
        captureScreenshot(tab, { fullPage: true }),
      ]);
      expect(shots.map((shot) => shot.status)).toEqual([
        "fulfilled",
        "rejected",
        "fulfilled",
        "fulfilled",
      ]);
      expect(most).toBe(1);
    } finally {
      session.send = send as never;
    }
  });

  test("a shot waiting its turn ends at once when aborted, and isn't tried under a dialog", async () => {
    const tab = await vision.browser.activeTab();
    const { session } = tab;
    const send = session.send.bind(session);
    const first = Promise.withResolvers<void>();
    let sent = 0;
    session.send = (async (method: string, ...rest: unknown[]) => {
      if (method === "Page.captureScreenshot" && ++sent === 1) await first.promise;
      return send(method as never, ...(rest as []));
    }) as never;
    try {
      const running = captureScreenshot(tab);
      const stop = new AbortController();
      const stopped = captureScreenshot(tab, { signal: stop.signal });
      const blocked = captureScreenshot(tab);
      setTimeout(() => stop.abort(), 20);
      expect(await stopped.catch((error) => error.kind)).toBe("aborted");
      tab.dialog = { type: "alert", message: "Hi" } as typeof tab.dialog;
      first.resolve();
      expect((await running).data.length).toBeGreaterThan(500);
      expect(await blocked.catch((error) => error.message)).toContain("blocked by a dialog");
      expect(sent).toBe(1);
    } finally {
      tab.dialog = undefined;
      session.send = send as never;
    }
  });

  test("high-DPR pages are captured at CSS size", async () => {
    const tab = await vision.browser.activeTab();
    await tab.session.send("Emulation.setDeviceMetricsOverride", {
      width: 1280,
      height: 800,
      deviceScaleFactor: 2,
      mobile: false,
    });
    const shot = await captureScreenshot(tab);
    expect(jpegSize(shot.data)).toEqual({ width: 1280, height: 800 });
    const element = await captureScreenshot(tab, { box: { x: 10, y: 20, w: 200, h: 100 } });
    expect(jpegSize(element.data)).toEqual({ width: 200, height: 100 });
    expect([element.originX, element.originY]).toEqual([10, 20]);
    await tab.session.send("Emulation.setDeviceMetricsOverride", {
      width: 1280,
      height: 800,
      deviceScaleFactor: 0,
      mobile: false,
    });
  });
});
