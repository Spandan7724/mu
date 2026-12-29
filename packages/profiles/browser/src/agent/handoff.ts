import { tool } from "@mu-agent/agent";
import { customMessage, type ProfileRuntimeHost } from "@mu-agent/core";
import { z } from "zod";
import { hostOf } from "../actions/navigate.ts";
import type { BrowserManager } from "../browser/manager.ts";
import type { Tab } from "../browser/tabs.ts";
import { isCdpError } from "../cdp/connection.ts";
import { resolveRef } from "../page/resolve.ts";

// Pages still inside a sign-in, verification or payment flow. Leaving them is
// what the user was asked to do, so only a page outside them wakes the agent.
const STILL_HANDING_OFF =
  /log-?in|sign-?in|signon|auth|challenge|verif|2fa|mfa|otp|captcha|checkpoint|identifier|password|sso|consent|checkout|payment/i;
const POLL_MS = 1_000;
// Redirect chains pass through ordinary-looking pages; wait until the address holds.
const STABLE_POLLS = 2;

function stillHandingOff(url: string): boolean {
  try {
    const parsed = new URL(url);
    return STILL_HANDING_OFF.test(`${parsed.host}${parsed.pathname}`);
  } catch {
    return true;
  }
}

// What stands in the user's way on the page itself (a sign-in pop-up, a CAPTCHA),
// for checks that never change the address. `present` resolves undefined when the
// page cannot be asked. `challenge` marks a CAPTCHA-style check, which is finished in
// place even on an address that names a check.
export interface Blocker {
  what: string;
  present: () => Promise<boolean | undefined>;
  challenge?: boolean;
}

const CHECK_FRAME = "/captcha|challenge|turnstile|arkose|verif/i";
// Where reCAPTCHA, hCaptcha and Turnstile leave their reply for the form.
const REPLIES =
  "[name=g-recaptcha-response],[name=h-captcha-response],[name=cf-turnstile-response]";

// Visible dialogs, password fields and CAPTCHA/challenge frames.
const BLOCKERS = `(() => {
  var shown = function (el) {
    var r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && el.checkVisibility({ visibilityProperty: true, opacityProperty: true });
  };
  var count = function (selector) {
    return Array.prototype.filter.call(document.querySelectorAll(selector), shown).length;
  };
  // A passed check stays on the page with its reply filled in. The badge of an invisible
  // check is always there and asks for nothing.
  var badge = function (el) { return !!el.closest(".grecaptcha-badge"); };
  var replies = Array.prototype.filter.call(document.querySelectorAll(${JSON.stringify(REPLIES)}), function (reply) { return !badge(reply); });
  var widget = function (el) { return el.closest(".g-recaptcha,.h-captcha,.cf-turnstile") || el.parentElement; };
  var solved = new Set(replies.filter(function (reply) { return !!reply.value; }).map(widget));
  var open = replies.filter(function (reply) {
    var box = widget(reply);
    return !reply.value && box && shown(box);
  }).length;
  var frames = Math.max(open, Array.prototype.filter.call(document.querySelectorAll("iframe"), function (frame) {
    return shown(frame) && !badge(frame) && !solved.has(widget(frame)) && ${CHECK_FRAME}.test((frame.src || "") + " " + (frame.title || ""));
  }).length);
  return {
    dialogs: count("dialog[open],[role=dialog],[role=alertdialog],[aria-modal=true]"),
    passwords: count("input[type=password]"),
    frames: frames,
    passed: solved.size > 0,
  };
})()`;

interface BlockerCounts {
  dialogs: number;
  passwords: number;
  frames: number;
}
type Kind = keyof BlockerCounts;

// The element is a check frame, holds one, or sits inside one.
const IN_CHECK = `function () {
  var re = ${CHECK_FRAME};
  var check = function (f) { return f.tagName === "IFRAME" && re.test((f.src || "") + " " + (f.title || "")); };
  return (window !== window.top && re.test(location.href)) || check(this) || Array.prototype.some.call(this.querySelectorAll("iframe"), check);
}`;

const PROBE_MS = 2_000;

