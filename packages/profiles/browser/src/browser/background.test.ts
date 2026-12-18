import { expect, spyOn, test } from "bun:test";
import { navigateTo } from "../actions/navigate.ts";
import { captureScreenshot } from "../page/screenshot.ts";
import { describeWithBrowser, tempUserDataDir, testBrowserPath } from "../testing/chrome.ts";
import { startFixtureSite } from "../testing/fixture-site.ts";
import { BrowserManager } from "./manager.ts";
import type { Tab } from "./tabs.ts";

describeWithBrowser("background browser", () => {
  test("main and sub-task tabs accept input without activating the window", async () => {
    const site = startFixtureSite();
    const headed = process.env.MU_TEST_HEADED === "1";
    const manager = new BrowserManager({
      connect: "managed",
      profileName: "background",
      userDataDir: tempUserDataDir(),
      executable: testBrowserPath,
      headless: !headed,
      ...(headed ? {} : { background: true }),
      viewport: { width: 1024, height: 720 },
      keepOpen: false,
    });
    const signal = AbortSignal.timeout(25_000);
    const evaluate = async (tab: Tab, expression: string) =>
      (await tab.session.send("Runtime.evaluate", { expression, returnByValue: true })).result
        .value;
    try {
      const connection = await manager.ensureConnected(signal);
      const initial = manager.tabs().map((t) => t.tabId);
      expect(initial.length).toBeGreaterThan(0);
      const send = spyOn(connection, "send");
      const main = await manager.activeTab(signal);
      expect(initial).not.toContain(main.tabId);
      const lane = await manager.openLane("second", signal);
      const child = await lane.activeTab(signal);
      for (const [browser, tab] of [
        [manager, main],
        [lane, child],
      ] as const) {
        await navigateTo(tab, site.url("background"), signal);
        await browser.ensureRendering(tab, signal);
        for (const type of ["mouseMoved", "mousePressed", "mouseReleased"] as const) {
          await tab.session.send(
            "Input.dispatchMouseEvent",
            { type, x: 30, y: 30, button: type === "mouseMoved" ? "none" : "left", clickCount: 1 },
            { signal },
          );
        }
        await tab.session.send("Input.insertText", { text: "test" }, { signal });
        expect((await captureScreenshot(tab, { signal })).data.length).toBeGreaterThan(500);
        expect(
          await evaluate(
            tab,
            "[document.hasFocus(),document.hidden,document.querySelector('input').value,document.querySelector('div').hidden]",
          ),
        ).toEqual([true, false, "test", false]);
      }
      const other = await manager.openTab(undefined, signal);
      if (headed) expect(await evaluate(main, "document.hidden")).toBe(true);
      expect(await evaluate(child, "document.hasFocus()")).toBe(true);
      await manager.switchTab(main.tabId, signal);
      if (headed) expect(await evaluate(other, "document.hidden")).toBe(true);
      expect(await evaluate(main, "document.hasFocus()")).toBe(true);
      await lane.release();
      if (headed) expect(await evaluate(child, "document.hidden")).toBe(true);
      const emulation = send.mock.calls
        .filter(([method]) => method === "Emulation.setFocusEmulationEnabled")
        .map(([, params, options]) => [options?.sessionId, params]);
      expect(emulation).toEqual([
        [main.session.sessionId, { enabled: true }],
        [child.session.sessionId, { enabled: true }],
        [main.session.sessionId, { enabled: false }],
        [other.session.sessionId, { enabled: true }],
        [other.session.sessionId, { enabled: false }],
        [main.session.sessionId, { enabled: true }],
        [child.session.sessionId, { enabled: false }],
      ]);
      const stopped = send.mock.calls
        .filter(([method]) => method === "Page.stopScreencast")
        .map(([, , options]) => options?.sessionId);
      expect(stopped).toEqual([
        main.session.sessionId,
        other.session.sessionId,
        child.session.sessionId,
      ]);
      await manager.closeTab(main.tabId, signal);
      await manager.closeTab(other.tabId, signal);
      expect(initial).not.toContain((await manager.activeTab(signal)).tabId);
      const methods = send.mock.calls.map(([method]) => method);
      expect(methods).not.toContain("Target.activateTarget");
      expect(methods).not.toContain("Page.bringToFront");
      const opens = send.mock.calls.filter(([method]) => method === "Target.createTarget");
      expect(opens.length).toBe(4);
      for (const [, params] of opens)
        expect(params).toMatchObject({ background: true, newWindow: false });
      send.mockRestore();
    } finally {
      await manager.shutdown({ close: true });
      site.stop();
    }
  }, 30_000);
});
