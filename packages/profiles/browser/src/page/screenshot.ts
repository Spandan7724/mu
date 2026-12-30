import type { Tab } from "../browser/tabs.ts";
import { CdpError } from "../cdp/connection.ts";

export const MAX_SCREENSHOT_WIDTH = 1280;
const MAX_FULL_PAGE_HEIGHT = 10_000;

export interface Screenshot {
  data: string;
  mimeType: "image/jpeg";
  // CSS pixels covered by the image, and image pixels per CSS pixel.
  cssWidth: number;
  cssHeight: number;
  scale: number;
  // Viewport-relative CSS origin of the image (non-zero for element shots).
  originX: number;
  originY: number;
}

export type VisionMode = "auto" | "on" | "off";

// Screenshots go only to a model that reads images; "on" cannot force them on
// one that does not, since the request would drop them.
export function visionEnabled(mode: VisionMode, acceptsImages: boolean): boolean {
  return mode !== "off" && acceptsImages;
}

export function screenshotHeader(shot: Screenshot): string {
  const size = `${shot.cssWidth}x${shot.cssHeight} css px`;
  const scale =
    shot.scale === 1 ? "" : `, image scaled ${shot.scale.toFixed(2)}× (divide image pixels by it)`;
  const origin =
    shot.originX || shot.originY ? `, top-left at viewport (${shot.originX}, ${shot.originY})` : "";
  return `screenshot: ${size}${scale}${origin}`;
}

interface ScreenshotOptions {
  signal?: AbortSignal | undefined;
  box?: { x: number; y: number; w: number; h: number } | undefined;
  fullPage?: boolean | undefined;
  quality?: number | undefined;
}

// Chrome resizes the page for a full-page shot; another shot meanwhile leaves the first one
// repeating the viewport. One at a time per tab.
const taking = new WeakMap<Tab, Promise<unknown>>();

export function captureScreenshot(tab: Tab, options: ScreenshotOptions = {}): Promise<Screenshot> {
  const { signal } = options;
  const aborted = () => new CdpError("aborted", "Page.captureScreenshot", "aborted");
  const shot = (taking.get(tab) ?? Promise.resolve()).then(() => {
    if (signal?.aborted) throw aborted();
    // One may have opened during the wait, and a page under a dialog never answers.
    if (tab.dialog) throw new Error("the page is blocked by a dialog");
    return takeScreenshot(tab, options);
  });
  taking.set(
    tab,
    shot.catch(() => {}),
  );
  if (!signal) return shot;
  // An abort ends the wait for the shots ahead; the queue keeps its order.
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(aborted());
    if (signal.aborted) onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    shot.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

async function takeScreenshot(tab: Tab, options: ScreenshotOptions): Promise<Screenshot> {
  const send = { signal: options.signal, timeoutMs: 10_000 };
  const [metrics, ratio] = await Promise.all([
    tab.session.send("Page.getLayoutMetrics", undefined, send),
    tab.session.send(
      "Runtime.evaluate",
      { expression: "window.devicePixelRatio", returnByValue: true },
      send,
    ),
  ]);
  const viewport = metrics.cssVisualViewport;
  const dpr = Number(ratio.result.value) || 1;
  let region: { x: number; y: number; width: number; height: number };
  if (options.box) {
    const x = Math.max(0, Math.floor(options.box.x));
    const y = Math.max(0, Math.floor(options.box.y));
    region = {
      x: viewport.pageX + x,
      y: viewport.pageY + y,
      width: Math.max(1, Math.ceil(Math.min(options.box.w, viewport.clientWidth - x))),
      height: Math.max(1, Math.ceil(Math.min(options.box.h, viewport.clientHeight - y))),
    };
  } else if (options.fullPage) {
    region = {
      x: 0,
      y: 0,
      width: Math.ceil(metrics.cssContentSize.width),
      height: Math.ceil(Math.min(metrics.cssContentSize.height, MAX_FULL_PAGE_HEIGHT)),
    };
  } else {
    region = {
      x: viewport.pageX,
      y: viewport.pageY,
      width: Math.round(viewport.clientWidth),
      height: Math.round(viewport.clientHeight),
    };
  }
  const scale = Math.min(1, MAX_SCREENSHOT_WIDTH / region.width);
  const shot = await tab.session.send(
    "Page.captureScreenshot",
    {
      format: "jpeg",
      quality: options.quality ?? 70,
      clip: { ...region, scale: scale / dpr },
      captureBeyondViewport: options.fullPage === true,
      optimizeForSpeed: true,
    },
    send,
  );
  return {
    data: shot.data,
    mimeType: "image/jpeg",
    cssWidth: region.width,
    cssHeight: region.height,
    scale: Math.round(scale * 100) / 100,
    originX: options.box ? Math.round(region.x - viewport.pageX) : 0,
    originY: options.box ? Math.round(region.y - viewport.pageY) : 0,
  };
}