// Checks inside an embedded form count too; its dialogs and password fields do not.
async function countBlockers(
  tab: Tab,
  signal?: AbortSignal,
): Promise<(BlockerCounts & { passed: boolean }) | undefined> {
  const options = { signal, timeoutMs: PROBE_MS };
  const ask = async (session: Tab["session"], contextId?: number) =>
    (
      await session.send(
        "Runtime.evaluate",
        {
          expression: BLOCKERS,
          returnByValue: true,
          ...(contextId === undefined ? {} : { contextId }),
        },
        options,
      )
    ).result.value as BlockerCounts & { passed: boolean };
  const inside = (tab.frames?.list() ?? []).filter(
    (frame) =>
      frame.frameId !== tab.frames.mainFrameId &&
      !frame.session.detached &&
      !new RegExp(CHECK_FRAME.slice(1, -2), "i").test(frame.url),
  );
  const [page, ...embedded] = await Promise.all(
    [
      ask(tab.session).catch(() => undefined),
      ...inside.map(async (frame) => {
        const world = await tab.frames.isolatedWorld(frame.frameId, signal);
        return ask(frame.session, world);
      }),
    ].map((one) => one.catch(() => undefined)),
  );
  if (!page) return undefined;
  for (const one of embedded) {
    if (!one) continue;
    page.frames += one.frames;
    page.passed ||= one.passed;
  }
  return page;
}

// The named element, or whatever kinds of blocker the page shows now; gone means
// none of them is left.
export async function pageBlocker(
  tab: Tab,
  ref: string | undefined,
  signal?: AbortSignal,
): Promise<Blocker | undefined> {
  if (ref) {
    const label = tab.refs.label(ref);
    const ask = async (functionDeclaration: string, probeSignal?: AbortSignal) => {
      // A reload or a new document takes the element with it.
      const target = await resolveRef(tab, ref, probeSignal).catch(() => undefined);
      if (!target) return false;
      const reply = await target.session
        .send(
          "Runtime.callFunctionOn",
          { objectId: target.objectId, functionDeclaration, returnByValue: true },
          { signal: probeSignal, timeoutMs: PROBE_MS },
        )
        .catch((error: unknown) => (isCdpError(error, "stale-node") ? null : undefined));
      if (reply === null) return false;
      return reply === undefined ? undefined : reply.result.value === true;
    };
    const present = (probeSignal?: AbortSignal) =>
      ask(
        "function () { var r = this.getBoundingClientRect(); return this.isConnected && r.width > 0 && r.height > 0 && this.checkVisibility({ visibilityProperty: true, opacityProperty: true }); }",
        probeSignal,
      );
    // Not shown yet (still fading in): what the page shows instead is watched.
    if (await present(signal)) {
      if (!(await ask(IN_CHECK, signal))) return { what: label, present };
      // A failed check reloads with a new widget, which the old ref does not reach.
      return {
        what: label,
        challenge: true,
        present: async () => {
          const [own, now] = await Promise.all([present(), countBlockers(tab)]);
          if (now?.passed && now.frames === 0) return false;
          if (own || (now && now.frames > 0)) return true;
          return own === false && now ? false : undefined;
        },
      };
    }
  }
  const start = await countBlockers(tab, signal);
  if (!start) return undefined;
  const names = { dialogs: "dialog", passwords: "password field", frames: "check frame" };
  const kinds = (Object.keys(names) as Kind[]).filter((kind) => start[kind] > 0);
  if (kinds.length === 0) return undefined;
  return {
    what: `the ${kinds.map((kind) => names[kind]).join(" and ")} on the page`,
    challenge: kinds.length === 1 && kinds[0] === "frames",
    present: async () => {
      const now = await countBlockers(tab);
      return now ? kinds.some((kind) => now[kind] > 0) : undefined;
    },
  };
}

// Wakes the agent once the page the user was handed moves on, or the element in the
// way is gone, unless the agent has resumed by other means first.
export class Handoffs {
  private host: ProfileRuntimeHost | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private waiting: { reason: string; done: Promise<void>; settle: () => void } | undefined;

  constructor(private readonly pollMs = POLL_MS) {}

  attach(host: ProfileRuntimeHost): void {
    this.host = host;
  }

  get pending(): { reason: string; done: Promise<void> } | undefined {
    return this.waiting && { reason: this.waiting.reason, done: this.waiting.done };
  }

