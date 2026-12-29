import { afterAll, beforeAll, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import type { AgentMessage, CustomMessage } from "@mu-agent/core";
import type { BrowserManager } from "../browser/manager.ts";
import type { Tab } from "../browser/tabs.ts";
import { userDone } from "../host.ts";
import { type BrowserProfile, browserProfile } from "../index.ts";
import { describeWithBrowser, tempUserDataDir, testBrowserPath } from "../testing/chrome.ts";
import { type FixtureSite, startFixtureSite } from "../testing/fixture-site.ts";
import { until } from "../testing/wait.ts";
import { Handoffs, handoffTool, pageBlocker } from "./handoff.ts";

function fakeTab(url: string) {
  return { tabId: "t1", url, title: "Sign in", detached: false } as unknown as Tab & {
    url: string;
    title: string;
  };
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function harness() {
  const woken: (string | CustomMessage)[] = [];
  const handoffs = new Handoffs(5);
  handoffs.attach({ emit: () => {}, followUp: (message) => void woken.push(message) });
  return { handoffs, woken };
}

test("the agent is woken once the page settles outside the sign-in flow", async () => {
  const { handoffs, woken } = harness();
  const tab = fakeTab("https://www.linkedin.com/login");
  handoffs.start(tab, "sign in to linkedin.com");
  tab.url = "https://www.linkedin.com/checkpoint/challenge/abc";
  await wait(40);
  expect(woken).toHaveLength(0);
  tab.url = "https://www.linkedin.com/captcha/";
  await wait(40);
  expect(woken).toHaveLength(0);
  tab.url = "https://www.linkedin.com/feed/";
  tab.title = "Feed | LinkedIn";
  await wait(40);
  expect(woken).toHaveLength(1);
  const message = woken[0] as AgentMessage;
  expect(message.role).toBe("custom");
  expect(JSON.stringify(message)).toContain("https://www.linkedin.com/feed/");
  await wait(20);
  expect(woken).toHaveLength(1);
});

test("resuming first, or the tab going away, cancels the wake-up", async () => {
  const { handoffs, woken } = harness();
  const tab = fakeTab("https://accounts.google.com/v3/signin/identifier");
  handoffs.start(tab, "sign in to Google");
  handoffs.cancel();
  tab.url = "https://mail.google.com/mail/u/0/";
  await wait(40);
  expect(woken).toHaveLength(0);

  const closed = fakeTab("https://example.com/login");
  handoffs.start(closed, "sign in");
  (closed as unknown as { detached: boolean }).detached = true;
  closed.url = "https://example.com/home";
  await wait(40);
  expect(woken).toHaveLength(0);
});

test("handoff brings the tab forward, ends the turn and starts watching", async () => {
  const tab = fakeTab("https://www.linkedin.com/login");
  const activated: unknown[] = [];
  const browser = {
    status: () => ({ headless: false }),
    activeTab: async () => tab,
    connection: {
      send: async (method: string, params: unknown) => void activated.push([method, params]),
    },
  } as unknown as BrowserManager;
  const { handoffs, woken } = harness();
  const result = await handoffTool(browser, handoffs).execute(
    "h1",
    { reason: "sign in to linkedin.com" },
    new AbortController().signal,
  );
  expect(result.terminate).toBe(true);
  expect(result.details).toMatchObject({
    handoff: { reason: "sign in to linkedin.com", host: "www.linkedin.com", tabId: "t1" },
  });
  expect(activated).toHaveLength(1);
  tab.url = "https://www.linkedin.com/feed/";
  await wait(40);
  expect(woken).toHaveLength(1);
});

test("a pending hand-off settles once the agent is woken, or when it is cancelled", async () => {
  const { handoffs, woken } = harness();
  expect(handoffs.pending).toBeUndefined();
  const tab = fakeTab("https://example.com/login");
  handoffs.start(tab, "sign in to example.com");
  const pending = handoffs.pending;
  expect(pending?.reason).toBe("sign in to example.com");
  tab.url = "https://example.com/home";
  await pending?.done;
  expect(woken).toHaveLength(1);
  expect(handoffs.pending).toBeUndefined();

  handoffs.start(fakeTab("https://example.com/login"), "sign in again");
  const second = handoffs.pending;
  handoffs.cancel();
  await second?.done;
  expect(handoffs.pending).toBeUndefined();
});

test("a first handoff checks the screen after the browser starts", async () => {
  let hidden = false;
  const browser = {
    status: () => ({ headless: false, hidden }),
    activeTab: async () => {
      hidden = true;
      return fakeTab("https://example.com/login");
    },
  } as unknown as BrowserManager;
  const { handoffs } = harness();
  const result = await handoffTool(browser, handoffs).execute(
    "h1",
    { reason: "sign in" },
    new AbortController().signal,
  );
  expect(result.isError).toBe(true);
  expect(result.terminate).toBeUndefined();
  expect(handoffs.pending).toBeUndefined();
});

test("a host cancellation during the initial blocker probe ends the wait", async () => {
  const controller = new AbortController();
  const tab = Object.assign(fakeTab("https://example.com/login"), {
    session: {
      send: async () => {
        controller.abort();
        throw new Error("probe cancelled");
      },
    },
  });
  await expect(userDone(tab, "sign in", undefined, controller.signal)).rejects.toThrow();
});

test("a headless browser has no window to hand over, so handoff fails without waiting", async () => {
  const browser = {
    status: () => ({ headless: true }),
    activeTab: async () => {
      throw new Error("not reached");
    },
  } as unknown as BrowserManager;
  const { handoffs } = harness();
  const result = await handoffTool(browser, handoffs).execute(
    "h1",
    { reason: "sign in to linkedin.com" },
    new AbortController().signal,
  );
  expect(result.isError).toBe(true);
  expect(result.terminate).toBeUndefined();
  expect(JSON.stringify(result.content)).toContain("mu browser login");
  expect(handoffs.pending).toBeUndefined();
});

describeWithBrowser(
  "hand-off on a pop-up that never changes the address (real headless Chrome)",
  () => {
    const home = tempUserDataDir();
    let site: FixtureSite;
    let profile: BrowserProfile;
    const run = async (name: string, args: Record<string, unknown>) => {
      const found = profile.toolset.find((candidate) => candidate.name === name);
      if (!found) throw new Error(`no tool ${name}`);
      const result = await found.execute("call", args, new AbortController().signal);
      return result.content.map((block) => (block.type === "text" ? block.text : "")).join("");
    };
    const signIn = async (tab: Tab) => {
      await tab.session.send("Runtime.evaluate", {
        expression: "document.getElementById('signin').click()",
      });
    };

    beforeAll(async () => {
      site = startFixtureSite();
      profile = await browserProfile({
        home,
        headless: true,
        keepOpen: false,
        vision: "off",
        workspace: home,
        ...(testBrowserPath ? { executable: testBrowserPath } : {}),
      });
    });

    afterAll(async () => {
      await profile.browser.shutdown({ close: true });
      site.stop();
      rmSync(home, { recursive: true, force: true });
    });

    test("with no ref, the dialog and password field it found are watched until they are gone", async () => {
      await run("navigate", { url: site.url("saved-jobs") });
      const tab = await profile.browser.activeTab();
      const blocker = await pageBlocker(tab, undefined);
      expect(blocker?.what).toBe("the dialog and password field on the page");
      const { handoffs, woken } = harness();
      handoffs.start(tab, "sign in to see saved jobs", blocker);
      await wait(200);
      expect(woken).toHaveLength(0);
      await signIn(tab);
      await until(() => woken.length > 0);
      const url = site.url("saved-jobs");
      expect(JSON.stringify(woken[0])).toContain(
        `the dialog and password field on the page is gone from tab ${tab.tabId} (still at \\"${url}\\")`,
      );
      expect(tab.url).toBe(url);
    });

    test("a ref the agent names is watched until it is gone", async () => {
      const page = await run("navigate", { url: site.url("saved-jobs") });
      const ref = /- dialog "Sign in" \[ref=(f?\d*e\d+)\]/.exec(page)?.[1];
      expect(ref).toBeDefined();
      const tab = await profile.browser.activeTab();
      const blocker = await pageBlocker(tab, ref);
      expect(blocker?.what).toBe(`dialog "Sign in" [${ref}]`);
      const { handoffs, woken } = harness();
      handoffs.start(tab, "sign in", blocker);
      await wait(200);
      expect(woken).toHaveLength(0);
      await signIn(tab);
      await until(() => woken.length > 0);
      expect(JSON.stringify(woken[0])).toContain(`dialog \\"Sign in\\" [${ref}] is gone`);
    });

    test("a pop-up hidden in place (still its full size) counts as gone, named or not", async () => {
      for (const named of [false, true]) {
        const page = await run("navigate", { url: site.url("saved-jobs") });
        const ref = named ? /- dialog "Sign in" \[ref=(e\d+)\]/.exec(page)?.[1] : undefined;
        const tab = await profile.browser.activeTab();
        const blocker = await pageBlocker(tab, ref);
        expect(blocker).toBeDefined();
        const { handoffs, woken } = harness();
        handoffs.start(tab, "sign in", blocker);
        await tab.session.send("Runtime.evaluate", {
          expression: "document.getElementById('dismiss').click()",
        });
        await until(() => woken.length > 0);
      }
    });

    test("a page with nothing in the way gets no blocker, so only the address wakes the agent", async () => {
      await run("navigate", { url: site.url("sectioned-page") });
      expect(await pageBlocker(await profile.browser.activeTab(), undefined)).toBeUndefined();
    });

    test("a visible CAPTCHA frame keeps the hand-off pending until it disappears", async () => {
      const url = site.url("sectioned-page");
      await run("navigate", { url });
      const tab = await profile.browser.activeTab();
      await tab.session.send("Runtime.evaluate", {
        expression: `document.body.insertAdjacentHTML('afterbegin', '<iframe title="CAPTCHA" srcdoc="Human check"></iframe>')`,
      });
      const blocker = await pageBlocker(tab, undefined);
      expect(blocker?.what).toBe("the check frame on the page");

      const { handoffs, woken } = harness();
      handoffs.start(tab, "complete the CAPTCHA", blocker);
      try {
        await wait(60);
        expect(handoffs.pending?.reason).toBe("complete the CAPTCHA");
        expect(woken).toHaveLength(0);
        await tab.session.send("Runtime.evaluate", {
          expression: `document.querySelector('iframe[title="CAPTCHA"]').remove()`,
        });
        await until(() => woken.length === 1);
        expect(tab.url).toBe(url);
        expect(handoffs.pending).toBeUndefined();
      } finally {
        handoffs.cancel();
      }
    });

    test("on a CAPTCHA address that submits to itself, the check frame going away wakes the agent", async () => {
      const url = `${site.origin}/recaptcha/demo`;
      const page = await run("navigate", { url });
      const tab = await profile.browser.activeTab();
      const checkbox = /checkbox "I'm not a robot" \[ref=(f?\d*e\d+)\]/.exec(page)?.[1];
      expect(checkbox).toBeDefined();
      for (const ref of [undefined, checkbox]) {
        if (ref === checkbox) await run("navigate", { url });
        const blocker = await pageBlocker(tab, ref);
        expect(blocker?.challenge).toBe(true);
        const { handoffs, woken } = harness();
        handoffs.start(tab, "complete the CAPTCHA", blocker);
        try {
          await wait(100);
          expect(woken).toHaveLength(0);
          await tab.session.send("Runtime.evaluate", {
            expression: "document.querySelector('form').submit()",
          });
          await until(() => woken.length === 1);
          expect(JSON.stringify(woken[0])).toContain(`(still at \\"${url}\\")`);
        } finally {
          handoffs.cancel();
        }
      }
    });

    test("a named CAPTCHA that reloads with a new widget keeps the hand-off pending", async () => {
      const url = `${site.origin}/recaptcha/demo`;
      const page = await run("navigate", { url });
      const tab = await profile.browser.activeTab();
      const ref = /checkbox "I'm not a robot" \[ref=(f?\d*e\d+)\]/.exec(page)?.[1];
      const blocker = await pageBlocker(tab, ref);
      const { handoffs, woken } = harness();
      handoffs.start(tab, "complete the CAPTCHA", blocker);
      try {
        await tab.session.send("Page.reload", {});
        await wait(300);
        expect(woken).toHaveLength(0);
        expect(handoffs.pending).toBeDefined();
      } finally {
        handoffs.cancel();
      }
    });

    test("a sign-in pop-up is not a CAPTCHA, so its address still holds the agent", async () => {
      await run("navigate", { url: site.url("saved-jobs") });
      expect((await pageBlocker(await profile.browser.activeTab(), undefined))?.challenge).toBe(
        false,
      );
    });

    test("on a sign-in address, a blocker going away does not wake the agent early", async () => {
      const { handoffs, woken } = harness();
      const tab = fakeTab("https://accounts.example.com/signin/password");
      let present = true;
      handoffs.start(tab, "sign in", { what: "the password field", present: async () => present });
      present = false;
      await wait(60);
      expect(woken).toHaveLength(0);
      tab.url = "https://app.example.com/home";
      await wait(60);
      expect(woken).toHaveLength(1);
    });

    test("on a CAPTCHA address, a challenge going away wakes the agent", async () => {
      const { handoffs, woken } = harness();
      const tab = fakeTab("https://www.google.com/recaptcha/api2/demo");
      let present = true;
      handoffs.start(tab, "complete the CAPTCHA", {
        what: "the check frame on the page",
        challenge: true,
        present: async () => present,
      });
      await wait(40);
      expect(woken).toHaveLength(0);
      present = false;
      await until(() => woken.length === 1);
      expect(tab.url).toBe("https://www.google.com/recaptcha/api2/demo");
    });
  },
);
