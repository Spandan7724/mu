import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { ToolResult } from "@mu-agent/core";
import { navigateTo } from "../actions/navigate.ts";
import { type BrowserProfile, browserProfile } from "../index.ts";
import { captureScreenshot } from "../page/screenshot.ts";
import { describeWithBrowser, tempUserDataDir, testBrowserPath } from "../testing/chrome.ts";
import { type FixtureSite, startFixtureSite } from "../testing/fixture-site.ts";
import { until } from "../testing/wait.ts";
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

  describe("dialogs and popups", () => {
    const headed = process.env.MU_TEST_HEADED === "1";
    let site: FixtureSite;
    let profile: BrowserProfile;
    const signal = () => AbortSignal.timeout(15_000);
    const run = async (name: string, args: Record<string, unknown>) =>
      (
        (await profile.toolset
          .find((candidate) => candidate.name === name)
          ?.execute("x", args, signal())) as ToolResult
      ).content
        .map((block) => (block.type === "text" ? block.text : ""))
        .join("");

    beforeEach(async () => {
      site = startFixtureSite();
      profile = await browserProfile({
        home: tempUserDataDir(),
        headless: !headed,
        background: true,
        keepOpen: false,
        ...(testBrowserPath ? { executable: testBrowserPath } : {}),
      });
    });
    afterEach(async () => {
      await profile.browser.shutdown({ close: true });
      site.stop();
    });

    test("an inactive tab that asks before closing becomes active and can be answered", async () => {
      const { browser } = profile;
      const page = await run("navigate", { url: site.url("unsaved") });
      const ref = /textbox "Note" \[ref=(e\d+)\]/.exec(page)?.[1] as string;
      await run("type", { ref, text: "draft" });
      const unsaved = await browser.activeTab(signal());
      await browser.openTab(undefined, signal());

      expect(await run("tabs", { action: "close", tabId: unsaved.tabId })).toContain(
        "asked before closing",
      );
      expect((await browser.activeTab(signal())).tabId).toBe(unsaved.tabId);
      expect(await run("dialog", { action: "dismiss" })).toContain("dismissed the beforeunload");
      const { result } = await unsaved.session.send("Runtime.evaluate", {
        expression: "[document.hasFocus(), document.querySelector('textarea').value]",
        returnByValue: true,
      });
      expect(result.value).toEqual([true, "draft"]);
    }, 30_000);

    test("an alert raised in an inactive tab does not block the tools", async () => {
      const { browser } = profile;
      await run("navigate", { url: site.url("dialogs") });
      const alerting = await browser.activeTab(signal());
      const other = await browser.openTab(undefined, signal());
      const opened = alerting.session.waitFor("Page.javascriptDialogOpening");
      void alerting.session.send("Runtime.evaluate", { expression: "alert('hi')" }).catch(() => {});
      await opened;

      await browser.closeTab(other.tabId, signal());
      expect((await browser.activeTab(signal())).tabId).toBe(alerting.tabId);
      expect(await run("dialog", { action: "accept" })).toContain("accepted the alert dialog");
      expect(await run("snapshot", {})).toContain("Show alert");
    }, 30_000);

    test("closing the tab that opened popups moves to a popup, not a blank tab", async () => {
      const { browser } = profile;
      await run("navigate", { url: site.url("tabs-popups") });
      const opener = await browser.activeTab(signal());
      const initial = browser.tabs().map((tab) => tab.tabId);
      for (const path of ["long", "form-basic"])
        await opener.session.send("Runtime.evaluate", {
          expression: `void window.open("/${path}", "_blank")`,
          userGesture: true,
        });
      const popups = () =>
        browser
          .tabs()
          .map((tab) => tab.tabId)
          .filter((tabId) => !initial.includes(tabId));
      await until(() => popups().length === 2);
      const opened = popups();
      expect(opened.length).toBe(2);

      await browser.closeTab(opener.tabId, signal());
      const first = await browser.activeTab(signal());
      expect(opened).toContain(first.tabId);
      await browser.closeTab(first.tabId, signal());
      const second = await browser.activeTab(signal());
      expect(opened.filter((tabId) => tabId !== first.tabId)).toEqual([second.tabId]);
    }, 30_000);
  });
});