  start(tab: Tab, reason: string, blocker?: Blocker): void {
    this.cancel();
    const { promise, resolve } = Promise.withResolvers<void>();
    const waiting = { reason, done: promise, settle: resolve };
    this.waiting = waiting;
    const from = tab.url;
    let stable = 0;
    let candidate = "";
    let gone = 0;
    let probing = false;
    const wake = (where: string) => {
      if (this.waiting !== waiting) return;
      this.cancel(false);
      this.host?.followUp(
        customMessage(
          "browser-handoff",
          `The user finished the hand-off (${reason}): ${where}. Continue the task.`,
        ),
      );
      // After the follow-up is queued, so a waiter sees the run it starts.
      waiting.settle();
    };
    this.timer = setInterval(() => {
      if (tab.detached) return this.cancel();
      const url = tab.url;
      if (url !== from && !stillHandingOff(url)) {
        stable = url === candidate ? stable + 1 : 1;
        candidate = url;
        if (stable >= STABLE_POLLS)
          return wake(`tab ${tab.tabId} is now at ${JSON.stringify(url)}`);
        return;
      }
      stable = 0;
      // A multi-step sign-in drops its password field at the code step: while the
      // address still says sign-in or check, only leaving it counts. A CAPTCHA is
      // done once it is gone, whatever the address says.
      if (!blocker || probing || (stillHandingOff(url) && !blocker.challenge)) return;
      probing = true;
      void blocker
        .present()
        .then((present) => {
          gone = present === false ? gone + 1 : 0;
          if (gone >= STABLE_POLLS)
            wake(
              `${blocker.what} is gone from tab ${tab.tabId} (still at ${JSON.stringify(tab.url)})`,
            );
        })
        .finally(() => {
          probing = false;
        });
    }, this.pollMs);
  }

  cancel(settle = true): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    if (settle) this.waiting?.settle();
    this.waiting = undefined;
  }
}

export function handoffTool(browser: BrowserManager, handoffs: Handoffs) {
  return tool({
    name: "handoff",
    description:
      "Hand the browser window to the user to sign in, enter a two-factor code, complete a CAPTCHA you could not pass, or enter payment details. Brings the window forward and ends your turn. You are woken when the page moves on, the blocking element disappears, or the user replies.",
    inputSchema: z.object({
      reason: z
        .string()
        .min(1)
        .max(200)
        .describe('What the user should do, e.g. "complete the CAPTCHA"'),
      ref: z
        .string()
        .optional()
        .describe(
          "The blocking element on the page, such as a sign-in pop-up or CAPTCHA widget. Omit if no ref is available.",
        ),
    }),
    executionMode: "sequential",
    changesState: false,
    permissionScope: () => "browser:observe",
    execute: async ({ reason, ref }, { signal }) => {
      const { headless } = browser.status();
      const tab = headless ? undefined : await browser.activeTab(signal);
      if (!tab || browser.status().hidden) {
        return {
          content: [
            {
              type: "text",
              text: `The browser is running ${headless ? "headless" : "on a hidden screen"}, so there is no window to hand to the user. Ask them to rerun ${headless ? "without --headless" : "with browser.hidden off"} so they can ${reason}. If they only need to sign in, they can use \`mu browser login\` first.`,
            },
          ],
          isError: true,
        };
      }
      await browser.connection
        ?.send("Target.activateTarget", { targetId: tab.targetId }, { signal, timeoutMs: 3_000 })
        .catch(() => {});
      const blocker = await pageBlocker(tab, ref, signal).catch(() => undefined);
      signal.throwIfAborted();
      handoffs.start(tab, reason, blocker);
      const handoff = {
        reason,
        url: tab.url,
        title: tab.title,
        host: hostOf(tab.url),
        tabId: tab.tabId,
      };
      return {
        content: [
          {
            type: "text",
            text: `Handed the browser to the user: ${reason}. Your turn ends here; you are woken when the page moves on${blocker ? ` or ${blocker.what} is gone` : ""}, or the user replies.`,
          },
        ],
        details: { handoff },
        // Waiting is the user's move: no further model call until the page moves on
        // or they reply.
        terminate: true,
      };
    },
  });
}
